//! Northstar — native shell.
//!
//! The engine (ns-engine, Chromium through CEF) owns the UI thread and its
//! message loop; the shell is its [`ns_engine::Host`]. Engine events and IPC
//! requests arrive one at a time on that thread (view.rs turns them into
//! [`UserEvent`]s); nothing touches app state off it.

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
mod os;
mod overlays;
mod shortcuts;
mod smoke;
mod state;
mod surface;
mod view;
mod window;

use std::{cell::Cell, path::PathBuf, sync::Arc};

use crate::{
    app::{App, Target},
    event::UserEvent,
    ipc::finish,
    state::State,
    view::Shell,
};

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

/// A one-second heartbeat (features' `on_tick`).
struct Tick;

fn schedule_tick() {
    ns_engine::post_delayed(1000, || {
        ns_engine::wake(Box::new(Tick));
        schedule_tick();
    });
}

thread_local! {
    /// The code the smoke run asked to exit with, once the loop has ended.
    static EXIT: Cell<Option<i32>> = const { Cell::new(None) };
}

struct Shellhost {
    app: App,
    smoke: smoke::Smoke,
    urls: Vec<String>,
}

impl Shellhost {
    fn quit_if_empty(&mut self) {
        if self.app.windows.is_empty() {
            features::on_quit(&mut self.app);
            self.app.state.flush();
            ns_engine::quit();
        }
    }

    fn window_of(&self, id: ns_engine::WinId) -> Option<u32> {
        self.app.windows.iter().find(|(_, x)| x.window.id() == id).map(|(k, _)| *k)
    }

    fn user(&mut self, ev: UserEvent) {
        let target = Target;
        let app = &mut self.app;
        match ev {
            UserEvent::Ipc(call, responder) => {
                if call.channel == "__ns:smoke" {
                    self.smoke.probes.push((call.str(0).to_string(), call.arg(1).clone()));
                    return;
                }
                let reply = handlers::route(app, &target, &call);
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
                features::after_event(app);
                // A window closed over IPC (the chrome's close button).
                self.quit_if_empty();
            }
            UserEvent::Smoke(n) => {
                if let Some(code) = smoke::step(app, &target, &mut self.smoke, n) {
                    EXIT.with(|e| e.set(Some(code)));
                    app.windows.clear();
                    ns_engine::quit();
                }
            }
            ev => {
                features::on_event(app, &target, &ev);
                app.on_page_event(&target, ev);
                features::after_event(app);
            }
        }
    }
}

impl ns_engine::Host for Shellhost {
    fn handle(&mut self, ev: ns_engine::Event) {
        if let ns_engine::Event::User(b) = &ev {
            if b.is::<Tick>() {
                self.app.state.tick();
                features::on_tick(&mut self.app, &Target);
                return;
            }
            if let Some(s) = b.downcast_ref::<features::looks::corners::Sample>() {
                features::looks::corners::sample(&self.app, s);
                return;
            }
        }
        match view::translate(ev) {
            Shell::Ready => {
                if let Some(w) = self.app.open_window(&Target, false) {
                    for u in std::mem::take(&mut self.urls) {
                        self.app.pending_url(w, &u);
                    }
                }
                if self.app.smoke {
                    smoke::schedule(&self.app, 0, 4000);
                }
                schedule_tick();
            }
            Shell::Event(ev) => self.user(ev),
            Shell::Events(evs) => {
                for ev in evs {
                    self.user(ev);
                }
            }
            Shell::Resized(id) => {
                let Some(w) = self.window_of(id) else { return };
                if let Some(win) = self.app.windows.get(&w) {
                    win.relayout();
                    let m = win.window.is_maximized();
                    win.emit("window-maximize-changed", &[serde_json::json!(m)]);
                    let _ = win.chrome.evaluate_script(&format!("document.documentElement.dataset.maximized = '{m}';"));
                }
            }
            Shell::Focus(id, false) => {
                if let Some(w) = self.window_of(id) {
                    self.app.dismiss_popups(w, None);
                }
            }
            Shell::CloseRequested(id) => {
                // The OS closed it (Alt+F4, the taskbar); one the shell closed is gone already.
                if let Some(w) = self.window_of(id) {
                    self.app.close_window(w);
                }
                self.quit_if_empty();
            }
            Shell::Focus(..) | Shell::Nothing => {}
        }
    }
}

fn main() {
    // The engine's helper processes (renderer, GPU, …) run this same binary.
    let helper = std::env::args().any(|a| a.starts_with("--type="));
    let args = args();
    let data_dir = if args.smoke { std::env::temp_dir().join(format!("northstar-smoke-{}", std::process::id())) } else { args.data_dir.clone() };
    if !helper {
        logging::init(&data_dir);
        // A panic inside an engine callback aborts the process; say why first.
        let default = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            log::error!("panic: {info}");
            default(info);
        }));
        log::info!("profile: {}", data_dir.display());
    }
    let assets: ns_engine::Assets = Arc::new(assets::serve);
    let mut config = ns_engine::Config::new(data_dir.clone(), assets, String::new());
    config.request_headers = netfilter::READ_HEADERS.iter().map(|h| h.to_string()).collect();
    if args.smoke && !helper {
        smoke::seed_profile(&data_dir);
    }
    config.switches = features::extensions::startup_switches(&data_dir);
    // Extra engine switches for diagnosis, e.g. `disable-gpu,enable-logging`.
    if let Ok(extra) = std::env::var("NORTHSTAR_ENGINE_SWITCHES") {
        for s in extra.split(',').map(str::trim).filter(|s| !s.is_empty()) {
            let (k, v) = s.split_once('=').map(|(k, v)| (k.to_string(), Some(v.to_string()))).unwrap_or((s.to_string(), None));
            config.switches.push((k, v));
        }
    }
    let mut state = if helper { None } else { Some(State::open(data_dir.clone())) };
    if let Some(s) = &mut state {
        features::tools::spell::sync_dictionary_files(&data_dir.join("engine"), &s.get("spellcheck"));
        config.request_filter = Some(netfilter::filter(s.shield.clone()));
        let ua = s.shield.user_agent();
        if !ua.is_empty() {
            config.user_agent = Some(ua);
        }
    }
    let smoke_run = args.smoke;
    let urls = args.urls;
    let code = ns_engine::run(config, move || {
        let state = state.expect("browser process state");
        Box::new(Shellhost { app: App::new(state, smoke_run), smoke: smoke::Smoke::new(), urls })
    });
    if helper {
        std::process::exit(code);
    }
    let code = EXIT.with(|e| e.get()).unwrap_or(code);
    if smoke_run {
        let _ = std::fs::remove_dir_all(&data_dir);
    }
    std::process::exit(code);
}
