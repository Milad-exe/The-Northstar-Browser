//! The process around the browser (main.js): the engine switches it starts
//! with, the graphics-acceleration setting, refusing a debugging channel in a
//! shipped build, the Windows taskbar identity, a clean quit on a console
//! signal, dropping dormant containers once the session is back, and the
//! startup timings (launch → the chrome's first paint → the first tab).

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        OnceLock,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use serde_json::{json, Value};

use crate::{
    app::{post, App, Target},
    event::UserEvent,
};

pub type Switches = Vec<(String, Option<String>)>;

/// The taskbar / Start menu identity (`SetCurrentProcessExplicitAppUserModelID`).
/// The installer stamps the same id on its shortcut (ns-setup `APP_USER_MODEL_ID`;
/// keep the two equal) so Windows groups the window under it. A source build
/// gets its own, so it never groups under (and borrows the icon of) the
/// installed one. Not Electron's `com.northstar.browser`: both builds can be
/// installed side by side, on different profiles.
pub const APP_USER_MODEL_ID: &str = if cfg!(debug_assertions) { "com.northstar.native.dev" } else { "com.northstar.native" };

/// Switches that hand the browser to whoever connects.
const DEBUGGING: &[&str] = &["remote-debugging-port", "remote-debugging-pipe", "remote-debugging-address"];

/// A switch named on the command line as `--name` or `--name=value`.
fn has_switch(args: &[String], name: &str) -> bool {
    args.iter().any(|a| a.strip_prefix("--").map(|s| s == name || s.starts_with(&format!("{name}="))).unwrap_or(false))
}

/// A shipped build never runs with a debugging channel open: relaunching it
/// with `--remote-debugging-port` would hand every tab — Settings and its
/// password bridge included — to whoever connects (main.js). Source builds
/// (the smoke run, diagnosis) may.
pub fn refuses_debugging(args: &[String], shipped: bool) -> bool {
    shipped && DEBUGGING.iter().any(|s| has_switch(args, s))
}

/// Add a switch; the feature lists are merged, not replaced (the engine
/// keeps only the last value of a switch).
pub fn push_switch(list: &mut Switches, key: &str, value: Option<&str>) {
    const LISTS: &[&str] = &["disable-features", "enable-features", "disable-blink-features", "enable-blink-features"];
    if let (true, Some(v)) = (LISTS.contains(&key), value) {
        if let Some((_, Some(old))) = list.iter_mut().find(|(k, _)| k == key) {
            for f in v.split(',').map(str::trim).filter(|f| !f.is_empty()) {
                if !old.split(',').any(|o| o == f) {
                    old.push(',');
                    old.push_str(f);
                }
            }
            return;
        }
    }
    list.retain(|(k, _)| k != key);
    list.push((key.to_string(), value.map(String::from)));
}

/// The switches main.js sets (where they mean something on this engine),
/// and graphics acceleration off when the user turned it off (gpu-pref.js;
/// read at startup, so a change takes effect on the next launch).
pub fn startup_switches(list: &mut Switches, hardware_acceleration: bool) {
    // `navigator.webdriver` stays false: sites that refuse automated
    // browsers must not mistake this one for one.
    push_switch(list, "disable-blink-features", Some("AutomationControlled"));
    // HTTP/3; Chromium falls back to TCP where UDP is blocked.
    push_switch(list, "enable-quic", None);
    // FedCM has no account chooser here, so "Sign in with …" would hang
    // instead of falling back to its popup; Media Router probes the LAN for
    // cast devices this browser cannot use. Chromium's own occlusion
    // tracking marked the chrome hidden while the window was minimized and
    // never shown again: after a restore the address bar and tab rows stopped
    // redrawing (stale, though they still worked). Electron turns it off too.
    push_switch(list, "disable-features", Some("FedCm,MediaRouter,DialMediaRouteProvider,CastMediaRouteProvider,GlobalMediaControlsCastStartStop,CalculateNativeWinOcclusion"));
    if !hardware_acceleration {
        push_switch(list, "disable-gpu", None);
        push_switch(list, "disable-gpu-compositing", None);
        log::info!("gpu: graphics acceleration is off (Settings › Performance)");
    }
}

static LAUNCHED_WITH_GPU: AtomicBool = AtomicBool::new(true);

/// What this run started with (Settings says a change needs a relaunch).
/// Whether pages render off-screen when nothing says otherwise. The one
/// place the default lives. On since screen readers and drag and drop with
/// other apps work there (ROADMAP, Engine: CEF item 2): smooth page corners
/// and see-through surfaces. `offscreenPages: false` or NORTHSTAR_OSR=0
/// goes back to windowed pages.
pub const OFFSCREEN_PAGES_DEFAULT: bool = true;

