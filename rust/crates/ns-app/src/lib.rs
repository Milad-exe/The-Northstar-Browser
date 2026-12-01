//! Northstar — native shell.
//!
//! The engine (ns-engine, Chromium through CEF) owns the UI thread and its
//! message loop; the shell is its [`ns_engine::Host`]. Engine events and IPC
//! requests arrive one at a time on that thread (view.rs turns them into
//! [`UserEvent`]s); nothing touches app state off it.
//!
//! On Windows the shell is `northstar.dll`, started by CEF's bootstrap
//! executable (copied to `northstar.exe` by build.rs): the bootstrap sets up
//! Chromium's sandbox and calls [`RunWinMain`] / [`RunConsoleMain`] with the
//! sandbox information every process (browser and helpers) hands the engine.

mod app;
mod assets;
mod bridge;
mod codec;
mod event;
mod features;
mod handlers;
mod ipc;
mod logging;
mod net;
mod netfilter;
mod ops;
mod overlays;
mod platform;
mod shortcuts;
#[cfg(feature = "dev")]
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

pub struct Args {
    smoke: bool,
    data_dir: PathBuf,
    pub urls: Vec<String>,
}

/// The command line (without the program): this launch's, or a second
/// launch's handed over by the engine.
pub fn parse_args(args: impl Iterator<Item = String>) -> Args {
    let mut smoke = false;
    let mut data_dir = None;
    let mut urls = Vec::new();
    let mut it = args;
    while let Some(a) = it.next() {
        match a.as_str() {
            // Only development builds have the smoke run.
            "--smoke" if cfg!(feature = "dev") => smoke = true,
            "--data-dir" => data_dir = it.next().map(PathBuf::from),
            s if s.starts_with("--data-dir=") => data_dir = Some(PathBuf::from(&s[11..])),
            s if !s.starts_with("--") => urls.push(s.to_string()),
            _ => {}
        }
    }
    // The native build keeps its own profile; it never writes into the
    // Electron build's folder.
    let data_dir = data_dir.unwrap_or_else(default_data_dir);
    Args { smoke, data_dir, urls }
}

/// The profile folder: %APPDATA%\Northstar on Windows,
/// ~/Library/Application Support/Northstar on macOS,
/// $XDG_CONFIG_HOME/northstar (~/.config) on Linux.
fn default_data_dir() -> PathBuf {
    let var = |k: &str| std::env::var_os(k).filter(|v| !v.is_empty()).map(PathBuf::from);
    if cfg!(windows) {
        var("APPDATA").unwrap_or_else(std::env::temp_dir).join("Northstar")
    } else if cfg!(target_os = "macos") {
        var("HOME").map(|h| h.join("Library").join("Application Support")).unwrap_or_else(std::env::temp_dir).join("Northstar")
    } else {
        var("XDG_CONFIG_HOME").or_else(|| var("HOME").map(|h| h.join(".config"))).unwrap_or_else(std::env::temp_dir).join("northstar")
    }
}

/// One browser process per data directory (Electron's single-instance
/// lock): the first launch holds this file locked for its life.
enum Instance {
    First(Option<std::fs::File>),
    /// Another process runs on this profile.
    Second,
}

fn instance(data_dir: &std::path::Path) -> Instance {
    let _ = std::fs::create_dir_all(data_dir);
    let f = match std::fs::OpenOptions::new().create(true).truncate(false).write(true).open(data_dir.join("instance.lock")) {
        Ok(f) => f,
        Err(e) => {
            eprintln!("northstar: cannot open the profile lock: {e}");
            return Instance::First(None);
        }
    };
    match f.try_lock() {
        Ok(()) => Instance::First(Some(f)),
        Err(std::fs::TryLockError::WouldBlock) => Instance::Second,
        Err(std::fs::TryLockError::Error(e)) => {
            eprintln!("northstar: cannot lock the profile: {e}");
            Instance::First(None)
        }
    }
}

