//! Smoke steps for screen-reader access to off-screen pages (ns-engine
//! osr_a11y.rs), run when pages render off-screen (`NORTHSTAR_OSR=1`). A UI
//! Automation client — on its own thread, as a screen reader is in its own
//! process — reads the page's input window: the heading, link, button and
//! field of a fixture page with their names and roles, which one has the
//! focus, and presses the button by its default action. A WinEvent hook
//! hears the focus move.

use std::{
    cell::{Cell, RefCell},
    sync::Mutex,
    time::{Duration, Instant},
};

use windows::{
    core::BSTR,
    Win32::{
        Foundation::{HWND, RECT},
        System::{
            Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED},
            Threading::GetCurrentProcessId,
            Variant::VARIANT,
        },
        UI::{
            Accessibility::{
                AccessibleObjectFromEvent, CUIAutomation, IAccessible, IUIAutomation, IUIAutomationElement, IUIAutomationLegacyIAccessiblePattern, SetWinEventHook,
                TreeScope_Descendants, UnhookWinEvent, HWINEVENTHOOK, UIA_ButtonControlTypeId, UIA_EditControlTypeId, UIA_HyperlinkControlTypeId,
                UIA_LegacyIAccessiblePatternId, UIA_ValueValuePropertyId,
            },
            WindowsAndMessaging::{GetWindowRect, EVENT_OBJECT_FOCUS, WINEVENT_OUTOFCONTEXT},
        },
    },
};

use super::{page_ready, probe_tab, probe_until, schedule, serve_page, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};

pub const FIRST: usize = 850;
pub const LAST: usize = 869;

const TITLE: &str = "Smoke a11y page";
const PRESSED: &str = "Smoke a11y pressed";
const PAGE: &str = "<!doctype html><title>Smoke a11y page</title><h1>Smoke heading</h1><p><a href=\"#x\">Smoke link</a></p><button onclick=\"document.title='Smoke a11y pressed'\">Smoke button</button><p><label>Smoke field <input id=\"f\" value=\"hello\"></label></p>";

/// What the client saw of one element.
#[derive(Clone, Debug)]
struct Seen {
    name: String,
    control: i32,
    focused: bool,
    value: String,
    description: String,
    /// On screen (device pixels).
    rect: RECT,
}

/// The client thread's answer (taken by the step that waits for it).
static ANSWER: Mutex<Option<Result<Vec<Seen>, String>>> = Mutex::new(None);

thread_local! {
    static TAB: Cell<u32> = const { Cell::new(0) };
    static PAGE_WINDOW: Cell<usize> = const { Cell::new(0) };
    static HOOK: Cell<isize> = const { Cell::new(0) };
    /// Names of what focus events on the page's window pointed at.
    static FOCUSED: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

fn page_window(app: &App, w: u32, i: u32) -> Option<usize> {
    let view = app.windows.get(&w)?.tabs.get(&i)?.view.as_ref()?.id();
    ns_engine::osr_page_window(view)
}

fn answered() -> bool {
    ANSWER.lock().is_ok_and(|a| a.is_some())
}

fn take() -> Result<Vec<Seen>, String> {
    ANSWER.lock().ok().and_then(|mut a| a.take()).unwrap_or_else(|| Err("no answer".into()))
}

fn bstr(r: windows::core::Result<BSTR>) -> String {
    r.map(|b| b.to_string()).unwrap_or_default()
}

/// Every element under the window, read as a screen reader reads them.
fn walk(uia: &IUIAutomation, root: &IUIAutomationElement) -> windows::core::Result<Vec<Seen>> {
    // SAFETY: UI Automation calls on live objects.
    unsafe {
        let all = root.FindAll(TreeScope_Descendants, &uia.CreateTrueCondition()?)?;
        let mut out = Vec::new();
        for k in 0..all.Length()? {
            let e = all.GetElement(k)?;
            let value = e.GetCurrentPropertyValue(UIA_ValueValuePropertyId).ok().and_then(|v: VARIANT| BSTR::try_from(&v).ok()).map(|b| b.to_string()).unwrap_or_default();
            let legacy = e.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId).ok();
            out.push(Seen {
                name: bstr(e.CurrentName()),
                control: e.CurrentControlType().map(|c| c.0).unwrap_or(0),
                focused: e.CurrentHasKeyboardFocus().is_ok_and(|b| b.as_bool()),
                value,
                description: legacy.map(|l| bstr(l.CurrentDescription())).unwrap_or_default(),
                rect: e.CurrentBoundingRectangle().unwrap_or_default(),
            });
        }
        Ok(out)
    }
}

