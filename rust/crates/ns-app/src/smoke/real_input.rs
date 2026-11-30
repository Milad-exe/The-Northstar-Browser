//! Smoke steps driven by real OS input (Win32 `SendInput`), opt-in with
//! `NORTHSTAR_SMOKE_REAL_INPUT=1` because they move the user's own mouse:
//! focus moving between the chrome and a page's native child window by
//! clicks, typing into the omnibox and the page, dragging the sidebar's
//! edge and the split divider, and a link dragged out of one page into
//! another through the system's drag and drop. The other steps reach these features through
//! their IPC entry points; these go through the OS the way a user does.
//!
//! Every input first checks that the smoke window is in the foreground and
//! is what lies under the point; if not (the user is working elsewhere), the
//! gesture stops, the button is let go and the steps are skipped.

use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicU8, Ordering},
        Arc,
    },
    time::Duration,
};

use serde_json::{json, Value};
use windows::Win32::{
    Foundation::{HWND, POINT},
    Graphics::Gdi::ClientToScreen,
    UI::{
        Input::KeyboardAndMouse::{
            SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE,
            MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK, MOUSEINPUT,
            MOUSE_EVENT_FLAGS, VIRTUAL_KEY, VK_ESCAPE,
        },
        WindowsAndMessaging::{
            GetAncestor, GetCursorPos, GetForegroundWindow, GetSystemMetrics, SetCursorPos, SetForegroundWindow, WindowFromPoint, GA_ROOTOWNER,
            SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_SWAPBUTTON, SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN,
        },
    },
};

use super::{call, finish, page_ready, probe, probe_tab, probe_until, probe_value, serve_page, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    features::{after_event, layout, resize},
};

pub const FIRST: usize = 530;
pub const LAST: usize = 559;

/// One text field filling the page: any click on the page lands in it.
const PAGE: &str = "<!doctype html><title>Smoke input page</title><style>html,body{margin:0;height:100%}input{box-sizing:border-box;width:100%;height:100%;font-size:32px;border:0}</style><input id=\"q\" autocomplete=\"off\"><script>window.seen=[];['mousedown','input','focus'].forEach(t=>addEventListener(t,()=>seen.push(t),true))</script>";
/// The page and the chrome log the input events that reach them.
const CHROME_LOG: &str = "window.__ri = []; ['mousedown', 'focusin', 'focusout', 'keydown', 'input'].forEach(t => addEventListener(t, e => __ri.push(t + ':' + (e.target.id || e.target.tagName)), true)); ['blur', 'focus'].forEach(t => window.addEventListener(t, e => { if (e.target === window) __ri.push('window-' + t); }));";
const PAGE_TITLE: &str = "Smoke input page";
/// A link to drag, and a page that notes what is dropped on it.
const DRAG_SRC: &str = "<!doctype html><title>Smoke drag source</title><a id=\"l\" href=\"https://example.com/dragged\" style=\"display:inline-block;font-size:40px;padding:40px\">drag me</a>";
const DROP_DST: &str = "<!doctype html><title>Smoke drop</title><style>html,body{margin:0;height:100%}</style><div id=\"z\" style=\"position:fixed;inset:0\"></div><script>window.got='';z.addEventListener('dragover',e=>e.preventDefault());z.addEventListener('drop',e=>{e.preventDefault();got=e.dataTransfer.getData('text/uri-list')||e.dataTransfer.getData('text/plain');});</script>";
const OMNIBOX: &str = "searchBar";

/// A gesture's progress, shared with the thread that plays it.
const RUNNING: u8 = 0;
const DONE: u8 = 1;
const STOPPED: u8 = 2;