/// Off-screen pages for this run, from the `offscreenPages` setting (true,
/// false, or null for the default). `NORTHSTAR_OSR` overrides it in the
/// engine (ns-engine osr::choose). Read once at launch.
pub fn offscreen_pages(setting: &Value) -> bool {
    setting.as_bool().unwrap_or(OFFSCREEN_PAGES_DEFAULT)
}

pub fn set_launched_with_gpu(on: bool) {
    LAUNCHED_WITH_GPU.store(on, Ordering::SeqCst);
}

pub fn launched_with_gpu() -> bool {
    LAUNCHED_WITH_GPU.load(Ordering::SeqCst)
}

/// `NORTHSTAR_ENGINE_SWITCHES` (`disable-gpu,enable-logging=stderr`): extra
/// switches for diagnosis, honoured in source builds only. A shipped build
/// ignores the variable — anything able to set it could otherwise open the
/// same debugging channel the command line is refused.
pub fn env_switches(list: &mut Switches, value: &str, shipped: bool) {
    if shipped {
        log::warn!("NORTHSTAR_ENGINE_SWITCHES is ignored in a shipped build");
        return;
    }
    for s in value.split(',').map(str::trim).filter(|s| !s.is_empty()) {
        let (k, v) = s.split_once('=').map(|(k, v)| (k, Some(v))).unwrap_or((s, None));
        push_switch(list, k, v);
    }
}

/// Before any window: tie the process to the installed shortcut.
pub fn set_app_user_model_id() {
    if let Err(e) = crate::platform::shell::set_app_id(APP_USER_MODEL_ID) {
        log::warn!("process: could not set the app id: {e}");
    }
}

/// The id the process runs under (None when unset or not on Windows).
#[cfg(feature = "dev")]
pub fn app_user_model_id() -> Option<String> {
    crate::platform::shell::app_id()
}

// ── Quit on a signal ─────────────────────────────────────────────────────────

/// Posted to the loop when the console asks the process to end (Ctrl+C,
/// Ctrl+Break, the console window closing): quit as the last window closing
/// would, so the session is saved.
pub struct QuitSignal;

static SIGNALLED: AtomicBool = AtomicBool::new(false);
static SAVED: AtomicBool = AtomicBool::new(false);

/// The loop has saved everything (main.rs, on the way out).
pub fn mark_saved() {
    SAVED.store(true, Ordering::SeqCst);
}

/// Whether a console event is one this handles: Ctrl+C, Ctrl+Break, close,
/// log-off and shutdown (codes 0, 1, 2, 5, 6) — and whether the process ends
/// as soon as the handler returns (then it waits for the save).
pub fn console_event(kind: u32) -> Option<bool> {
    match kind {
        0 | 1 => Some(false),
        2 | 5 | 6 => Some(true),
        _ => None,
    }
}

