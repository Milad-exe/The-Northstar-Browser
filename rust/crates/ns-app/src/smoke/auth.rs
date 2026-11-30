//! Smoke steps for a site's sign-in request (HTTP Basic): Northstar's card
//! asks, naming the site and its realm and offering a saved login (never in
//! a private tab); the right credentials load the page, wrong ones ask
//! again, Cancel shows the server's 401 page, closing the tab with the card
//! up is safe, and the engine shows no window of its own.

use std::{
    cell::RefCell,
    sync::atomic::{AtomicUsize, Ordering},
};

use serde_json::json;

use super::{brand, page_ready, schedule, shot, wait_for, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    features::dialogs,
    handlers,
    ipc::{Call, Kind, ViewKey},
};

pub const FIRST: usize = 830;
pub const LAST: usize = 849;

const OK: &str = "<!doctype html><title>Signed in</title><p>in</p>";
const DENIED: &str = "<!doctype html><title>Denied</title><p>401</p>";
/// `Basic` + base64("user:pass").
const GOOD: &str = "authorization: basic dxnlcjpwyxnz";

/// Sign-in attempts with the wrong credentials, across the fixtures.
static WRONG: AtomicUsize = AtomicUsize::new(0);

/// A site whose every path asks for user / pass (realm "smoke").
fn serve() -> String {
    use std::io::{Read, Write};
    let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
    let base = format!("http://{}", listener.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut stream in listener.incoming().flatten() {
            std::thread::spawn(move || {
                let mut req = [0u8; 4096];
                let n = stream.read(&mut req).unwrap_or(0);
                let head = String::from_utf8_lossy(&req[..n]).to_lowercase();
                let sent = head.contains("\nauthorization:");
                let good = head.lines().any(|l| l.trim() == GOOD);
                if sent && !good {
                    WRONG.fetch_add(1, Ordering::SeqCst);
                }
                let (status, body) = if good { ("200 OK", OK) } else { ("401 Unauthorized\r\nWWW-Authenticate: Basic realm=\"smoke\"", DENIED) };
                let _ = write!(stream, "HTTP/1.1 {status}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
                let _ = stream.write_all(body.as_bytes());
            });
        }
    });
    base
}