/// A second launch's host: CEF hands the launch to the running instance
/// and returns before any window. Should the engine start anyway (the other
/// instance has just quit), it stops: this process opened no profile.
struct Relay;

impl ns_engine::Host for Relay {
    fn handle(&mut self, ev: ns_engine::Event) {
        if let ns_engine::Event::Ready = ev {
            eprintln!("northstar: the running instance went away; launch again");
            ns_engine::quit();
        }
    }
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
    #[cfg(feature = "dev")]
    smoke: smoke::Smoke,
    urls: Vec<String>,
    /// The teardown has run (it runs once).
    quitting: bool,
}

impl Shellhost {
    fn quit_if_empty(&mut self) {
        // macOS apps keep running with no window (the Dock icon brings one
        // back, Cmd+Q quits); the smoke run still ends.
        if cfg!(target_os = "macos") && !self.app.smoke() {
            return;
        }
        if self.app.windows.is_empty() && !self.quitting {
            self.quitting = true;
            features::on_quit(&mut self.app);
            self.app.state.flush();
            features::process::mark_saved();
            ns_engine::quit();
        }
    }

    /// A console signal: save the session as quitting does, then close
    /// every window (features/process).
    fn quit_all(&mut self) {
        if self.quitting {
            return;
        }
        self.quitting = true;
        features::on_quit(&mut self.app);
        // Closing the windows below must not save over the snapshot.
        self.app.state.store.session.freeze();
        self.app.state.flush();
        features::process::mark_saved();
        self.app.windows.clear();
        ns_engine::quit();
    }

    /// The macOS application's requests (ns-engine mac_app.rs; untested).
    #[cfg(target_os = "macos")]
    fn mac_event(&mut self, e: ns_engine::AppEvent) {
        use ns_engine::AppEvent;
        let target = Target;
        match e {
            AppEvent::Quit => self.quit_all(),
            AppEvent::Reopen => {
                if self.app.windows.is_empty() {
                    self.app.open_window(&target, false);
                }
            }
            AppEvent::Open(urls) => {
                if self.app.windows.is_empty() {
                    self.app.open_window(&target, false);
                }
                features::links::open_from_outside(&mut self.app, &target, &urls);
            }
            AppEvent::Swipe(back) => {
                if let Some(w) = features::links::last_focused(&self.app) {
                    handlers::run_action(&mut self.app, &target, w, if back { "back" } else { "forward" });
                }
            }
        }
        features::after_event(&mut self.app);
    }

    fn window_of(&self, id: ns_engine::WinId) -> Option<u32> {
        self.app.windows.iter().find(|(_, x)| x.window.id() == id).map(|(k, _)| *k)
    }