/// On a thread of its own: open UI Automation on `hwnd` and walk it until
/// `want` is among the names (the tree is built once asked for), then press
/// the element named `press`, if any, by its default action.
fn ask(hwnd: usize, want: &'static str, press: Option<&'static str>) {
    if let Ok(mut a) = ANSWER.lock() {
        *a = None;
    }
    std::thread::spawn(move || {
        // SAFETY: COM on this thread for its lifetime; UI Automation calls.
        let answer = unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let run = || -> Result<Vec<Seen>, String> {
                let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER).map_err(|e| format!("UI Automation: {e}"))?;
                let root = uia.ElementFromHandle(HWND(hwnd as _)).map_err(|e| format!("element from the page window: {e}"))?;
                let until = Instant::now() + Duration::from_secs(10);
                let mut seen = Vec::new();
                while Instant::now() < until {
                    seen = walk(&uia, &root).map_err(|e| format!("walking the page: {e}"))?;
                    if seen.iter().any(|s| s.name == want) {
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(200));
                }
                if let Some(p) = press {
                    let all = root.FindAll(TreeScope_Descendants, &uia.CreateTrueCondition().map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
                    for k in 0..all.Length().unwrap_or(0) {
                        let Ok(e) = all.GetElement(k) else { continue };
                        if bstr(e.CurrentName()) == p {
                            let l = e.GetCurrentPatternAs::<IUIAutomationLegacyIAccessiblePattern>(UIA_LegacyIAccessiblePatternId).map_err(|e| format!("no default action: {e}"))?;
                            l.DoDefaultAction().map_err(|e| format!("default action: {e}"))?;
                        }
                    }
                }
                Ok(seen)
            };
            let answer = run();
            CoUninitialize();
            answer
        };
        if let Ok(mut a) = ANSWER.lock() {
            *a = Some(answer);
        }
    });
}

unsafe extern "system" fn on_event(_: HWINEVENTHOOK, event: u32, hwnd: HWND, object: i32, child: i32, _: u32, _: u32) {
    if event != EVENT_OBJECT_FOCUS || hwnd.0 as usize != PAGE_WINDOW.with(Cell::get) {
        return;
    }
    let mut acc: Option<IAccessible> = None;
    let mut var = VARIANT::default();
    // SAFETY: resolves the event's object as a screen reader does.
    let name = unsafe { AccessibleObjectFromEvent(hwnd, object as u32, child as u32, &mut acc, &mut var).ok().and(acc).map(|a| bstr(a.get_accName(&var))) };
    FOCUSED.with(|f| f.borrow_mut().push(name.unwrap_or_else(|| "?".into())));
}

fn listen(on: bool) {
    let old = HOOK.with(|h| h.replace(0));
    if old != 0 {
        // SAFETY: the hook set below.
        let _ = unsafe { UnhookWinEvent(HWINEVENTHOOK(old as _)) };
    }
    if on {
        // SAFETY: an out-of-context hook on this process, delivered on this
        // thread's message loop.
        let h = unsafe { SetWinEventHook(EVENT_OBJECT_FOCUS, EVENT_OBJECT_FOCUS, None, Some(on_event), GetCurrentProcessId(), 0, WINEVENT_OUTOFCONTEXT) };
        HOOK.with(|x| x.set(h.0 as isize));
    }
}