#[derive(Default)]
struct Run {
    base: String,
    tab: u32,
    theme: serde_json::Value,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn open(app: &mut App, w: u32, private: bool) -> Option<u32> {
    let base = serve();
    // A saved login for the site: offered in a normal tab, not a private one.
    app.state.store.passwords.upsert(&base, "user", "pass");
    let t = app.create_tab(w, &format!("{base}/auth"), TabOpts { active: true, private, ..Default::default() })?;
    RUN.with(|r| {
        let mut r = r.borrow_mut();
        r.base = base;
        r.tab = t;
    });
    Some(t)
}

fn tab() -> u32 {
    RUN.with(|r| r.borrow().tab)
}

fn signin_until(smoke: &mut Smoke, app: &App, w: u32, n: usize) {
    wait_for(app, smoke, n, 8_000, move |app, _| dialogs::shown(app, w).is_some_and(|d| d["kind"] == json!("signin")));
}

/// Answer the card as its buttons do.
fn answer(app: &mut App, target: &Target, w: u32, login: Option<(&str, &str)>) {
    let args = match login {
        Some((u, p)) => vec![json!(true), json!(u), json!(p)],
        None => vec![json!(false), json!(null), json!(null)],
    };
    let c = Call { from: ViewKey::Overlay(w, dialogs::OVERLAY.into()), kind: Kind::Send, channel: "dialog:answer".into(), args, trusted: true };
    if let Err(e) = handlers::route(app, target, &c) {
        println!("  sign-in answer failed: {e}");
    }
}

fn card_up(app: &App, w: u32) -> bool {
    app.overlay_visible(w, dialogs::OVERLAY)
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    let next = super::see_through::FIRST;
    match n {
        830 => {
            brand::remember_windows();
            open(app, w, false)?;
            signin_until(smoke, app, w, 831);
        }
        831 => {
            let d = dialogs::shown(app, w).unwrap_or_default();
            let base = RUN.with(|r| r.borrow().base.clone());
            smoke.check("a sign-in request shows Northstar's card, naming the site and its realm", card_up(app, w) && d["host"] == json!(base) && d["realm"] == json!("smoke") && d["proxy"] == json!(false), &d);
            smoke.check("the card offers the site's saved login", d["username"] == json!("user") && d["password"] == json!("pass"), &d);
            smoke.check("the card says a plain-http connection is not private", d["secure"] == json!(false), &d);
            let fresh = brand::new_windows(app);
            smoke.check("a sign-in request shows no window of the engine's own", fresh.is_empty(), format!("{fresh:?}"));
            shot(app, w, "831-signin");
            let theme = app.state.get("theme");
            RUN.with(|r| r.borrow_mut().theme = theme);
            super::call(app, target, w, "settings-set", vec![json!("theme"), json!("fog")]);
            schedule(app, 832, 1200);
        }
        832 => {
            shot(app, w, "831-signin-light");
            let theme = RUN.with(|r| r.borrow().theme.clone());
            super::call(app, target, w, "settings-set", vec![json!("theme"), theme]);
            WRONG.store(0, Ordering::SeqCst);
            answer(app, target, w, Some(("user", "nope")));
            wait_for(app, smoke, 833, 8_000, move |app, _| WRONG.load(Ordering::SeqCst) > 0 && dialogs::shown(app, w).is_some_and(|d| d["kind"] == json!("signin")));
        }
        833 => {
            smoke.check("wrong credentials ask again", WRONG.load(Ordering::SeqCst) > 0 && dialogs::shown(app, w).is_some(), WRONG.load(Ordering::SeqCst));
            answer(app, target, w, Some(("user", "pass")));
            let t = tab();
            wait_for(app, smoke, 834, 8_000, move |app, _| page_ready(app, w, t, "Signed in"));
        }
        834 => {
            let t = tab();
            smoke.check("the right credentials load the page", page_ready(app, w, t, "Signed in") && !card_up(app, w), card_up(app, w));
            if let Some(win) = app.windows.get_mut(&w) {
                win.remove_tab(t);
            }
            open(app, w, true)?;
            signin_until(smoke, app, w, 835);
        }
        835 => {
            let d = dialogs::shown(app, w).unwrap_or_default();
            smoke.check("a private tab is offered no saved login", d["kind"] == json!("signin") && d["username"] == json!("") && d["password"] == json!(""), &d);
            answer(app, target, w, None);
            let t = tab();
            wait_for(app, smoke, 836, 8_000, move |app, _| page_ready(app, w, t, "Denied"));
        }
        836 => {
            let t = tab();
            smoke.check("Cancel shows the server's 401 page", page_ready(app, w, t, "Denied") && !card_up(app, w), card_up(app, w));
            if let Some(win) = app.windows.get_mut(&w) {
                win.remove_tab(t);
            }
            open(app, w, false)?;
            signin_until(smoke, app, w, 837);
        }
        837 => {
            // Closing the tab with the card up: under Chromium's own sign-in
            // window this crashed the browser.
            let t = tab();
            if let Some(win) = app.windows.get_mut(&w) {
                win.remove_tab(t);
            }
            schedule(app, 838, 1500);
        }
        838 => {
            smoke.check("closing a tab with its sign-in card up takes the card with it", !card_up(app, w) && dialogs::shown(app, w).is_none(), card_up(app, w));
            let fresh = brand::new_windows(app);
            smoke.check("no engine window came up through the sign-in steps", fresh.is_empty(), format!("{fresh:?}"));
            schedule(app, next, 300);
        }
        _ => return Some(1),
    }
    None
}
