//! Process setup: the CEF app, the browser-process start, the renderer's
//! bridge injection, and posting work to the UI thread.

use std::{
    collections::HashMap,
    sync::{Mutex, OnceLock},
};

use cef::*;

use crate::{Config, Event, Host};

/// What the browser process keeps of the shell's config.
pub(crate) struct Shared {
    pub data_dir: std::path::PathBuf,
    pub assets: crate::Assets,
    pub bridge: String,
    pub request_filter: Option<crate::RequestFilter>,
    pub request_headers: Vec<String>,
}

static SHARED: OnceLock<Shared> = OnceLock::new();

pub(crate) fn shared() -> &'static Shared {
    SHARED.get().expect("engine not started")
}

static SWITCHES: OnceLock<Vec<(String, Option<String>)>> = OnceLock::new();

// ── Posting to the UI thread ─────────────────────────────────────────────────

type Job = Box<dyn FnOnce() + Send>;

wrap_task! {
    struct Run {
        job: std::sync::Arc<Mutex<Option<Job>>>,
    }

    impl Task {
        fn execute(&self) {
            if let Some(f) = self.job.lock().unwrap_or_else(|e| e.into_inner()).take() {
                f();
            }
        }
    }
}

pub(crate) fn post_fn(f: Job) {
    let mut t = Run::new(std::sync::Arc::new(Mutex::new(Some(f))));
    post_task(ThreadId::UI, Some(&mut t));
}

pub(crate) fn post_fn_delayed(f: Job, ms: i64) {
    let mut t = Run::new(std::sync::Arc::new(Mutex::new(Some(f))));
    post_delayed_task(ThreadId::UI, Some(&mut t), ms);
}

pub(crate) fn post_drain() {
    post_fn(Box::new(crate::drain));
}

// ── Renderer: bridge + preload before page scripts ───────────────────────────

/// Per browser (renderer side): the script to run in each new main frame,
/// and the key that proves an internal page to the host (scheme.rs).
fn scripts() -> &'static Mutex<HashMap<i32, (String, String)>> {
    static S: OnceLock<Mutex<HashMap<i32, (String, String)>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// Where the bridge (assets/bridge.js) takes its trust key from.
const TRUST_SLOT: &str = "__NS_TRUST__";

wrap_render_process_handler! {
    struct Renderer {}

    impl RenderProcessHandler {
        fn on_browser_created(&self, browser: Option<&mut Browser>, extra_info: Option<&mut DictionaryValue>) {
            let (Some(b), Some(info)) = (browser, extra_info) else { return };
            let get = |k: &str| CefString::from(&info.string(Some(&CefString::from(k)))).to_string();
            let code = get("ns_script");
            if !code.is_empty() {
                scripts().lock().unwrap_or_else(|e| e.into_inner()).insert(b.identifier(), (code, get("ns_trust")));
            }
        }

        fn on_browser_destroyed(&self, browser: Option<&mut Browser>) {
            if let Some(b) = browser {
                scripts().lock().unwrap_or_else(|e| e.into_inner()).remove(&b.identifier());
            }
        }

        fn on_context_created(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            let (Some(b), Some(frame), Some(ctx)) = (browser, frame, context) else { return };
            if frame.is_main() == 0 {
                return;
            }
            // The page's own world only: an extension's content scripts get
            // isolated worlds of their own, and the bridge (with its preloads)
            // is no business of theirs.
            let Some(mut main) = frame.v8_context() else { return };
            if ctx.is_same(Some(&mut main)) == 0 {
                return;
            }
            let Some((code, key)) = scripts().lock().unwrap_or_else(|e| e.into_inner()).get(&b.identifier()).cloned() else { return };
            // The renderer knows which document this context is for; the
            // browser may not have heard yet that it committed.
            let internal = crate::is_internal(&CefString::from(&frame.url()).to_string());
            let code = code.replacen(TRUST_SLOT, if internal { &key } else { "" }, 1);
            let (mut ret, mut exc) = (None, None);
            ctx.eval(Some(&CefString::from(code.as_str())), Some(&CefString::from("northstar://app/__bridge.js")), 0, Some(&mut ret), Some(&mut exc));
        }
    }
}

// ── App ──────────────────────────────────────────────────────────────────────