fn find<'a>(seen: &'a [Seen], name: &str) -> Option<&'a Seen> {
    seen.iter().find(|s| s.name == name)
}

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::real_input::FIRST;
    match n {
        850 => {
            if !ns_engine::osr_enabled() {
                schedule(app, next, 100);
                return None;
            }
            let Some(i) = app.create_tab(w, &serve_page(PAGE), TabOpts { active: true, ..Default::default() }) else {
                smoke.check("the screen-reader page opens", false, "no tab");
                schedule(app, next, 100);
                return None;
            };
            TAB.with(|t| t.set(i));
            wait_for(app, smoke, 851, 15000, move |app, _| page_ready(app, w, i, TITLE));
        }
        851 => {
            let i = TAB.with(Cell::get);
            let Some(h) = page_window(app, w, i) else {
                smoke.check("an off-screen page has an input window", false, "none");
                schedule(app, 855, 100);
                return None;
            };
            PAGE_WINDOW.with(|p| p.set(h));
            FOCUSED.with(|f| f.borrow_mut().clear());
            listen(true);
            ask(h, "Smoke button", None);
            wait_for(app, smoke, 852, 20000, |_, _| answered());
        }
        852 => {
            let i = TAB.with(Cell::get);
            match take() {
                Ok(seen) => {
                    let all = || seen.iter().map(|s| format!("{}:{}", s.control, s.name)).collect::<Vec<_>>().join(", ");
                    println!("  the page as a screen reader reads it (UIA control type: name): {}", all());
                    let heading = find(&seen, "Smoke heading");
                    smoke.check(
                        "a screen reader finds the page's heading (its level in the description)",
                        heading.is_some_and(|h| h.description.contains("heading level 1")),
                        format!("{heading:?}"),
                    );
                    smoke.check("a screen reader finds its link, as a hyperlink", find(&seen, "Smoke link").is_some_and(|s| s.control == UIA_HyperlinkControlTypeId.0), all());
                    let button = find(&seen, "Smoke button");
                    smoke.check("a screen reader finds its button, as a button", button.is_some_and(|s| s.control == UIA_ButtonControlTypeId.0), all());
                    let mut page = RECT::default();
                    // SAFETY: the page's input window; writes only the rect.
                    let _ = unsafe { GetWindowRect(HWND(PAGE_WINDOW.with(Cell::get) as _), &mut page) };
                    let inside = |r: &RECT| r.right > r.left && r.bottom > r.top && r.left >= page.left && r.top >= page.top && r.right <= page.right && r.bottom <= page.bottom;
                    smoke.check("the button's box is on screen, inside the page", button.is_some_and(|b| inside(&b.rect)), format!("{:?} in {page:?}", button.map(|b| b.rect)));
                    let field = find(&seen, "Smoke field");
                    smoke.check("a screen reader finds its text field, named by its label, with its value", field.is_some_and(|s| s.control == UIA_EditControlTypeId.0 && s.value == "hello"), format!("{field:?}"));
                }
                Err(e) => smoke.check("a screen reader reads the off-screen page", false, e),
            }
            probe_until(
                app,
                smoke,
                853,
                5000,
                "a11y-focus",
                move |app| probe_tab(app, w, i, "a11y-focus", "(document.getElementById('f').focus(), document.activeElement.id)"),
                |v| v == "f",
            );
        }
        853 => {
            wait_for(app, smoke, 854, 5000, |_, _| FOCUSED.with(|f| f.borrow().iter().any(|n| n == "Smoke field")));
        }
        854 => {
            let heard = FOCUSED.with(|f| f.borrow().clone());
            smoke.check("moving the focus raises a focus event a client resolves to the field", heard.iter().any(|n| n == "Smoke field"), format!("{heard:?}"));
            let h = PAGE_WINDOW.with(Cell::get);
            ask(h, "Smoke field", Some("Smoke button"));
            let i = TAB.with(Cell::get);
            wait_for(app, smoke, 855, 15000, move |app, _| answered() && page_ready(app, w, i, PRESSED));
        }
        855 => {
            let i = TAB.with(Cell::get);
            if answered() {
                let seen = take();
                let field = seen.as_ref().ok().and_then(|s| find(s, "Smoke field").cloned());
                smoke.check("the client sees the field has the keyboard focus", field.as_ref().is_some_and(|f| f.focused), format!("{field:?} {:?}", seen.as_ref().err()));
                smoke.check("the button's default action presses it", page_ready(app, w, i, PRESSED), format!("{seen:?}"));
            }
            listen(false);
            if let Some(x) = app.windows.get_mut(&w) {
                x.remove_tab(i);
            }
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
