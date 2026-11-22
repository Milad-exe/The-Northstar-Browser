//! Smoke steps for the main-process behaviour ported from main.js and
//! friends: window geometry across runs, per-site zoom, the shortcuts with
//! no other test, screen sharing, the page menu's link and video rows, the
//! startup switches and app id, and dropping dormant containers.

use std::cell::RefCell;

use serde_json::{json, Value};

use super::{call, probe_tab, probe_value, schedule, serve_page, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    event::UserEvent,
    features,
    handlers,
    ipc::{Call, Kind, ViewKey},
    view::Window,
    window::Bounds,
};

pub const FIRST: usize = 450;

const PAGE: &str = "<!doctype html><title>Smoke behaviour page</title><p>Behaviour page.</p>";
/// A playing video (from a canvas, so its frame can be read) at the page's
/// top-left corner.
const VIDEO: &str = "<!doctype html><title>Smoke video</title><style>body{margin:0}</style><video id=\"v\" width=\"160\" height=\"120\" muted autoplay></video><canvas id=\"c\" width=\"160\" height=\"120\" style=\"display:none\"></canvas><script>const c=document.getElementById('c'),g=c.getContext('2d');let n=0;setInterval(()=>{g.fillStyle=n++%2?'#c03':'#03c';g.fillRect(0,0,160,120)},50);const v=document.getElementById('v');v.srcObject=c.captureStream(20);v.play().catch(()=>{});</script>";

#[derive(Default)]
struct Run {
    page: String,
    tab: u32,
    second: u32,
    source: u32,
    video: u32,
    probe_window: Option<Window>,
    dormant: String,
    named: String,
    other_window: Option<u32>,
}

thread_local! {
    static RUN: RefCell<Run> = RefCell::new(Run::default());
}

fn tab_url(app: &App, w: u32, i: u32) -> String {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).map(|t| t.url.clone()).unwrap_or_default()
}

