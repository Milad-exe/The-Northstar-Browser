//! Smoke steps for the engine's own surfaces: nothing a page can bring up
//! (a notification, alert / confirm / prompt, the leave-page question, a
//! sign-in request) shows a window the engine draws itself — each is
//! Northstar's.

use std::cell::RefCell;

use super::{schedule, Smoke};
use crate::app::{App, Target, TabOpts};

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
    before: Vec<isize>,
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

/// Windows that appeared since `remember_windows`.
pub(super) fn new_windows() -> Vec<(isize, String, String)> {
    let before = RUN.with(|r| r.borrow().before.clone());
    windows_of_process().into_iter().filter(|w| !before.contains(&w.0)).collect()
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
fn report(smoke: &mut Smoke, what: &str) {
    let fresh = new_windows();
    for (_, class, title) in &fresh {
        println!("  {what}: window {class:?} {title:?}");
    }
    smoke.check(&format!("{what} shows no window of the engine's own"), fresh.is_empty(), format!("{fresh:?}"));
}

pub fn step(app: &mut App, _target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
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
        762 => {
            report(smoke, "a web notification");
            remember_windows();
            eval(app, w, "setTimeout(() => alert('smoke alert'), 0)");
            schedule(app, 763, 1500);
        }
        763 => {
            report(smoke, "alert()");
            close(app, w);
            open(app, w, "/")?;
            schedule(app, 764, 2000);
        }
        764 => {
            remember_windows();
            eval(app, w, "setTimeout(() => window.__c = confirm('smoke confirm'), 0)");
            schedule(app, 765, 1500);
        }
        765 => {
            report(smoke, "confirm()");
            close(app, w);
            open(app, w, "/")?;
            schedule(app, 766, 2000);
        }
        766 => {
            remember_windows();
            eval(app, w, "setTimeout(() => window.__p = prompt('smoke prompt', 'x'), 0)");
            schedule(app, 767, 1500);
        }
        767 => {
            report(smoke, "prompt()");
            close(app, w);
            open(app, w, "/")?;
            schedule(app, 768, 2000);
        }
        768 => {
            eval(app, w, "document.body.click(); window.onbeforeunload = (e) => { e.preventDefault(); e.returnValue = ''; }; document.querySelector('p').textContent = 'edited';");
            schedule(app, 769, 500);
        }
        769 => {
            remember_windows();
            let base = RUN.with(|r| r.borrow().base.clone());
            let t = RUN.with(|r| r.borrow().tab);
            app.load_in_tab(w, t, &format!("{base}/?away"));
            schedule(app, 770, 1500);
        }
        770 => {
            report(smoke, "the leave-page question");
            close(app, w);
            remember_windows();
            open(app, w, "/auth")?;
            schedule(app, 771, 2500);
        }
        771 => {
            report(smoke, "a sign-in request");
            close(app, w);
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
