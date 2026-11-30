//! Smoke steps for the native UI Automation provider of off-screen pages
//! (ns-engine osr_uia.rs), run when pages render off-screen. A UIA client
//! on its own thread (a screen reader is in its own process) finds a level
//! 2 heading and a navigation landmark, reads a paragraph through the Text
//! pattern and moves through it by word, toggles a checkbox and sets a
//! field's value (both checked in the page), then follows a selection made
//! in the page and hears a live region change.

use std::{
    cell::Cell,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use windows::{
    core::{implement, Ref, Result as WinResult, BSTR},
    Win32::{
        Foundation::HWND,
        System::{
            Com::{CoCreateInstance, CoInitializeEx, CoUninitialize, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED},
            Variant::VARIANT,
        },
        UI::Accessibility::*,
    },
};

use super::{page_ready, probe_tab, probe_until, probe_value, schedule, serve_page, wait_for, Smoke};
use crate::app::{App, TabOpts, Target};

pub const FIRST: usize = 950;
pub const LAST: usize = 969;

const TITLE: &str = "Smoke UIA page";
const PAGE: &str = "<!doctype html><title>Smoke UIA page</title>\
<nav aria-label=\"Smoke nav\"><a href=\"#a\">Nav link</a></nav>\
<main><h2>Smoke second heading</h2><p id=\"p\">Hello brave new world</p>\
<div aria-live=\"polite\" id=\"live\">calm</div>\
<p><label>Smoke check <input type=\"checkbox\" id=\"cb\"></label></p>\
<p><label>Smoke edit <input id=\"ed\" value=\"before\"></label></p></main>";

/// What the client found: (check, passed, detail), per phase.
type Checks = Vec<(&'static str, bool, String)>;

static ANSWER: Mutex<Option<Checks>> = Mutex::new(None);
/// The page has made its selection and changed its live region.
static GO: AtomicBool = AtomicBool::new(false);
static LIVE: AtomicBool = AtomicBool::new(false);
static SELECTED: AtomicBool = AtomicBool::new(false);

thread_local! {
    static TAB: Cell<u32> = const { Cell::new(0) };
}

fn take() -> Option<Checks> {
    ANSWER.lock().ok().and_then(|mut a| a.take())
}

fn answer(c: Checks) {
    if let Ok(mut a) = ANSWER.lock() {
        *a = Some(c);
    }
}

#[implement(IUIAutomationEventHandler)]
struct Heard;

impl IUIAutomationEventHandler_Impl for Heard_Impl {
    fn HandleAutomationEvent(&self, _: Ref<IUIAutomationElement>, id: UIA_EVENT_ID) -> WinResult<()> {
        if id == UIA_LiveRegionChangedEventId {
            LIVE.store(true, Ordering::SeqCst);
        } else if id == UIA_Text_TextSelectionChangedEventId {
            SELECTED.store(true, Ordering::SeqCst);
        }
        Ok(())
    }
}

/// Poll `f` until it gives something, for up to `secs`.
fn until<T>(secs: u64, mut f: impl FnMut() -> Option<T>) -> Option<T> {
    let end = Instant::now() + Duration::from_secs(secs);
    loop {
        if let Some(v) = f() {
            return Some(v);
        }
        if Instant::now() >= end {
            return None;
        }
        std::thread::sleep(Duration::from_millis(150));
    }
}

/// The client: both phases, on its own thread.
fn client(hwnd: usize) {
    // SAFETY: COM on this thread for its lifetime; UI Automation calls on
    // live objects.
    unsafe {
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        let mut checks: Checks = Vec::new();
        if let Err(e) = run(hwnd, &mut checks) {
            checks.push(("the UI Automation client runs", false, e.to_string()));
            answer(checks);
            GO.store(false, Ordering::SeqCst);
        }
        CoUninitialize();
    }
}

unsafe fn run(hwnd: usize, checks: &mut Checks) -> WinResult<()> {
    // SAFETY: as `client`.
    unsafe {
        let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)?;
        let root = uia.ElementFromHandle(HWND(hwnd as _))?;
        let named = |name: &str| -> Option<IUIAutomationElement> {
            let c = uia.CreatePropertyCondition(UIA_NamePropertyId, &VARIANT::from(BSTR::from(name))).ok()?;
            root.FindFirst(TreeScope_Descendants, &c).ok()
        };
        let by = |prop: UIA_PROPERTY_ID, v: VARIANT| -> Option<IUIAutomationElement> {
            let c = uia.CreatePropertyCondition(prop, &v).ok()?;
            root.FindFirst(TreeScope_Descendants, &c).ok()
        };
        let heading = until(10, || named("Smoke second heading"));
        let ct = heading.as_ref().and_then(|h| h.CurrentControlType().ok()).map(|c| c.0);
        let level = heading.as_ref().and_then(|h| h.GetCurrentPropertyValue(UIA_HeadingLevelPropertyId).ok()).and_then(|v| i32::try_from(&v).ok());
        checks.push((
            "UIA: the heading is a text element at heading level 2",
            ct == Some(UIA_TextControlTypeId.0) && level == Some(HeadingLevel2.0),
            format!("control type {ct:?}, level {level:?}"),
        ));
        let nav = by(UIA_LandmarkTypePropertyId, VARIANT::from(UIA_NavigationLandmarkTypeId.0));
        checks.push(("UIA: the nav is a navigation landmark", nav.is_some(), String::new()));

        let text: IUIAutomationTextPattern = root.GetCurrentPatternAs(UIA_TextPatternId)?;
        let para = named("Hello brave new world");
        let range = para.as_ref().map(|p| text.RangeFromChild(p)).transpose()?;
        let read = range.as_ref().and_then(|r| r.GetText(-1).ok()).map(|b| b.to_string()).unwrap_or_default();
        checks.push(("UIA: the Text pattern reads the paragraph", read.trim_end() == "Hello brave new world", format!("{read:?}")));
        let (mut first, mut second) = (String::new(), String::new());
        if let Some(r) = &range {
            let w = r.Clone()?;
            w.MoveEndpointByRange(TextPatternRangeEndpoint_End, r, TextPatternRangeEndpoint_Start)?;
            w.ExpandToEnclosingUnit(TextUnit_Word)?;
            first = w.GetText(-1)?.to_string();
            w.Move(TextUnit_Word, 1)?;
            second = w.GetText(-1)?.to_string();
        }
        checks.push(("UIA: a text range expands to a word and moves by one", first == "Hello " && second == "brave ", format!("{first:?} then {second:?}")));

        let heard: IUIAutomationEventHandler = Heard.into();
        uia.AddAutomationEventHandler(UIA_LiveRegionChangedEventId, &root, TreeScope_Subtree, None, &heard)?;
        uia.AddAutomationEventHandler(UIA_Text_TextSelectionChangedEventId, &root, TreeScope_Subtree, None, &heard)?;

        let check = by(UIA_ControlTypePropertyId, VARIANT::from(UIA_CheckBoxControlTypeId.0));
        let toggle = check.as_ref().and_then(|c| c.GetCurrentPatternAs::<IUIAutomationTogglePattern>(UIA_TogglePatternId).ok());
        if let Some(t) = &toggle {
            t.Toggle()?;
        }
        let on = toggle.as_ref().and_then(|t| until(5, || t.CurrentToggleState().ok().filter(|s| *s == ToggleState_On)));
        checks.push(("UIA: Toggle checks the checkbox (its state follows)", on.is_some(), format!("pattern {}", toggle.is_some())));

        let edit = by(UIA_AutomationIdPropertyId, VARIANT::from(BSTR::from("ed")));
        let value = edit.as_ref().and_then(|e| e.GetCurrentPatternAs::<IUIAutomationValuePattern>(UIA_ValuePatternId).ok());
        if let Some(v) = &value {
            v.SetValue(&BSTR::from("after"))?;
        }
        let set = value.as_ref().and_then(|v| until(5, || v.CurrentValue().ok().filter(|s| s == "after")));
        checks.push(("UIA: Value.SetValue sets the field (its value follows)", set.is_some(), format!("pattern {}", value.is_some())));
        answer(std::mem::take(checks));

        // Phase two, once the page has selected a word and spoken.
        if until(30, || GO.load(Ordering::SeqCst).then_some(())).is_some() {
            let mut last = String::from("no selection");
            let sel = until(10, || {
                let s = text.GetSelection().ok()?;
                let t = (s.Length().ok()? > 0).then(|| s.GetElement(0).ok()?.GetText(-1).ok().map(|b| b.to_string())).flatten()?;
                last = format!("{t:?}");
                (t == "brave").then_some(())
            });
            checks.push(("UIA: the selection range follows a selection made in the page", sel.is_some(), last));
            checks.push(("UIA: the selection change raises TextSelectionChanged", until(5, || SELECTED.load(Ordering::SeqCst).then_some(())).is_some(), String::new()));
            checks.push(("UIA: a live region change raises LiveRegionChanged", until(10, || LIVE.load(Ordering::SeqCst).then_some(())).is_some(), String::new()));
        } else {
            checks.push(("UIA: the page made its selection", false, "never told to go on".into()));
        }
        uia.RemoveAllEventHandlers()?;
        answer(std::mem::take(checks));
        Ok(())
    }
}

fn report(smoke: &mut Smoke, checks: Option<Checks>) {
    match checks {
        Some(c) => {
            for (name, ok, detail) in c {
                smoke.check(name, ok, detail);
            }
        }
        None => smoke.check("UIA: the client answers", false, "no answer"),
    }
}

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::real_input::FIRST;
    let i = TAB.with(Cell::get);
    match n {
        950 => {
            // Windowed pages are Chromium's own UIA.
            if !ns_engine::osr_enabled() {
                schedule(app, next, 100);
                return None;
            }
            let Some(i) = app.create_tab(w, &serve_page(PAGE), TabOpts { active: true, ..Default::default() }) else {
                smoke.check("the UIA page opens", false, "no tab");
                schedule(app, next, 100);
                return None;
            };
            TAB.with(|t| t.set(i));
            wait_for(app, smoke, 951, 15000, move |app, _| page_ready(app, w, i, TITLE));
        }
        951 => {
            let view = app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()).map(|v| v.id());
            let Some(h) = view.and_then(ns_engine::osr_page_window) else {
                smoke.check("the UIA page has an input window", false, "none");
                schedule(app, 955, 100);
                return None;
            };
            take();
            for f in [&GO, &LIVE, &SELECTED] {
                f.store(false, Ordering::SeqCst);
            }
            std::thread::spawn(move || client(h));
            wait_for(app, smoke, 952, 40000, |_, _| ANSWER.lock().is_ok_and(|a| a.is_some()));
        }
        952 => {
            report(smoke, take());
            probe_until(
                app,
                smoke,
                953,
                5000,
                "uia-page",
                move |app| probe_tab(app, w, i, "uia-page", "document.getElementById('cb').checked + ',' + document.getElementById('ed').value"),
                |v| v == "true,after",
            );
        }
        953 => {
            let v = probe_value(smoke, "uia-page").cloned();
            smoke.check("UIA: the page sees the checkbox checked and the field set", v.as_ref().is_some_and(|v| v == "true,after"), format!("{v:?}"));
            let js = "(function(){const t=document.getElementById('p').firstChild;const r=document.createRange();r.setStart(t,6);r.setEnd(t,11);\
                      document.activeElement.blur();getSelection().setBaseAndExtent(t,11,t,6);document.getElementById('live').textContent='stormy';return getSelection().toString();})()";
            probe_until(app, smoke, 954, 5000, "uia-select", move |app| probe_tab(app, w, i, "uia-select", js), |v| v == "brave");
        }
        954 => {
            let v = probe_value(smoke, "uia-select").cloned();
            smoke.check("UIA: the page selects a word", v.as_ref().is_some_and(|v| v == "brave"), format!("{v:?}"));
            GO.store(true, Ordering::SeqCst);
            wait_for(app, smoke, 955, 40000, |_, _| ANSWER.lock().is_ok_and(|a| a.is_some()));
        }
        955 => {
            if GO.load(Ordering::SeqCst) {
                report(smoke, take());
            }
            if let Some(x) = app.windows.get_mut(&w) {
                x.remove_tab(i);
            }
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
