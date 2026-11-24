//! Smoke steps for the engine's own surfaces: nothing a page can bring up
//! (a notification, alert / confirm / prompt, the leave-page question, a
//! sign-in request) shows a window the engine draws itself — each is
//! Northstar's. The page dialogs are answered through their card's own
//! IPC, as a click would.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{probe_tab, probe_until, probe_value, schedule, shot, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    features::dialogs,
    handlers,
    ipc::{Call, Kind, ViewKey},
};

pub const FIRST: usize = 760;
pub const LAST: usize = 799;

const PAGE: &str = "<!doctype html><title>Smoke brand</title><p>brand</p>";

/// Serves `PAGE` at /, and a Basic sign-in request at /auth.
fn serve() -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut req = [0u8; 2048];
                let n = stream.read(&mut req).unwrap_or(0);
                let line = String::from_utf8_lossy(&req[..n]);
                let path = line.split_whitespace().nth(1).unwrap_or("/").to_string();
                let auth = path.starts_with("/auth") && !line.contains("Authorization:");
                let head = if auth { "401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"smoke\"" } else { "200 OK" };
                let _ = write!(stream, "HTTP/1.1 {head}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", PAGE.len());
                let _ = stream.write_all(PAGE.as_bytes());
            });
        }
    });
    base
}

#[derive(Default)]
struct Run {
    base: String,
    tab: u32,
    other: u32,
    before: Vec<isize>,
    theme: Value,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

/// This process's visible top-level windows: (handle, class, title).
fn windows_of_process() -> Vec<(isize, String, String)> {
    use windows::{
        core::BOOL,
        Win32::{
            Foundation::{HWND, LPARAM},
            UI::WindowsAndMessaging::{EnumWindows, GetClassNameW, GetWindowTextW, GetWindowThreadProcessId, IsWindowVisible},
        },
    };
    unsafe extern "system" fn each(h: HWND, l: LPARAM) -> BOOL {
        let list = &mut *(l.0 as *mut Vec<(isize, String, String)>);
        let mut pid = 0u32;
        GetWindowThreadProcessId(h, Some(&mut pid));
        if pid == std::process::id() && IsWindowVisible(h).as_bool() {
            let mut c = [0u16; 128];
            let n = GetClassNameW(h, &mut c).max(0) as usize;
            let mut t = [0u16; 256];
            let m = GetWindowTextW(h, &mut t).max(0) as usize;
            list.push((h.0 as isize, String::from_utf16_lossy(&c[..n]), String::from_utf16_lossy(&t[..m])));
        }
        BOOL(1)
    }
    let mut list = Vec::new();
    // SAFETY: the callback only reads window state and pushes to `list`.
    let _ = unsafe { EnumWindows(Some(each), LPARAM(&mut list as *mut _ as isize)) };
    list
}

pub(super) fn remember_windows() {
    let now = windows_of_process().into_iter().map(|w| w.0).collect();
    RUN.with(|r| r.borrow_mut().before = now);
}

/// Windows that appeared since `remember_windows`, other than Northstar's
/// own popups (overlays are owned by the browser window).
pub(super) fn new_windows(app: &App) -> Vec<(isize, String, String)> {
    let before = RUN.with(|r| r.borrow().before.clone());
    let ours: Vec<isize> = app
        .windows
        .values()
        .flat_map(|x| crate::capture::visible_popups(windows::Win32::Foundation::HWND(x.window.hwnd() as _)))
        .map(|h| h.0 as isize)
        .collect();
    windows_of_process().into_iter().filter(|w| !before.contains(&w.0) && !ours.contains(&w.0)).collect()
}

fn open(app: &mut App, w: u32, path: &str) -> Option<u32> {
    let base = RUN.with(|r| r.borrow().base.clone());
    let t = app.create_tab(w, &format!("{base}{path}"), TabOpts { active: true, ..Default::default() })?;
    RUN.with(|r| r.borrow_mut().tab = t);
    Some(t)
}

fn eval(app: &App, w: u32, js: &str) {
    let t = RUN.with(|r| r.borrow().tab);
    if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
        v.eval_with_gesture(js);
    }
}

fn close(app: &mut App, w: u32) {
    let t = RUN.with(|r| r.borrow().tab);
    if let Some(win) = app.windows.get_mut(&w) {
        win.remove_tab(t);
    }
}

/// What a surface brought up: checked, and printed for diagnosis.
fn report(app: &App, smoke: &mut Smoke, what: &str) {
    let fresh = new_windows(app);
    for (_, class, title) in &fresh {
        println!("  {what}: window {class:?} {title:?}");
    }
    smoke.check(&format!("{what} shows no window of the engine's own"), fresh.is_empty(), format!("{fresh:?}"));
}