wrap_browser_process_handler! {
    struct BrowserSide {}

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            crate::scheme::register_on(request_context_get_global_context());
            if let Some(g) = request_context_get_global_context() {
                crate::spell::apply(&g);
            }
            crate::watchdog::start();
            crate::emit(Event::Ready);
        }

        /// A second launch on the same data directory: CEF's process
        /// singleton hands its command line here and that launch exits.
        fn on_already_running_app_relaunch(&self, command_line: Option<&mut CommandLine>, _current_directory: Option<&CefString>) -> i32 {
            let mut argv = CefStringList::new();
            if let Some(cl) = command_line {
                cl.argv(Some(&mut argv));
            }
            let args: Vec<String> = argv.into_iter().skip(1).collect();
            crate::emit(Event::Relaunch(args));
            1
        }
    }
}

wrap_app! {
    struct NsApp {}

    impl App {
        fn on_before_command_line_processing(&self, process_type: Option<&CefString>, command_line: Option<&mut CommandLine>) {
            let browser = process_type.map(|p| p.to_string().is_empty()).unwrap_or(true);
            let Some(cl) = command_line else { return };
            if !browser {
                return;
            }
            for (k, v) in SWITCHES.get().map(Vec::as_slice).unwrap_or(&[]) {
                match v {
                    Some(v) => cl.append_switch_with_value(Some(&CefString::from(k.as_str())), Some(&CefString::from(v.as_str()))),
                    None => cl.append_switch(Some(&CefString::from(k.as_str()))),
                }
            }
        }

        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            let Some(r) = registrar else { return };
            // Display-isolated: no other scheme may link to, frame or
            // navigate to an internal page — a web page can never hold one.
            let opts = SchemeOptions::STANDARD.get_raw()
                | SchemeOptions::SECURE.get_raw()
                | SchemeOptions::DISPLAY_ISOLATED.get_raw()
                | SchemeOptions::CORS_ENABLED.get_raw()
                | SchemeOptions::FETCH_ENABLED.get_raw();
            r.add_custom_scheme(Some(&CefString::from(crate::SCHEME)), opts);
            // IPC: reachable by fetch from any page (its trust is decided per
            // request), never shown as a page.
            let ipc = SchemeOptions::STANDARD.get_raw()
                | SchemeOptions::SECURE.get_raw()
                | SchemeOptions::CORS_ENABLED.get_raw()
                | SchemeOptions::FETCH_ENABLED.get_raw();
            r.add_custom_scheme(Some(&CefString::from(crate::IPC_SCHEME)), ipc);
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(BrowserSide::new())
        }

        fn render_process_handler(&self) -> Option<RenderProcessHandler> {
            Some(Renderer::new())
        }
    }
}

pub(crate) fn run(config: Config, make_host: impl FnOnce() -> Box<dyn Host>) -> i32 {
    #[cfg(target_os = "macos")]
    let _loader = {
        let l = library_loader::LibraryLoader::new(&std::env::current_exe().unwrap_or_default(), false);
        assert!(l.load(), "could not load the Chromium Embedded Framework");
        l
    };
    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);
    let args = args::Args::new();
    let _ = SWITCHES.set(config.switches.clone());
    let mut app = NsApp::new();
    // Renderer, GPU and utility processes run here and return.
    let code = execute_process(Some(args.as_main_args()), Some(&mut app), std::ptr::null_mut());
    if code >= 0 {
        return code;
    }
    let root = config.data_dir.join("engine");
    let _ = std::fs::create_dir_all(&root);
    let _ = SHARED.set(Shared { data_dir: config.data_dir.clone(), assets: config.assets.clone(), bridge: config.bridge.clone(), request_filter: config.request_filter.clone(), request_headers: config.request_headers.clone() });
    let settings = Settings {
        no_sandbox: 1,
        root_cache_path: CefString::from(root.to_string_lossy().as_ref()),
        cache_path: CefString::from(root.join("Default").to_string_lossy().as_ref()),
        user_agent_product: CefString::from(config.user_agent_product.as_deref().unwrap_or("")),
        user_agent: CefString::from(config.user_agent.as_deref().unwrap_or("")),
        persist_session_cookies: 1,
        ..Default::default()
    };
    if initialize(Some(args.as_main_args()), Some(&settings), Some(&mut app), std::ptr::null_mut()) != 1 {
        // Another process runs on this data directory: it has been handed
        // this launch (on_already_running_app_relaunch), so this one is done.
        if get_exit_code() == Resultcode::NORMAL_EXIT_PROCESS_NOTIFIED.get_raw() {
            log::info!("engine: handed this launch to the running instance");
            return 0;
        }
        log::error!("engine: CEF failed to start ({})", get_exit_code());
        return 1;
    }

    crate::HOST.with(|h| *h.borrow_mut() = Some(make_host()));
    run_message_loop();
    crate::HOST.with(|h| *h.borrow_mut() = None);
    crate::views::forget_all();
    shutdown();
    0
}