fn live(app: &App, w: u32, i: u32) -> String {
    app.windows.get(&w).and_then(|x| x.tabs.get(&i)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default()
}

fn zoom_of(app: &App, w: u32, i: u32) -> f64 {
    app.windows.get(&w).and_then(|x| x.zoom.get(&i)).copied().unwrap_or(1.0)
}

fn overlay_pick(app: &mut App, target: &Target, w: u32, index: usize) {
    let c = Call { from: ViewKey::Overlay(w, "ctxmenu".into()), kind: Kind::Send, channel: "ctxmenu:pick".into(), args: vec![json!([index])], trusted: true };
    let _ = handlers::route(app, target, &c);
}

/// Open the page menu as the engine would for a right-click at CSS point
/// (x, y) of tab `i`, then pick the row labelled `label`.
fn menu_pick(app: &mut App, target: &Target, w: u32, i: u32, info: Value, label: &str) -> bool {
    let scale = app.windows.get(&w).map(|x| x.scale()).unwrap_or(1.0);
    let mut d = info;
    d["id"] = json!(9_000_000u64 + i as u64);
    d["w"] = json!(w);
    d["i"] = json!(i);
    d["x"] = json!((d["x"].as_f64().unwrap_or(0.0) * scale).round());
    d["y"] = json!((d["y"].as_f64().unwrap_or(0.0) * scale).round());
    features::on_event(app, target, &UserEvent::Feature("panels", "ctx-request".into(), d));
    let labels = features::panels::menu_labels(app, w);
    match labels.iter().position(|l| l == label) {
        Some(ix) => {
            overlay_pick(app, target, w, ix);
            true
        }
        None => {
            println!("  menu has no {label:?}: {labels:?}");
            false
        }
    }
}

pub fn step(app: &mut App, target: &Target, smoke: &mut Smoke, n: usize) -> Option<i32> {
    let w = *app.windows.keys().next()?;
    match n {
        // ── Zoom, shortcuts ──────────────────────────────────────────────────
        450 => {
            let page = serve_page(PAGE);
            let t = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.page = page;
                r.tab = t;
            });
            schedule(app, 451, 1500);
        }
        451 => {
            let (page, t) = RUN.with(|r| (r.borrow().page.clone(), r.borrow().tab));
            handlers::run_action(app, target, w, "zoom-in");
            let origin = features::looks::origin_of(&page).unwrap_or_default();
            let level = app.state.get("siteZoom").get(&origin).and_then(Value::as_f64);
            smoke.check("zooming a site remembers its level", level.is_some_and(|l| (1.2f64.powf(l) - 1.1).abs() < 0.01), format!("{level:?}"));
            // Another page on the site opens at that size.
            let second = app.create_tab(w, &format!("{page}?again"), TabOpts { active: true, ..Default::default() })?;
            // Ctrl+U on the first page: its source beside it.
            app.activate(w, t);
            handlers::run_action(app, target, w, "view-source");
            let source = app.windows.get(&w).and_then(|x| x.active).unwrap_or(0);
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.second = second;
                r.source = source;
            });
            schedule(app, 452, 1500);
        }
        452 => {
            let (page, t, second, source) = RUN.with(|r| {
                let r = r.borrow();
                (r.page.clone(), r.tab, r.second, r.source)
            });
            let z = zoom_of(app, w, second);
            smoke.check("a page on that site opens at the remembered zoom", (z - 1.1).abs() < 0.01, z);
            // The source tab shows the page's markup as text (checked next step).
            let frame = live(app, w, source);
            smoke.check("Ctrl+U opens a new tab on the page", source != t && frame.contains(&page), &frame);
            probe_tab(app, w, source, "source", "(document.body && document.body.innerText || '').includes('<title>Smoke behaviour page</title>')");
            // Back to 100% forgets the site.
            app.activate(w, second);
            handlers::run_action(app, target, w, "zoom-reset");
            let origin = features::looks::origin_of(&page).unwrap_or_default();
            smoke.check("zoom back to 100% forgets the site", app.state.get("siteZoom").get(&origin).is_none(), app.state.get("siteZoom"));
            // Shortcuts: pin, duplicate, private tab, Ctrl+Shift+D, the bookmarks page.
            handlers::run_action(app, target, w, "pin-tab");
            let pinned = app.windows.get(&w).and_then(|x| x.tabs.get(&second)).map(|x| x.pinned).unwrap_or(false);
            handlers::run_action(app, target, w, "pin-tab");
            smoke.check("Ctrl+Shift+L pins the tab", pinned, pinned);
            let before = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            handlers::run_action(app, target, w, "duplicate-tab");
            let dup = app.windows.get(&w).and_then(|x| x.active).unwrap_or(0);
            smoke.check("Ctrl+Shift+K duplicates the tab", dup != second && tab_url(app, w, dup) == tab_url(app, w, second), tab_url(app, w, dup));
            handlers::run_action(app, target, w, "new-private-tab");
            let p = app.windows.get(&w).and_then(|x| x.active).and_then(|a| app.windows.get(&w)?.tabs.get(&a)).map(|t| (t.private, t.url.clone()));
            smoke.check("Ctrl+Alt+T opens a private new-tab page", p.as_ref().is_some_and(|(private, url)| *private && url == "home"), format!("{p:?}"));
            handlers::run_action(app, target, w, "bookmarks");
            let shown = app.windows.get(&w).and_then(|x| x.active).map(|a| tab_url(app, w, a)).unwrap_or_default();
            smoke.check("Ctrl+Shift+O opens the bookmarks page", shown == "bookmarks", &shown);
            let after = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("each of those made one tab", after == before + 3, format!("{before} → {after}"));
            let space = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_default();
            let folder = features::library::add_all_tabs(app, w, &space);
            smoke.check("Ctrl+Shift+D files the space's web tabs in a folder", !folder.is_null(), &folder);
            // A second window, closed by Ctrl+Shift+W.
            let nw = app.open_window(target, false);
            RUN.with(|r| r.borrow_mut().other_window = nw);
            schedule(app, 453, 1500);
        }
        453 => {
            let src = probe_value(smoke, "source").cloned().unwrap_or_default();
            smoke.check("that tab shows the page's source", src == json!(true), &src);
            let nw = RUN.with(|r| r.borrow().other_window);
            if let Some(nw) = nw {
                handlers::run_action(app, target, nw, "close-window");
            }
            smoke.check("Ctrl+Shift+W closes its window", nw.is_some_and(|nw| !app.windows.contains_key(&nw)) && app.windows.contains_key(&w), app.windows.len());
            // ── Window geometry ──────────────────────────────────────────────
            if let Some(win) = app.windows.get(&w) {
                win.window.set_screen_bounds(60.0, 50.0, 1100.0, 760.0);
            }
            schedule(app, 454, 1200);
        }
        454 => {
            let saved = app.state.get("windowBounds");
            let near = |k: &str, v: f64| saved[k].as_f64().is_some_and(|x| (x - v).abs() <= 2.0);
            smoke.check("moving and resizing the window is saved", near("x", 60.0) && near("y", 50.0) && near("width", 1100.0) && near("height", 760.0), &saved);
            // What the next run's first window gets: saved, maximized; and a
            // window from a display that is gone comes back on screen.
            app.state.set("windowState", json!({"normalBounds": {"x": 70, "y": 60, "width": 1000, "height": 700}, "isMaximized": true, "isFullScreen": false}));
            let (at, show) = features::winstate::placement(app);
            smoke.check("the saved state opens maximized", show == ns_engine::ShowAs::Maximized && at == Some(Bounds { x: 70.0, y: 60.0, w: 1000.0, h: 700.0 }), format!("{at:?} {show:?}"));
            let win = Window::new_at(900.0, 650.0, "Smoke placement", at, show);
            RUN.with(|r| r.borrow_mut().probe_window = Some(win));
            app.state.set("windowState", json!({"normalBounds": {"x": -40000, "y": 30000, "width": 1000, "height": 700}}));
            let (gone, _) = features::winstate::placement(app);
            let primary = ns_engine::work_areas().first().copied().unwrap_or_default();
            smoke.check("a window saved off every display comes back on the primary one", gone.is_some_and(|g| g.x == primary.x && g.y == primary.y && g.w == 1000.0), format!("{gone:?} {primary:?}"));
            schedule(app, 455, 1200);
        }
        455 => {
            let max = RUN.with(|r| r.borrow().probe_window.as_ref().map(|x| x.is_maximized()));
            smoke.check("a window made with that state is maximized", max == Some(true), format!("{max:?}"));
            RUN.with(|r| r.borrow_mut().probe_window = None);
            // Put the run's own state back.
            features::winstate::on_resized(app, w);
            // ── Screen sharing asks, then shares ─────────────────────────────
            let t = RUN.with(|r| r.borrow().tab);
            app.activate(w, t);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
                crate::surface::eval_with_gesture(
                    v,
                    "window.__share = 'waiting'; navigator.mediaDevices.getDisplayMedia({video: true}).then(s => { window.__stream = s; window.__share = 'ok:' + s.getVideoTracks().length; }).catch(e => { window.__share = 'err:' + e.name; })",
                );
            }
            schedule(app, 456, 1500);
        }
        456 => {
            let asking = app.overlay_visible(w, "permission");
            smoke.check("sharing the screen asks first", asking, asking);
            let id = features::panels::pending_permission(app, w);
            let c = Call { from: ViewKey::Overlay(w, "permission".into()), kind: Kind::Invoke, channel: "permission-decide".into(), args: vec![json!({"id": id, "allowed": true})], trusted: true };
            let _ = handlers::route(app, target, &c);
            schedule(app, 457, 2000);
        }
        457 => {
            let t = RUN.with(|r| r.borrow().tab);
            probe_tab(app, w, t, "share", "window.__share");
            probe_tab(app, w, t, "switches", "[typeof window.IdentityCredential, navigator.webdriver]");
            schedule(app, 458, 600);
        }
        458 => {
            let t = RUN.with(|r| r.borrow().tab);
            let share = probe_value(smoke, "share").cloned().unwrap_or_default();
            smoke.check("allowing shares the screen", share == json!("ok:1"), &share);
            let capturing = features::session::is_capturing(app, w, t);
            smoke.check("a tab sharing its screen is never slept", capturing, capturing);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
                let _ = v.evaluate_script("window.__stream && window.__stream.getTracks().forEach(t => t.stop())");
            }
            let sw = probe_value(smoke, "switches").cloned().unwrap_or_default();
            smoke.check("FedCM is off and the page is not marked automated", sw == json!(["undefined", false]), &sw);
            // ── Process ──────────────────────────────────────────────────────
            let id = features::process::app_user_model_id();
            smoke.check("the process runs under the installer's app id", id.as_deref() == Some(features::process::APP_USER_MODEL_ID), format!("{id:?}"));
            let gpu = call(app, target, w, "gpu:launched-with", vec![]);
            smoke.check("Settings sees what graphics acceleration started with", gpu == json!(true), &gpu);
            // Dormant containers: an unused auto one goes, a named one stays.
            let space = app.windows.get(&w).map(|x| x.workspace.clone()).unwrap_or_default();
            let dormant = app.state.store.containers.create_for_url("https://dormant.invalid/", &space).id;
            let named = app.state.store.containers.create_named("Smoke kept").id;
            RUN.with(|r| {
                let mut r = r.borrow_mut();
                r.dormant = dormant;
                r.named = named;
            });
            features::process::gc_containers(app);
            // ── The page menu: link rows ─────────────────────────────────────
            let page = RUN.with(|r| r.borrow().page.clone());
            let link = format!("{page}?linked");
            let info = json!({"x": 10, "y": 10, "media": "", "link": link, "page": page, "native": []});
            let ok = menu_pick(app, target, w, t, info.clone(), "Bookmark link");
            let has = app.state.store.bookmarks_for(&space).has(&link, None);
            smoke.check("\"Bookmark link\" bookmarks it in the window's space", ok && has, has);
            let ok = menu_pick(app, target, w, t, info, "Open link beside this page");
            let split = features::layout::split::is_split(app, w);
            let paired = split.and_then(|(a, b)| Some(tab_url(app, w, if a == t { b } else { a })));
            smoke.check("\"Open link beside this page\" splits it beside", ok && split.is_some_and(|(a, b)| a == t || b == t) && paired.as_deref() == Some(link.as_str()), format!("{split:?} {paired:?}"));
            features::layout::split::close(app, w);
            // A page with a playing video for the media rows.
            let video = app.create_tab(w, &serve_page(VIDEO), TabOpts { active: true, ..Default::default() })?;
            RUN.with(|r| r.borrow_mut().video = video);
            schedule(app, 459, 2500);
        }
        459 => {
            let (dormant, named, video) = RUN.with(|r| {
                let r = r.borrow();
                (r.dormant.clone(), r.named.clone(), r.video)
            });
            let c = &app.state.store.containers;
            smoke.check("a dormant container with no sign-in is dropped", c.meta(&dormant).is_none(), &dormant);
            smoke.check("a named container is kept", c.meta(&named).is_some(), &named);
            let page = live(app, w, video);
            let info = json!({"x": 40, "y": 40, "media": "video", "src": format!("{page}#v"), "page": page, "native": [], "mediaLoop": false, "mediaControls": false});
            let looped = menu_pick(app, target, w, video, info.clone(), "Loop");
            let saved = menu_pick(app, target, w, video, info, "Save video frame as…");
            smoke.check("the video menu offers Loop and Save video frame as…", looped && saved, format!("{looped} {saved}"));
            probe_tab(app, w, video, "loop", "document.getElementById('v').loop");
            schedule(app, 460, 2000);
        }
        460 => {
            let lp = probe_value(smoke, "loop").cloned().unwrap_or_default();
            smoke.check("\"Loop\" loops the clicked video", lp == json!(true), &lp);
            let file = app.state.data_dir.join("video-frame.png");
            let head = std::fs::read(&file).ok().map(|b| b.starts_with(b"\x89PNG")).unwrap_or(false);
            smoke.check("\"Save video frame as…\" writes the frame as a PNG", head, file.display());
            schedule(app, super::real_input::FIRST, 300);
        }
        _ => return Some(1),
    }
    None
}