/// Answer the dialog on screen the way its card does.
fn answer(app: &mut App, target: &Target, w: u32, ok: bool, text: Option<&str>) {
    let c = Call { from: ViewKey::Overlay(w, dialogs::OVERLAY.into()), kind: Kind::Send, channel: "dialog:answer".into(), args: vec![json!(ok), json!(text)], trusted: true };
    if let Err(e) = handlers::route(app, target, &c) {
        println!("  dialog answer failed: {e}");
    }
}

/// The page's `window.__r`, once it is `want`.
fn result_until(app: &App, smoke: &mut Smoke, w: u32, n: usize, want: &'static str) {
    let t = RUN.with(|r| r.borrow().tab);
    probe_until(app, smoke, n, 5_000, "brand-r", move |app| probe_tab(app, w, t, "brand-r", "window.__r"), move |v| v == &json!(want));
}

fn result(smoke: &Smoke) -> Value {
    probe_value(smoke, "brand-r").cloned().unwrap_or(Value::Null)
}

/// Wait for a dialog of `kind` on screen, then run step `n`.
fn dialog_until(app: &App, smoke: &mut Smoke, w: u32, n: usize, kind: &'static str) {
    wait_for(app, smoke, n, 5_000, move |_, _| dialogs::shown(w).is_some_and(|d| d["kind"] == json!(kind)));
}

fn card_up(app: &App, w: u32) -> bool {
    app.overlay_visible(w, dialogs::OVERLAY)
}

fn tab_url(app: &App, w: u32) -> String {
    let t = RUN.with(|r| r.borrow().tab);
    app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default()
}

fn devtools_windows() -> Vec<(isize, String, String)> {
    windows_of_process().into_iter().filter(|w| w.2.starts_with("DevTools")).collect()
}

/// A window's class icons (big, small): its title bar and taskbar show them.
fn class_icons(h: isize) -> (usize, usize) {
    use windows::Win32::{
        Foundation::HWND,
        UI::WindowsAndMessaging::{GetClassLongPtrW, GCLP_HICON, GCLP_HICONSM},
    };
    // SAFETY: a window handle of this process.
    unsafe { (GetClassLongPtrW(HWND(h as _), GCLP_HICON), GetClassLongPtrW(HWND(h as _), GCLP_HICONSM)) }
}

fn post_close(h: isize) {
    use windows::Win32::{
        Foundation::{HWND, LPARAM, WPARAM},
        UI::WindowsAndMessaging::{PostMessageW, WM_CLOSE},
    };
    // SAFETY: a window handle of this process.
    if let Err(e) = unsafe { PostMessageW(Some(HWND(h as _)), WM_CLOSE, WPARAM(0), LPARAM(0)) } {
        println!("  closing a window failed: {e}");
    }
}

fn page(app: &App, w: u32) -> Option<ns_engine::ViewId> {
    let t = RUN.with(|r| r.borrow().tab);
    app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()).map(|v| v.id())
}

/// No window title names Chromium, Chrome or CEF.
fn unbranded(list: &[(isize, String, String)]) -> bool {
    list.iter().all(|(_, _, title)| {
        let t = title.to_lowercase();
        !t.contains("chromium") && !t.contains("chrome") && !t.contains("cef")
    })
}

/// Screenshots of new windows (with NORTHSTAR_SHOTS), title bar and all.
fn save_windows(list: &[(isize, String, String)], name: &str) {
    let Ok(dir) = std::env::var("NORTHSTAR_SHOTS") else { return };
    for (k, (h, class, title)) in list.iter().enumerate() {
        println!("  {name}: window {class:?} {title:?}");
        let path = std::path::Path::new(&dir).join(format!("{name}-{k}.png"));
        match crate::capture::window_png(windows::Win32::Foundation::HWND(*h as _), &path) {
            Ok(()) => println!("  shot {}", path.display()),
            Err(e) => println!("  shot {name} failed: {e}"),
        }
    }
}