    fn user(&mut self, ev: UserEvent) {
        let target = Target;
        let app = &mut self.app;
        match ev {
            UserEvent::Ipc(call, responder) => {
                #[cfg(feature = "dev")]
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
            #[cfg(feature = "dev")]
            UserEvent::Smoke(n) => {
                if let Some(code) = smoke::step(app, &target, &mut self.smoke, n) {
                    EXIT.with(|e| e.set(Some(code)));
                    features::extensions::on_quit(app);
                    app.windows.clear();
                    ns_engine::quit();
                }
            }
            ev => {
                features::on_event(app, &target, &ev);
                app.on_page_event(&target, ev);
                features::after_event(app);
                // A shortcut closed the last window (Ctrl+Shift+W).
                self.quit_if_empty();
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
            if b.is::<features::process::QuitSignal>() {
                self.quit_all();
                return;
            }
            #[cfg(target_os = "macos")]
            if let Some(e) = b.downcast_ref::<ns_engine::AppEvent>() {
                self.mac_event(e.clone());
                return;
            }
        }
        match view::translate(ev) {
            Shell::Ready => {
                features::process::mark(&mut self.app, "engine ready", features::process::since_launch());
                // After the engine is up: a handler added later runs first, and
                // the engine adds its own while it starts.
                features::process::install_quit_signals();
                if let Some(w) = self.app.open_window(&Target, false) {
                    for u in std::mem::take(&mut self.urls) {
                        self.app.pending_url(w, &u);
                    }
                }
                #[cfg(feature = "dev")]
                if self.app.smoke() {
                    smoke::schedule(&self.app, smoke::first_step(), 4000);
                    // A fault during the run is printed too (platform/crashwatch.rs).
                    platform::crashwatch::arm();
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
                features::winstate::on_resized(&mut self.app, w);
            }
            Shell::Focus(id, false) => {
                if let Some(w) = self.window_of(id) {
                    #[cfg(feature = "dev")]
                    {
                        self.smoke.blurs += 1;
                    }
                    self.app.dismiss_popups(w, None);
                }
                features::tools::menubar::forget_alt();
            }
            // The drag regions never see a press: the OS takes it as one on
            // the window frame (window-manager.js). A right-click opens the
            // chrome's own menu there; any press closes open popups.
            Shell::CaptionMenu(id, x, y) => {
                let Some(w) = self.window_of(id) else { return };
                self.app.dismiss_popups(w, None);
                if let Some(win) = self.app.windows.get(&w) {
                    win.emit("chrome-context-menu", &[serde_json::json!({ "x": x, "y": y })]);
                }
            }
            Shell::CaptionPress(id) => {
                if let Some(w) = self.window_of(id) {
                    self.app.dismiss_popups(w, None);
                }
            }
            Shell::Focus(id, true) => {
                if let Some(w) = self.window_of(id) {
                    self.app.ext.links.last_focused = Some(w);
                }
            }
            Shell::CloseRequested(id) => {
                // The OS closed it (Alt+F4, the taskbar); one the shell closed is gone already.
                if let Some(w) = self.window_of(id) {
                    self.app.close_window(w);
                }
                self.quit_if_empty();
            }
            Shell::Nothing => {}
        }
    }
}

/// The entry point CEF's windowed bootstrap (`bootstrap.exe`) calls.
#[cfg(windows)]
#[no_mangle]
pub extern "C" fn RunWinMain(_instance: *mut std::ffi::c_void, _cmd_line: *const u16, _show: i32, sandbox_info: *mut std::ffi::c_void, _version: *mut std::ffi::c_void) -> i32 {
    main(sandbox_info)
}

/// The entry point CEF's console bootstrap (`bootstrapc.exe`, debug builds) calls.
#[cfg(windows)]
#[no_mangle]
pub extern "C" fn RunConsoleMain(_argc: i32, _argv: *mut *mut std::ffi::c_char, sandbox_info: *mut std::ffi::c_void, _version: *mut std::ffi::c_void) -> i32 {
    main(sandbox_info)
}

/// The entry point off Windows (src/bin/northstar-main.rs): no bootstrap,
/// no sandbox handed in (untested there).
#[cfg(not(windows))]
pub fn run() -> i32 {
    main(std::ptr::null_mut())
}

fn main(sandbox_info: *mut std::ffi::c_void) -> i32 {
    features::process::note_launch();
    // The engine's helper processes (renderer, GPU, …) run this same binary.
    let helper = std::env::args().any(|a| a.starts_with("--type="));
    if helper {
        // Sandboxed: nothing here may touch the profile or the disk.
        let assets: ns_engine::Assets = Arc::new(assets::serve);
        let mut config = ns_engine::Config::new(std::env::temp_dir(), assets, String::new());
        config.sandbox_info = sandbox_info;
        return ns_engine::run(config, || unreachable!("a helper process hosts no shell"));
    }
    let args = parse_args(std::env::args().skip(1));
    let data_dir = if args.smoke { std::env::temp_dir().join(format!("northstar-smoke-{}", std::process::id())) } else { args.data_dir.clone() };
    let lock = match instance(&data_dir) {
        Instance::Second => {
            // Nothing of the profile is touched (the running instance owns
            // it, its log included): the engine forwards this launch.
            let assets: ns_engine::Assets = Arc::new(assets::serve);
            let mut config = ns_engine::Config::new(data_dir, assets, String::new());
            config.sandbox_info = sandbox_info;
            return ns_engine::run(config, || Box::new(Relay));
        }
        Instance::First(f) => f,
    };
    logging::init(&data_dir);
    // A panic inside an engine callback aborts the process; say why first.
    let default = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        log::error!("panic: {info}");
        default(info);
    }));
    log::info!("profile: {}", data_dir.display());
    let assets: ns_engine::Assets = Arc::new(assets::serve);
    let mut config = ns_engine::Config::new(data_dir.clone(), assets, String::new());
    config.sandbox_info = sandbox_info;
    config.request_headers = netfilter::READ_HEADERS.iter().map(|h| h.to_string()).collect();
    #[cfg(feature = "dev")]
    if args.smoke {
        smoke::seed_profile(&data_dir);
        // The smoke run never touches the user's keychain: the store's key
        // stays a file, and Chromium's own (cookies, passwords) a stand-in.
        if !cfg!(windows) {
            std::env::set_var("NORTHSTAR_SECURE_STORE", "off");
        }
    }
    let shipped = !cfg!(debug_assertions);
    let argv: Vec<String> = std::env::args().collect();
    if features::process::refuses_debugging(&argv, shipped) {
        log::warn!("refusing to start with a remote-debugging switch in a shipped build");
        return 1;
    }
    // Before any window exists.
    features::process::set_app_user_model_id();
    features::extensions::install_helper(&data_dir);
    config.switches = features::extensions::startup_switches(&data_dir);
    let mut state = Some(State::open(data_dir.clone()));
    if let Some(ms) = features::process::pre_main_ms() {
        log::info!("startup: {ms:.0} ms from process start to main (loading the engine's libraries)");
    }
    log::info!("startup: profile open {:.0} ms after launch", features::process::since_launch());
    if let Some(s) = &mut state {
        let gpu = s.get("hardwareAcceleration").as_bool() != Some(false);
        features::process::set_launched_with_gpu(gpu);
        features::process::startup_switches(&mut config.switches, gpu);
        config.osr = features::process::offscreen_pages(&s.get("offscreenPages"));
    }
    if args.smoke {
        // A covered smoke window must keep painting: Chromium stops drawing
        // windows it finds occluded, which left screenshots stale or blank
        // and held up the frame each shot waits for.
        features::process::push_switch(&mut config.switches, "disable-features", Some("CalculateNativeWinOcclusion"));
        features::process::push_switch(&mut config.switches, "disable-backgrounding-occluded-windows", None);
        if cfg!(target_os = "macos") {
            features::process::push_switch(&mut config.switches, "use-mock-keychain", None);
        }
    }
    // Extra engine switches for diagnosis, e.g. `disable-gpu,enable-logging`.
    if let Ok(extra) = std::env::var("NORTHSTAR_ENGINE_SWITCHES") {
        features::process::env_switches(&mut config.switches, &extra, shipped);
    }
    if let Some(s) = &mut state {
        features::tools::spell::sync_dictionary_files(&data_dir.join("engine"), &s.get("spellcheck"));
        let live: Vec<String> = s.store.containers.list().iter().map(|c| features::session::container_profile(&c.id)).collect();
        features::process::sweep_container_jars(&data_dir.join("engine"), &live);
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
        Box::new(Shellhost {
            app: App::new(state, smoke_run),
            #[cfg(feature = "dev")]
            smoke: smoke::Smoke::new(),
            urls,
            quitting: false,
        })
    });
    let code = EXIT.with(|e| e.get()).unwrap_or(code);
    drop(lock);
    if smoke_run {
        let _ = std::fs::remove_dir_all(&data_dir);
    }

    std::process::exit(code);
}