#[derive(Clone)]
enum Act {
    /// To a point in screen pixels.
    Move(i32, i32),
    Down,
    Up,
    /// A secondary-button click where the pointer is.
    Secondary,
    Text(&'static str),
    Key(VIRTUAL_KEY),
    Pause(u64),
}

#[derive(Default)]
struct Run {
    tab: u32,
    second: u32,
    /// Where the user's cursor was, put back at the end.
    cursor: Option<(i32, i32)>,
    gesture: Option<Arc<AtomicU8>>,
    /// The sidebar width the edge drag should end at.
    width: f64,
    ratio: f64,
    /// A title-bar drag point on the screen, away from the menu.
    caption: (i32, i32),
    /// The drag source and drop target tabs.
    drag: (u32, u32),
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn enabled() -> bool {
    std::env::var("NORTHSTAR_SMOKE_REAL_INPUT").is_ok_and(|v| v == "1" || v == "only")
}

fn hwnd_of(app: &App, w: u32) -> isize {
    app.windows.get(&w).map(|x| x.window.hwnd()).unwrap_or(0)
}

/// `hwnd` is the foreground window and owns whatever is under `at`.
fn ours(hwnd: isize, at: Option<(i32, i32)>) -> bool {
    // SAFETY: read-only window queries.
    unsafe {
        let fg = GetForegroundWindow();
        if GetAncestor(fg, GA_ROOTOWNER).0 as isize != hwnd {
            return false;
        }
        match at {
            Some((x, y)) => GetAncestor(WindowFromPoint(POINT { x, y }), GA_ROOTOWNER).0 as isize == hwnd,
            None => true,
        }
    }
}

/// A point in window `w`'s content (layout pixels) on the screen.
fn screen(app: &App, w: u32, x: f64, y: f64) -> (i32, i32) {
    let Some(win) = app.windows.get(&w) else { return (0, 0) };
    let s = win.scale();
    let mut o = POINT::default();
    // SAFETY: ClientToScreen only writes the POINT we pass.
    unsafe {
        let _ = ClientToScreen(HWND(win.window.hwnd() as _), &mut o);
    }
    (o.x + (x * s).round() as i32, o.y + (y * s).round() as i32)
}

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32) -> INPUT {
    INPUT { r#type: INPUT_MOUSE, Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: 0, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
}

fn key(vk: VIRTUAL_KEY, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT { r#type: INPUT_KEYBOARD, Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: vk, wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: 0 } } }
}

fn send(inputs: &[INPUT]) -> bool {
    // SAFETY: the slice is a valid array of INPUT structures.
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        println!("  real input: SendInput sent {sent} of {}", inputs.len());
        return false;
    }
    true
}

/// The primary button's down/up flags (honouring swapped buttons).
fn button_flags() -> (MOUSE_EVENT_FLAGS, MOUSE_EVENT_FLAGS) {
    // SAFETY: plain system metric read.
    if unsafe { GetSystemMetrics(SM_SWAPBUTTON) } != 0 {
        (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP)
    } else {
        (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP)
    }
}

/// Play `acts` on a thread, stopping (button released) the moment the
/// window is not in front or not under the pointer.
fn play(hwnd: isize, acts: Vec<Act>) -> Arc<AtomicU8> {
    let status = Arc::new(AtomicU8::new(RUNNING));
    let st = status.clone();
    std::thread::spawn(move || {
        let (down, up) = button_flags();
        let (mut at, mut held) = ((0, 0), false);
        for act in acts {
            let check = match act {
                Act::Move(x, y) => Some((x, y)),
                Act::Down | Act::Secondary => Some(at),
                _ => None,
            };
            let ok = if matches!(act, Act::Pause(_) | Act::Up) {
                true
            } else if !ours(hwnd, check) {
                println!("  real input: the smoke window is not in front, stopping");
                false
            } else {
                match act {
                    Act::Move(x, y) => {
                        at = (x, y);
                        // SAFETY: plain system metric reads.
                        let (vx, vy, vw, vh) = unsafe {
                            (GetSystemMetrics(SM_XVIRTUALSCREEN), GetSystemMetrics(SM_YVIRTUALSCREEN), GetSystemMetrics(SM_CXVIRTUALSCREEN), GetSystemMetrics(SM_CYVIRTUALSCREEN))
                        };
                        let nx = ((x - vx) as i64 * 65535 / (vw - 1).max(1) as i64) as i32;
                        let ny = ((y - vy) as i64 * 65535 / (vh - 1).max(1) as i64) as i32;
                        send(&[mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK, nx, ny)])
                    }
                    Act::Down => {
                        held = send(&[mouse(down, 0, 0)]);
                        held
                    }
                    Act::Secondary => {
                        // The other button: right, unless the buttons are swapped.
                        let (sd, su) = if down == MOUSEEVENTF_LEFTDOWN { (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP) } else { (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP) };
                        send(&[mouse(sd, 0, 0), mouse(su, 0, 0)])
                    }
                    Act::Text(t) => t.encode_utf16().all(|c| send(&[key(VIRTUAL_KEY(0), c, KEYEVENTF_UNICODE), key(VIRTUAL_KEY(0), c, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP)])),
                    Act::Key(vk) => send(&[key(vk, 0, KEYBD_EVENT_FLAGS(0)), key(vk, 0, KEYEVENTF_KEYUP)]),
                    _ => true,
                }
            };
            match act {
                Act::Up if held => {
                    held = false;
                    send(&[mouse(up, 0, 0)]);
                }
                Act::Pause(ms) => std::thread::sleep(Duration::from_millis(ms)),
                _ => std::thread::sleep(Duration::from_millis(15)),
            }
            if !ok {
                if held {
                    send(&[mouse(up, 0, 0)]);
                }
                st.store(STOPPED, Ordering::SeqCst);
                return;
            }
        }
        st.store(DONE, Ordering::SeqCst);
    });
    status
}

fn click(at: (i32, i32)) -> Vec<Act> {
    vec![Act::Move(at.0, at.1), Act::Pause(80), Act::Down, Act::Pause(40), Act::Up, Act::Pause(150)]
}

/// Press at `from`, move to `to` in small steps (the drags follow the real
/// cursor on a ~60 Hz tick), let go.
fn drag(from: (i32, i32), to: (i32, i32)) -> Vec<Act> {
    let mut acts = vec![Act::Move(from.0, from.1), Act::Pause(120), Act::Down, Act::Pause(250)];
    for k in 1..=12 {
        acts.push(Act::Move(from.0 + (to.0 - from.0) * k / 12, from.1 + (to.1 - from.1) * k / 12));
        acts.push(Act::Pause(30));
    }
    acts.extend([Act::Pause(200), Act::Up, Act::Pause(200)]);
    acts
}

/// Play a gesture, then run step `n` once it has finished.
fn gesture(app: &App, smoke: &mut Smoke, w: u32, n: usize, acts: Vec<Act>) {
    let status = play(hwnd_of(app, w), acts);
    RUN.with(|r| r.borrow_mut().gesture = Some(status.clone()));
    wait_for(app, smoke, n, 20_000, move |_, _| status.load(Ordering::SeqCst) != RUNNING);
}

/// The last gesture was stopped (or never finished): skip the rest.
fn stopped() -> bool {
    RUN.with(|r| r.borrow().gesture.as_ref().is_some_and(|g| g.load(Ordering::SeqCst) != DONE))
}

/// Put the user's cursor back and end the run.
fn done(smoke: &Smoke) -> Option<i32> {
    if let Some((x, y)) = RUN.with(|r| r.borrow().cursor) {
        // SAFETY: moves the cursor only.
        if let Err(e) = unsafe { SetCursorPos(x, y) } {
            log::warn!("real input: putting the cursor back: {e}");
        }
    }
    finish(smoke)
}

fn skip(smoke: &Smoke, why: &str) -> Option<i32> {
    println!("  skip real-input steps: {why}");
    done(smoke)
}

/// The centre of a chrome element, as a probe expression.
fn centre_of(id: &str) -> String {
    format!("(r => r.width > 0 ? [r.left + r.width / 2, r.top + r.height / 2] : null)(document.getElementById('{id}').getBoundingClientRect())")
}

fn point(v: Option<&Value>) -> Option<(f64, f64)> {
    let a = v?.as_array()?;
    Some((a.first()?.as_f64()?, a.get(1)?.as_f64()?))
}

fn page_centre(app: &App, w: u32) -> (i32, i32) {
    let b = app.windows.get(&w).map(|x| x.page_bounds()).unwrap_or_default();
    screen(app, w, b.x + b.w / 2.0, b.y + b.h / 2.0)
}

/// Where the focus is: the chrome's focused element and omnibox text, the
/// page's field and the input events each has seen. (`document.hasFocus()`
/// stays true in the chrome while a page has the keyboard, so the text
/// typed is what tells where the keyboard is.)
fn ask_focus(app: &App, w: u32, tab: u32) {
    probe(app, w, "ri-chrome", "[document.hasFocus(), (document.activeElement || {}).id || '', document.getElementById('searchBar').value, (window.__ri||[]).join(' ')]");
    probe_tab(app, w, tab, "ri-page", "[document.hasFocus(), document.getElementById('q').value, seen.join(' ')]");
}

fn forget_focus(smoke: &mut Smoke) {
    smoke.probes.retain(|(k, _)| k != "ri-chrome" && k != "ri-page");
}

/// Ask where the focus is until `ok` holds for (chrome, page), then step `n`.
fn focus_until(app: &App, smoke: &mut Smoke, w: u32, n: usize, ok: impl Fn(&Value, &Value) -> bool + 'static) {
    let tab = RUN.with(|r| r.borrow().tab);
    forget_focus(smoke);
    ask_focus(app, w, tab);
    wait_for(app, smoke, n, 5000, move |app, s| {
        let (c, p) = (probe_value(s, "ri-chrome"), probe_value(s, "ri-page"));
        let done = c.zip(p).is_some_and(|(c, p)| ok(c, p));
        if !done {
            ask_focus(app, w, tab);
        }
        done
    });
}

fn focus(smoke: &Smoke) -> (Value, Value) {
    (probe_value(smoke, "ri-chrome").cloned().unwrap_or_default(), probe_value(smoke, "ri-page").cloned().unwrap_or_default())
}

/// The window class that has the keyboard in the foreground thread (for
/// the checks' details).
fn keyboard_owner() -> String {
    use windows::Win32::UI::WindowsAndMessaging::{GetClassNameW, GetGUIThreadInfo, GUITHREADINFO};
    let mut info = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    // SAFETY: GetGUIThreadInfo fills the struct we pass; GetClassNameW the buffer.
    unsafe {
        if GetGUIThreadInfo(0, &mut info).is_err() || info.hwndFocus.is_invalid() {
            return "none".into();
        }
        let mut buf = [0u16; 128];
        let n = GetClassNameW(info.hwndFocus, &mut buf);
        String::from_utf16_lossy(&buf[..n.max(0) as usize])
    }
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    if n > FIRST && stopped() {
        return skip(smoke, "the window lost the foreground mid-gesture");
    }
    match n {
        530 => {
            if !enabled() {
                return finish(smoke);
            }
            let hwnd = hwnd_of(app, w);
            // SAFETY: plain window and cursor calls on our own window.
            let cursor = unsafe {
                let _ = SetForegroundWindow(HWND(hwnd as _));
                let mut p = POINT::default();
                GetCursorPos(&mut p).ok().map(|_| (p.x, p.y))
            };
            if !ours(hwnd, None) {
                return skip(smoke, "the smoke window is not in the foreground");
            }
            let t = app.create_tab(w, &serve_page(PAGE), TabOpts { active: true, ..Default::default() })?;
            // The chrome notes what reaches it, for the checks' details.
            if let Some(x) = app.windows.get(&w) {
                if let Err(e) = x.chrome.evaluate_script(CHROME_LOG) {
                    println!("  real input: chrome log: {e}");
                }
            }
            RUN.with(|r| *r.borrow_mut() = Run { tab: t, cursor, ..Default::default() });
            wait_for(app, smoke, 531, 15_000, move |app, _| page_ready(app, w, t, PAGE_TITLE));
        }
        531 => {
            // ── Page ⇄ omnibox focus ─────────────────────────────────────────
            let at = page_centre(app, w);
            let acts = [click(at), vec![Act::Text("abc")]].concat();
            gesture(app, smoke, w, 532, acts);
        }
        532 => focus_until(app, smoke, w, 533, |_, p| p[1] == "abc"),
        533 => {
            let (c, p) = focus(smoke);
            smoke.check("a real click on the page gives it the keyboard", p[0] == true && p[1] == "abc" && c[1] != OMNIBOX, format!("chrome {c}, page {p}, keyboard at {}", keyboard_owner()));
            let ask = move |app: &App| probe(app, w, "ri-omnibox", &centre_of(OMNIBOX));
            probe_until(app, smoke, 534, 5000, "ri-omnibox", ask, |v| v.is_array());
        }
        534 => {
            let Some((x, y)) = point(probe_value(smoke, "ri-omnibox")) else {
                smoke.check("the omnibox is on screen", false, "no rect");
                return done(smoke);
            };
            let acts = [click(screen(app, w, x, y)), vec![Act::Text("northstar")]].concat();
            gesture(app, smoke, w, 535, acts);
        }
        535 => focus_until(app, smoke, w, 536, |c, _| c[2].as_str().is_some_and(|v| v.contains("northstar"))),
        536 => {
            let (c, p) = focus(smoke);
            smoke.check(
                "a real click from the page into the omnibox moves the keyboard there",
                c[1] == OMNIBOX && c[2].as_str().is_some_and(|v| v.contains("northstar")) && p[1] == "abc",
                format!("chrome {c}, page {p}, keyboard at {}", keyboard_owner()),
            );
            let acts = [vec![Act::Key(VK_ESCAPE), Act::Pause(150)], click(page_centre(app, w)), vec![Act::Text("d")]].concat();
            gesture(app, smoke, w, 537, acts);
        }
        537 => focus_until(app, smoke, w, 538, |_, p| p[1] == "abcd"),
        538 => {
            let (c, p) = focus(smoke);
            smoke.check("and a click back on the page takes it back", p[0] == true && p[1] == "abcd" && c[1] != OMNIBOX, format!("chrome {c}, page {p}, keyboard at {}", keyboard_owner()));
            // ── The sidebar's edge ───────────────────────────────────────────
            let ask = move |app: &App| probe(app, w, "ri-resizer", &centre_of("sidebar-resizer"));
            probe_until(app, smoke, 539, 5000, "ri-resizer", ask, |v| v.is_array());
        }
        539 => {
            let Some((x, y)) = point(probe_value(smoke, "ri-resizer")) else {
                smoke.check("the sidebar's edge is on screen", false, "no rect");
                return done(smoke);
            };
            // The width follows the cursor's x, not the distance moved.
            let win_w = app.windows.get(&w).map(|x| x.window.content_size().0).unwrap_or(0.0);
            RUN.with(|r| r.borrow_mut().width = crate::handlers::clamp_sidebar(x + 60.0, win_w));
            let from = screen(app, w, x, y);
            let to = screen(app, w, x + 60.0, y);
            gesture(app, smoke, w, 540, drag(from, to));
        }
        540 => wait_for(app, smoke, 541, 5000, move |app, _| !resize::is_dragging(app, w)),
        541 => {
            let want = RUN.with(|r| r.borrow().width);
            let (now, saved) = (app.windows.get(&w).map(|x| x.layout.sidebar_width).unwrap_or(0.0), app.state.get("sidebarWidth"));
            smoke.check(
                "a real drag on the sidebar's edge follows the pointer, and the width is kept",
                !resize::is_dragging(app, w) && (now - want).abs() <= 3.0 && saved.as_f64() == Some(now),
                format!("{now} (wanted {want}), saved {saved}"),
            );
            // ── The split divider ────────────────────────────────────────────
            let page = smoke.web_page.clone().unwrap_or_else(|| serve_page(PAGE));
            let a = RUN.with(|r| r.borrow().tab);
            let b = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() })?;
            call(app, target, w, "tab:split", vec![json!(a), json!("right")]);
            after_event(app);
            RUN.with(|r| r.borrow_mut().second = b);
            wait_for(app, smoke, 542, 10_000, move |app, _| {
                layout::split::is_split(app, w).is_some() && app.windows.get(&w).and_then(|x| x.overlays.get("split-divider")).is_some_and(|o| o.loaded && o.visible)
            });
        }
        542 => {
            let Some(d) = app.windows.get(&w).and_then(|x| x.overlays.get("split-divider")).and_then(|o| o.view.bounds().ok()) else {
                smoke.check("the split divider shows", false, "no divider");
                return done(smoke);
            };
            let (ratio, col) = app.windows.get(&w).map(|x| (x.split_geom.ratio, x.split_geom.col)).unwrap_or_default();
            RUN.with(|r| r.borrow_mut().ratio = ratio);
            let (cx, cy) = (d.x + d.w / 2.0, d.y + d.h / 2.0);
            let (dx, dy) = if col { (0.0, -120.0) } else { (-120.0, 0.0) };
            gesture(app, smoke, w, 543, drag(screen(app, w, cx, cy), screen(app, w, cx + dx, cy + dy)));
        }
        543 => wait_for(app, smoke, 544, 5000, move |app, _| !layout::split::is_resizing(app, w)),
        544 => {
            let before = RUN.with(|r| r.borrow().ratio);
            let (ratio, col) = app.windows.get(&w).map(|x| (x.split_geom.ratio, x.split_geom.col)).unwrap_or_default();
            let card = app.windows.get(&w).map(|x| if col { x.page_bounds().h } else { x.page_bounds().w }).unwrap_or(1.0);
            let moved = (before - ratio) * card;
            smoke.check(
                "a real drag on the split divider moves it with the pointer",
                !layout::split::is_resizing(app, w) && (moved - 120.0).abs() <= 12.0,
                format!("ratio {before:.3} -> {ratio:.3} ({moved:.0}px of 120)"),
            );
            call(app, target, w, "tab:closeSplit", vec![]);
            after_event(app);
            // Two points on the title bar's drag region, far apart: the menu
            // opens at the first, the click that closes it goes to the last.
            let id = app.windows.get(&w)?.window.id();
            let width = app.windows.get(&w)?.window.content_size().0;
            let drag: Vec<(f64, f64)> = (0..((width as i32 - 160) / 16)).map(|i| (80.0 + i as f64 * 16.0, 24.0)).filter(|&(x, y)| ns_engine::caption_probe(id, x, y, false)).collect();
            let (Some(&first), Some(&last)) = (drag.first(), drag.last()) else {
                return skip(smoke, "no drag region on the title bar");
            };
            if last.0 - first.0 < 300.0 {
                return skip(smoke, "the title bar's drag region is too short");
            }
            let at = screen(app, w, first.0, first.1);
            RUN.with(|r| r.borrow_mut().caption = screen(app, w, last.0, last.1));
            gesture(app, smoke, w, 545, vec![Act::Move(at.0, at.1), Act::Pause(80), Act::Secondary, Act::Pause(400)]);
        }
        545 => wait_for(app, smoke, 546, 3000, move |app, _| app.overlay_visible(w, "ctxmenu")),
        546 => {
            smoke.check("a real right-click on the title bar's drag region opens the chrome's menu", app.overlay_visible(w, "ctxmenu"), "no menu (the OS's own?)");
            let at = RUN.with(|r| r.borrow().caption);
            gesture(app, smoke, w, 547, click(at));
        }
        547 => wait_for(app, smoke, 548, 3000, move |app, _| !app.overlay_visible(w, "ctxmenu")),
        548 => {
            smoke.check("a real click on the drag region closes it", !app.overlay_visible(w, "ctxmenu"), "still open");
            // ── A link dragged out of one page into another ──────────────────
            // Through the system's drag and drop: the source page starts a
            // real OLE drag (off-screen pages hand it to DoDragDrop) and the
            // other page's window takes the drop.
            let a = app.create_tab(w, &serve_page(DRAG_SRC), TabOpts { active: true, ..Default::default() })?;
            let b = app.create_tab(w, &serve_page(DROP_DST), TabOpts { active: true, ..Default::default() })?;
            call(app, target, w, "tab:split", vec![json!(a), json!("right")]);
            after_event(app);
            RUN.with(|r| r.borrow_mut().drag = (a, b));
            wait_for(app, smoke, 549, 15_000, move |app, _| {
                layout::split::is_split(app, w).is_some() && page_ready(app, w, a, "Smoke drag source") && page_ready(app, w, b, "Smoke drop")
            });
        }
        549 => {
            let (a, _) = RUN.with(|r| r.borrow().drag);
            let ask = move |app: &App| probe_tab(app, w, a, "ri-link", "(r => [r.left + r.width / 2, r.top + r.height / 2])(document.getElementById('l').getBoundingClientRect())");
            probe_until(app, smoke, 550, 5000, "ri-link", ask, |v| v.is_array());
        }
        550 => {
            let (a, b) = RUN.with(|r| r.borrow().drag);
            let (Some((lx, ly)), ra, rb) = (point(probe_value(smoke, "ri-link")), super::view_rect(app, w, a), super::view_rect(app, w, b)) else {
                smoke.check("the link to drag is on screen", false, "no rect");
                return done(smoke);
            };
            let from = screen(app, w, ra.x + lx, ra.y + ly);
            let to = screen(app, w, rb.x + rb.w / 2.0, rb.y + rb.h / 2.0);
            gesture(app, smoke, w, 551, drag(from, to));
        }
        551 => {
            let (_, b) = RUN.with(|r| r.borrow().drag);
            let ask = move |app: &App| probe_tab(app, w, b, "ri-drop", "window.got");
            probe_until(app, smoke, 552, 5000, "ri-drop", ask, |v| v.as_str().is_some_and(|s| !s.is_empty()));
        }
        552 => {
            let got = probe_value(smoke, "ri-drop").cloned().unwrap_or(Value::Null);
            let mode = if ns_engine::osr_enabled() { "off-screen" } else { "windowed" };
            smoke.check(
                &format!("a real drag carries a link out of one page into another ({mode} pages)"),
                got == json!("https://example.com/dragged"),
                &got,
            );
            call(app, target, w, "tab:closeSplit", vec![]);
            after_event(app);
            return done(smoke);
        }
        _ => return Some(1),
    }
    None
}