const LEAVE_GUARD: &str = "window.onbeforeunload = (e) => { e.preventDefault(); e.returnValue = ''; }; document.querySelector('p').textContent = 'edited';";

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::notify::FIRST;
    match n {
        760 => {
            let base = serve();
            RUN.with(|r| r.borrow_mut().base = base.clone());
            app.state.store.site_permissions.set(&base, "notifications", "allow");
            open(app, w, "/")?;
            schedule(app, 761, 2000);
        }
        761 => {
            remember_windows();
            eval(app, w, "new Notification('Smoke brand', { body: 'hello' })");
            schedule(app, 762, 2000);
        }
        // ── alert / confirm / prompt ──
        762 => {
            report(app, smoke, "a web notification");
            remember_windows();
            eval(app, w, "setTimeout(() => { alert('smoke alert'); window.__r = 'alert done'; }, 0)");
            dialog_until(app, smoke, w, 763, "alert");
        }
        763 => {
            let d = dialogs::shown(w).unwrap_or_default();
            let host = RUN.with(|r| r.borrow().base.trim_start_matches("http://").to_string());
            smoke.check("alert() shows Northstar's dialog, naming the site", card_up(app, w) && d["message"] == json!("smoke alert") && d["host"] == json!(host), &d);
            report(app, smoke, "alert()");
            shot(app, w, "763-alert");
            answer(app, target, w, true, None);
            result_until(app, smoke, w, 764, "alert done");
        }
        764 => {
            smoke.check("OK lets the page carry on, and the dialog goes", result(smoke) == json!("alert done") && !card_up(app, w), result(smoke));
            eval(app, w, "setTimeout(() => { window.__r = 'confirm ' + confirm('smoke confirm'); }, 0)");
            dialog_until(app, smoke, w, 765, "confirm");
        }
        765 => {
            report(app, smoke, "confirm()");
            answer(app, target, w, false, None);
            result_until(app, smoke, w, 766, "confirm false");
        }
        766 => {
            smoke.check("confirm() answered Cancel returns false", result(smoke) == json!("confirm false"), result(smoke));
            eval(app, w, "setTimeout(() => { window.__r = 'prompt ' + prompt('smoke prompt', 'x'); }, 0)");
            dialog_until(app, smoke, w, 767, "prompt");
        }
        767 => {
            let d = dialogs::shown(w).unwrap_or_default();
            smoke.check("prompt() shows its default text", d["value"] == json!("x"), &d);
            report(app, smoke, "prompt()");
            shot(app, w, "767-prompt");
            // The card in a light theme too (the surface follows the theme).
            let theme = app.state.get("theme");
            RUN.with(|r| r.borrow_mut().theme = theme);
            super::call(app, target, w, "settings-set", vec![json!("theme"), json!("fog")]);
            schedule(app, 790, 1200);
        }
        790 => {
            shot(app, w, "767-prompt-light");
            let theme = RUN.with(|r| r.borrow().theme.clone());
            super::call(app, target, w, "settings-set", vec![json!("theme"), theme]);
            answer(app, target, w, true, Some("typed"));
            result_until(app, smoke, w, 768, "prompt typed");
        }
        768 => {
            smoke.check("prompt() returns what was typed", result(smoke) == json!("prompt typed"), result(smoke));
            eval(app, w, "setTimeout(() => { alert('waits'); window.__r = 'waited'; }, 0)");
            dialog_until(app, smoke, w, 769, "alert");
        }
        // ── Tab-modal ──
        769 => {
            let base = RUN.with(|r| r.borrow().base.clone());
            let o = app.create_tab(w, &format!("{base}/?other"), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().other = o);
            schedule(app, 770, 600);
        }
        770 => {
            smoke.check("another tab hides the dialog (it belongs to its tab)", !card_up(app, w) && dialogs::shown(w).is_none(), card_up(app, w));
            let t = RUN.with(|r| r.borrow().tab);
            app.activate(w, t);
            schedule(app, 771, 600);
        }
        771 => {
            smoke.check("back on its tab the dialog shows again", card_up(app, w) && dialogs::shown(w).is_some_and(|d| d["message"] == json!("waits")), card_up(app, w));
            answer(app, target, w, true, None);
            result_until(app, smoke, w, 772, "waited");
        }
        // ── The leave-page question ──
        772 => {
            eval(app, w, LEAVE_GUARD);
            schedule(app, 773, 500);
        }
        773 => {
            remember_windows();
            let (base, t) = RUN.with(|r| (r.borrow().base.clone(), r.borrow().tab));
            app.load_in_tab(w, t, &format!("{base}/?away"));
            dialog_until(app, smoke, w, 774, "leave");
        }
        774 => {
            smoke.check("leaving a page that asks shows Northstar's Leave site? dialog", card_up(app, w), "no card");
            report(app, smoke, "the leave-page question");
            shot(app, w, "774-leave");
            answer(app, target, w, false, None);
            schedule(app, 775, 1000);
        }
        775 => {
            let url = tab_url(app, w);
            smoke.check("Cancel keeps the page", !url.contains("away") && !card_up(app, w), &url);
            let (base, t) = RUN.with(|r| (r.borrow().base.clone(), r.borrow().tab));
            app.load_in_tab(w, t, &format!("{base}/?away"));
            dialog_until(app, smoke, w, 776, "leave");
        }
        776 => {
            answer(app, target, w, true, None);
            wait_for(app, smoke, 777, 5_000, move |app, _| tab_url(app, w).contains("away"));
        }
        777 => {
            smoke.check("Leave goes on to the next page", tab_url(app, w).contains("away"), tab_url(app, w));
            eval(app, w, LEAVE_GUARD);
            schedule(app, 778, 500);
        }
        778 => {
            let (base, t) = RUN.with(|r| (r.borrow().base.clone(), r.borrow().tab));
            app.load_in_tab(w, t, &format!("{base}/?again"));
            dialog_until(app, smoke, w, 779, "leave");
        }
        779 => {
            // Closing the tab while its question is open (under the engine's
            // own dialog this crashed the browser).
            close(app, w);
            schedule(app, 780, 1500);
        }
        780 => {
            smoke.check("closing a tab with its dialog open takes the dialog with it", !card_up(app, w) && dialogs::shown(w).is_none(), card_up(app, w));
            let o = RUN.with(|r| r.borrow().other);
            if let Some(win) = app.windows.get_mut(&w) {
                win.remove_tab(o);
            }
            // Off-screen pages: Chromium shows its own sign-in window (the
            // engine's handler is not asked) and closing that tab crashes —
            // a known gap of the opt-in mode (TODO.md), skipped here.
            if ns_engine::osr_enabled() {
                println!("  skipped: a sign-in request with off-screen pages (known gap)");
                open(app, w, "/")?;
                schedule(app, 782, 2000);
                return None;
            }
            remember_windows();
            open(app, w, "/auth")?;
            schedule(app, 781, 2500);
        }
        // ── Sign-in requests ──
        781 => {
            report(app, smoke, "a sign-in request");
            close(app, w);
            open(app, w, "/")?;
            schedule(app, 782, 2000);
        }
        // ── Windows the engine makes for us: DevTools and page popups ──
        782 => {
            remember_windows();
            if let Some(v) = page(app, w) {
                ns_engine::dev_tools(v);
            }
            schedule(app, 783, 3000);
        }
        783 => {
            let dev = devtools_windows();
            save_windows(&dev, "783-devtools");
            smoke.check("DevTools opens in a window of Northstar's own", dev.len() == 1 && dev[0].1 == "NorthstarDevTools", format!("{dev:?}"));
            smoke.check("no engine window names another product", unbranded(&dev), format!("{dev:?}"));
            let ok = dev.first().is_some_and(|d| class_icons(d.0) != (0, 0));
            smoke.check("the DevTools window carries the app's icon", ok, format!("{:?}", dev.first().map(|d| class_icons(d.0))));
            // Closed with its close box, as a user would.
            if let Some(d) = dev.first() {
                post_close(d.0);
            }
            schedule(app, 787, 1500);
        }
        787 => {
            smoke.check("DevTools closes from its own window", devtools_windows().is_empty(), format!("{:?}", devtools_windows()));
            if let Some(v) = page(app, w) {
                ns_engine::dev_tools(v);
            }
            schedule(app, 788, 2500);
        }
        788 => {
            if let Some(v) = page(app, w) {
                ns_engine::close_dev_tools(v);
            }
            schedule(app, 789, 1500);
        }
        789 => {
            smoke.check("DevTools closed from the page takes its window", devtools_windows().is_empty(), format!("{:?}", devtools_windows()));
            remember_windows();
            let base = RUN.with(|r| r.borrow().base.clone());
            eval(app, w, &format!("window.open('{base}/?popup', 'p', 'width=520,height=420')"));
            schedule(app, 784, 2500);
        }
        784 => {
            let fresh = new_windows(app);
            save_windows(&fresh, "784-popup");
            smoke.check("a page popup's window names no other product", !fresh.is_empty() && unbranded(&fresh), format!("{fresh:?}"));
            // The engine's own pages (chrome://version and the like) carry
            // its name: the address bar never opens one (it searches for the
            // text instead), and pages cannot link to them.
            let typed: Vec<String> = ["chrome://version", "chrome://settings", "about:version"].iter().map(|u| app.resolve_target(u).0).collect();
            smoke.check("the engine's own pages cannot be opened from the address bar", typed.iter().all(|u| !u.starts_with("chrome://") && !u.starts_with("about:version")), format!("{typed:?}"));
            close(app, w);
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