#[cfg(windows)]
fn on_console(kind: u32) -> bool {
    let Some(ends) = console_event(kind) else { return false };
    // A second signal mid-quit must not start the teardown again.
    if !SIGNALLED.swap(true, Ordering::SeqCst) {
        log::info!("process: console event {kind}: quitting");
        ns_engine::wake(Box::new(QuitSignal));
    }
    if ends {
        // Windows ends the process when this returns (or after ~5 s).
        let until = Instant::now() + Duration::from_millis(4500);
        while !SAVED.load(Ordering::SeqCst) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    true
}

/// Route console signals through a normal quit (main.js's SIGINT/SIGTERM/SIGHUP).
pub fn install_quit_signals() {
    #[cfg(windows)]
    {
        // The handler only posts to the loop (and waits for the save).
        if let Err(e) = crate::platform::system::on_console_event(on_console) {
            log::warn!("process: no console signal handler: {e}");
        }
    }
    #[cfg(unix)]
    unix_signals();
}

/// SIGINT, SIGTERM and SIGHUP quit through the loop, so the session is
/// saved; a second one while quitting is ignored. A thread waits on them
/// (signal-hook), so nothing runs inside a signal handler. Untested: no
/// macOS or Linux build has been made yet (E4).
#[cfg(unix)]
fn unix_signals() {
    use signal_hook::{
        consts::{SIGHUP, SIGINT, SIGTERM},
        iterator::Signals,
    };
    let mut signals = match Signals::new([SIGINT, SIGTERM, SIGHUP]) {
        Ok(s) => s,
        Err(e) => {
            log::warn!("process: no signal handler: {e}");
            return;
        }
    };
    let spawned = std::thread::Builder::new().name("signals".into()).spawn(move || {
        for sig in signals.forever() {
            if !SIGNALLED.swap(true, Ordering::SeqCst) {
                log::info!("process: signal {sig}: quitting");
                ns_engine::wake(Box::new(QuitSignal));
            }
        }
    });
    if let Err(e) = spawned {
        log::warn!("process: no signal thread: {e}");
    }
}

// ── Dormant containers ───────────────────────────────────────────────────────

/// How long after start the containers are collected (once tabs are back).
const GC_AFTER: Duration = Duration::from_secs(6);

#[derive(Default)]
pub struct State {
    started: Option<Instant>,
    gc_done: bool,
    /// Startup timings: (what, ms after launch), first of each only.
    pub marks: Vec<(&'static str, f64)>,
}

/// When the process started (set first thing in `main`).
static LAUNCH: OnceLock<(Instant, SystemTime)> = OnceLock::new();

pub fn note_launch() {
    let _ = LAUNCH.set((Instant::now(), SystemTime::now()));
    // What came before `main` (loading the engine's libraries), which the
    // marks after it leave out.
    if let Some(ms) = crate::platform::system::process_age_ms() {
        PRE_MAIN_MS.set(ms).ok();
    }
}

static PRE_MAIN_MS: OnceLock<f64> = OnceLock::new();

/// Milliseconds from the process's creation to `main` (Windows only).
pub fn pre_main_ms() -> Option<f64> {
    PRE_MAIN_MS.get().copied()
}

/// Milliseconds since launch.
pub fn since_launch() -> f64 {
    LAUNCH.get().map(|(i, _)| i.elapsed().as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Record a startup mark once, and log it.
pub fn mark(app: &mut App, what: &'static str, ms: f64) {
    let marks = &mut app.ext.process.marks;
    if marks.iter().any(|(w, _)| *w == what) {
        return;
    }
    log::info!("startup: {what} {ms:.0} ms after launch");
    marks.push((what, ms));
}

/// The first window's chrome has loaded: note it, and ask the chrome when
/// it first painted (its first-contentful-paint, in wall-clock time).
pub fn on_chrome_loaded(app: &mut App, w: u32) {
    mark(app, "chrome loaded", since_launch());
    let Some(win) = app.windows.get(&w) else { return };
    let Some(&(_, wall)) = LAUNCH.get() else { return };
    let launched = wall.duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0);
    let proxy = app.proxy.clone();
    win.chrome.eval_value(FCP, move |v| {
        match v.and_then(|v| v.as_f64()) {
            Some(at) => post(&proxy, UserEvent::Feature("process", "painted".into(), json!(at - launched))),
            None => log::warn!("startup: the chrome reported no first paint"),
        }
    });
}

/// The chrome's first contentful paint, as epoch milliseconds (waits for it).
const FCP: &str = "new Promise((done) => { const t0 = Date.now(); const look = () => { const e = performance.getEntriesByName('first-contentful-paint')[0]; if (e) done(performance.timeOrigin + e.startTime); else if (Date.now() - t0 > 10000) done(null); else setTimeout(look, 50); }; look(); })";

/// A tab finished its first load.
pub fn on_tab_loaded(app: &mut App) {
    mark(app, "first tab loaded", since_launch());
}

/// Drop auto-minted containers no tab uses whose jar holds no cookies — a
/// login keeps one (containers.gc). The cookie counts come back later.
pub fn gc_containers(app: &mut App) {
    let active: Vec<String> = app.windows.values().flat_map(|w| w.tabs.values().filter_map(|t| t.container.clone())).collect();
    for id in app.state.store.containers.gc_candidates(&active) {
        let proxy = app.proxy.clone();
        let profile = crate::features::session::container_profile(&id);
        ns_engine::count_cookies(&profile, move |n| {
            post(&proxy, UserEvent::Feature("process", "gc-count".into(), json!({"id": id, "cookies": n})));
        });
    }
}

fn on_gc_count(app: &mut App, d: &Value) {
    let id = d["id"].as_str().unwrap_or("");
    // Unknown (unreadable jar) means keep it.
    if d["cookies"].as_u64() != Some(0) {
        return;
    }
    let in_use = app.windows.values().any(|w| w.tabs.values().any(|t| t.container.as_deref() == Some(id)));
    if in_use {
        return;
    }
    if let Some(partition) = app.state.store.containers.remove(id) {
        log::info!("process: dropped dormant container {id} ({partition})");
        // Its jar goes too (Electron cleared the partition's storage). The
        // engine may still hold its files for a moment after the count; what
        // stays locked goes at the next start (`sweep_container_jars`).
        let dir = ns_engine::forget_profile(&crate::features::session::container_profile(id));
        std::thread::spawn(move || {
            for _ in 0..5 {
                std::thread::sleep(JAR_RETRY);
                if !dir.exists() || std::fs::remove_dir_all(&dir).is_ok() {
                    return;
                }
            }
            log::info!("process: {} is in use; it goes at the next start", dir.display());
        });
    }
}

/// Between tries at deleting a dropped container's folder.
const JAR_RETRY: Duration = Duration::from_secs(2);

/// Before the engine starts: delete container jars (`engine/ns-c-*`) whose
/// container is gone — dropped while its files were still held, or removed
/// from Settings.
pub fn sweep_container_jars(engine: &std::path::Path, live: &[String]) {
    let Ok(dir) = std::fs::read_dir(engine) else { return };
    for e in dir.flatten() {
        let name = e.file_name().to_string_lossy().to_string();
        if !name.starts_with("ns-c-") || live.contains(&name) || !e.path().is_dir() {
            continue;
        }
        match std::fs::remove_dir_all(e.path()) {
            Ok(()) => log::info!("process: removed the jar of a dropped container ({name})"),
            Err(err) => log::warn!("process: could not remove {name}: {err}"),
        }
    }
}

pub fn on_event(app: &mut App, _target: &Target, ev: &UserEvent) {
    if let UserEvent::LoadFinished(crate::ipc::ViewKey::Tab(..), _) = ev {
        on_tab_loaded(app);
    }
    if let UserEvent::Feature("process", kind, d) = ev {
        match kind.as_str() {
            "gc-count" => on_gc_count(app, d),
            "painted" => mark(app, "chrome first paint", d.as_f64().unwrap_or(0.0)),
            other => log::debug!("process: unknown event {other}"),
        }
    }
}

pub fn on_tick(app: &mut App, _target: &Target) {
    let s = &mut app.ext.process;
    let started = *s.started.get_or_insert_with(Instant::now);
    if !s.gc_done && started.elapsed() >= GC_AFTER {
        s.gc_done = true;
        gc_containers(app);
    }
}

/// This area's hooks (features/mod.rs `AREAS`).
pub struct Area;

impl super::Feature for Area {
    fn on_event(&self, app: &mut App, target: &Target, ev: &UserEvent) {
        on_event(app, target, ev)
    }

    fn on_tick(&self, app: &mut App, target: &Target) {
        on_tick(app, target)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(a: &[&str]) -> Vec<String> {
        a.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn offscreen_pages_follow_the_setting_or_the_default() {
        assert!(offscreen_pages(&json!(true)));
        assert!(!offscreen_pages(&json!(false)));
        assert_eq!(offscreen_pages(&Value::Null), OFFSCREEN_PAGES_DEFAULT);
    }

    #[test]
    fn debugging_is_refused_only_when_shipped() {
        let a = args(&["--remote-debugging-port=9222"]);
        assert!(refuses_debugging(&a, true));
        assert!(!refuses_debugging(&a, false));
        assert!(refuses_debugging(&args(&["https://x/", "--remote-debugging-pipe"]), true));
        assert!(!refuses_debugging(&args(&["--remote-debugging-portal"]), true));
        assert!(!refuses_debugging(&args(&["--smoke"]), true));
    }

    #[test]
    fn sweep_removes_only_dropped_container_jars() {
        let root = std::env::temp_dir().join(format!("ns-sweep-{}", std::process::id()));
        for d in ["ns-c-1", "ns-c-2", "ns-s-3", "Default"] {
            std::fs::create_dir_all(root.join(d)).unwrap();
        }
        sweep_container_jars(&root, &["ns-c-1".to_string()]);
        let left: Vec<bool> = ["ns-c-1", "ns-c-2", "ns-s-3", "Default"].iter().map(|d| root.join(d).exists()).collect();
        let _ = std::fs::remove_dir_all(&root);
        assert_eq!(left, [true, false, true, true]);
    }

    #[test]
    fn feature_lists_merge() {
        let mut l = Switches::new();
        startup_switches(&mut l, true);
        env_switches(&mut l, "disable-features=Foo,FedCm, enable-logging=stderr", false);
        let df = l.iter().find(|(k, _)| k == "disable-features").and_then(|(_, v)| v.clone()).unwrap();
        assert!(df.starts_with("FedCm,MediaRouter") && df.ends_with(",Foo") && df.matches("FedCm").count() == 1, "{df}");
        assert!(l.iter().any(|(k, v)| k == "enable-logging" && v.as_deref() == Some("stderr")));
        assert!(df.contains("CalculateNativeWinOcclusion"), "{df}");
        assert!(!l.iter().any(|(k, _)| k == "disable-gpu"));
        // A shipped build ignores the variable.
        let before = l.clone();
        env_switches(&mut l, "remote-debugging-port=9222", true);
        assert_eq!(l, before);
    }

    #[test]
    fn acceleration_off_disables_the_gpu() {
        let mut l = Switches::new();
        startup_switches(&mut l, false);
        assert!(l.iter().any(|(k, _)| k == "disable-gpu") && l.iter().any(|(k, _)| k == "disable-gpu-compositing"));
    }

    #[test]
    fn console_events() {
        assert_eq!(console_event(0), Some(false));
        assert_eq!(console_event(2), Some(true));
        assert_eq!(console_event(3), None);
    }
}
