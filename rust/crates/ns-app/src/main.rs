//! Northstar — native shell.
//!
//! One tao event loop owns every window. Webview callbacks and IPC requests
//! arrive as [`UserEvent`]s; nothing touches app state off the UI thread.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod assets;
mod bridge;
mod capture;
mod event;
mod features;
mod handlers;
mod ipc;
mod logging;
mod netfilter;
mod ops;
mod overlays;
mod shortcuts;
mod smoke;
mod state;
mod window;
mod wv2;

use std::{path::PathBuf, time::{Duration, Instant}};

use tao::{
    event::{Event, StartCause, WindowEvent},
    event_loop::{ControlFlow, EventLoopBuilder},
};

use crate::{app::App, event::UserEvent, ipc::finish, state::State};

struct Args {
    smoke: bool,
    data_dir: PathBuf,
    urls: Vec<String>,
}

fn args() -> Args {
    let mut smoke = false;
    let mut data_dir = None;
    let mut urls = Vec::new();
    let mut it = std::env::args().skip(1);
    while let Some(a) = it.next() {
        match a.as_str() {
            "--smoke" => smoke = true,
            "--data-dir" => data_dir = it.next().map(PathBuf::from),
            s if s.starts_with("--data-dir=") => data_dir = Some(PathBuf::from(&s[11..])),
            s if !s.starts_with("--") => urls.push(s.to_string()),
            _ => {}
        }
    }
    // The native build keeps its own profile; it never writes into the
    // Electron build's folder.
    let data_dir = data_dir.unwrap_or_else(|| {
        let base = std::env::var_os("APPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
        base.join("Northstar Native")
    });
    Args { smoke, data_dir, urls }
}

fn main() {
    let args = args();
    let data_dir = if args.smoke { std::env::temp_dir().join(format!("northstar-smoke-{}", std::process::id())) } else { args.data_dir };
    logging::init(&data_dir);
    log::info!("profile: {}", data_dir.display());

    let event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    let mut app = App::new(event_loop.create_proxy(), State::open(data_dir.clone()), args.smoke);
    let mut smoke = smoke::Smoke::new();
    let urls = args.urls;
    let mut next_tick = Instant::now() + Duration::from_secs(1);

    event_loop.run(move |event, target, flow| {
        *flow = ControlFlow::WaitUntil(next_tick);
        match event {
            Event::NewEvents(StartCause::ResumeTimeReached { .. }) => {
                next_tick = Instant::now() + Duration::from_secs(1);
                *flow = ControlFlow::WaitUntil(next_tick);
                app.state.tick();
                features::on_tick(&mut app, target);
            }
            Event::NewEvents(StartCause::Init) => {
                if let Some(w) = app.open_window(target, false) {
                    for u in &urls {
                        app.pending_url(w, u);
                    }
                }
                if app.smoke {
                    smoke::schedule(&app, 0, 4000);
                }
            }
            Event::UserEvent(UserEvent::Ipc(call, responder)) => {
                if call.channel == "__ns:smoke" {
                    smoke.probes.push((call.str(0).to_string(), call.arg(1).clone()));
                    return;
                }
                let reply = handlers::route(&mut app, target, &call);
                if let Err(e) = &reply {
                    log::debug!("ipc {} → error {e}", call.channel);
                }
                if let Some(r) = responder {
                    match ipc::deferred_id(&reply) {
                        Some(id) => {
                            app.deferred.insert(id, r);
                        }
                        None => finish(r.0, reply),
                    }
                }
                features::after_event(&mut app);
                // A window closed over IPC (the chrome's close button) never
                // produces a window event, so check for the last one here too.
                if app.windows.is_empty() {
                    features::on_quit(&mut app);
                    app.state.flush();
                    *flow = ControlFlow::Exit;
                }
            }
            Event::UserEvent(UserEvent::Smoke(n)) => {
                if let Some(code) = smoke::step(&mut app, target, &mut smoke, n) {
                    app.windows.clear();
                    let _ = std::fs::remove_dir_all(&data_dir);
                    std::process::exit(code);
                }
            }
            Event::UserEvent(ev) => {
                features::on_event(&mut app, target, &ev);
                app.on_page_event(target, ev);
                features::after_event(&mut app);
            }
            Event::WindowEvent { window_id, event, .. } => {
                let Some(w) = app.windows.iter().find(|(_, x)| x.window.id() == window_id).map(|(k, _)| *k) else { return };
                match event {
                    WindowEvent::CloseRequested => app.close_window(w),
                    WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                        if let Some(win) = app.windows.get(&w) {
                            win.relayout();
                            let m = win.window.is_maximized();
                            win.emit("window-maximize-changed", &[serde_json::json!(m)]);
                            let _ = win.chrome.evaluate_script(&format!("document.documentElement.dataset.maximized = '{m}';"));
                        }
                    }
                    WindowEvent::Focused(false) => app.dismiss_popups(w, None),
                    _ => {}
                }
                if app.windows.is_empty() {
                    features::on_quit(&mut app);
                    app.state.flush();
                    *flow = ControlFlow::Exit;
                }
            }
            _ => {}
        }
    });
}
