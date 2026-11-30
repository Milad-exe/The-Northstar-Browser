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

/// A UI-thread job for later, from the UI thread (it may hold UI-only
/// handles: it never leaves the thread).
pub(crate) fn post_fn_delayed_local(f: Box<dyn FnOnce()>, ms: i64) {
    struct Local(Box<dyn FnOnce()>);
    // SAFETY: posted to the UI thread from the UI thread; it runs there.
    unsafe impl Send for Local {}
    let job = Local(f);
    post_fn_delayed(
        Box::new(move || {
            let job = job;
            (job.0)()
        }),
        ms,
    );
}

pub(crate) fn post_drain() {
    post_fn(Box::new(crate::drain));
}

// ── Renderer: bridge + preload before page scripts ───────────────────────────

/// Per browser (renderer side): what its frames run.
#[derive(Clone)]
struct Scripts {
    /// The bridge and preload, for each new main frame.
    main: String,
    /// The key that proves an internal page to the host (scheme.rs).
    trust: String,
    /// For every frame (ViewOpts::frame_script).
    every: String,
}

fn scripts() -> &'static Mutex<HashMap<i32, Scripts>> {
    static S: OnceLock<Mutex<HashMap<i32, Scripts>>> = OnceLock::new();
    S.get_or_init(Default::default)
}

/// Run `code` in `ctx`, logging what it throws.
fn run_js(ctx: &mut V8Context, code: &str, name: &str) -> Option<V8Value> {
    let (mut ret, mut exc) = (None, None);
    ctx.eval(Some(&CefString::from(code)), Some(&CefString::from(name)), 0, Some(&mut ret), Some(&mut exc));
    if let Some(e) = exc {
        log::warn!("engine: {name}: {}", CefString::from(&e.message()));
    }
    ret
}

/// Where the bridge (assets/bridge.js) takes its trust key from.
const TRUST_SLOT: &str = "__NS_TRUST__";

/// The page's IPC as process messages (crate::scheme::from_renderer): a
/// page's Content Security Policy governs its fetches — real sites' block
/// `nsipc://` (GitHub's connect-src, Wikipedia's default-src) — but not a
/// message the renderer sends the browser.
pub(crate) const IPC_MESSAGE: &str = "nsipc";
pub(crate) const IPC_REPLY: &str = "nsipc-reply";

// `__nsNative(kind, body, id)`: send / invoke one IPC call; an invoke's
// answer comes back to `__nsReply(id, text)`.
wrap_v8_handler! {
    struct NativeIpc {}

    impl V8Handler {
        fn execute(&self, _name: Option<&CefString>, _object: Option<&mut V8Value>, arguments: Option<&[Option<V8Value>]>, _retval: Option<&mut Option<V8Value>>, exception: Option<&mut CefString>) -> i32 {
            let args = arguments.unwrap_or(&[]);
            let text = |i: usize| args.get(i).and_then(|a| a.as_ref()).filter(|v| v.is_string() != 0).map(|v| CefString::from(&v.string_value()).to_string());
            let id = args.get(2).and_then(|a| a.as_ref()).filter(|v| v.is_int() != 0 || v.is_uint() != 0).map(|v| v.int_value()).unwrap_or(0);
            let (Some(kind), Some(body)) = (text(0), text(1)) else {
                if let Some(e) = exception {
                    *e = CefString::from("__nsNative(kind, body, id)");
                }
                return 1;
            };
            let Some(frame) = v8_context_get_current_context().and_then(|c| c.frame()) else { return 1 };
            let Some(mut msg) = process_message_create(Some(&CefString::from(IPC_MESSAGE))) else { return 1 };
            if let Some(list) = msg.argument_list() {
                list.set_string(0, Some(&CefString::from(kind.as_str())));
                list.set_string(1, Some(&CefString::from(body.as_str())));
                list.set_int(2, id);
            }
            frame.send_process_message(ProcessId::BROWSER, Some(&mut msg));
            1
        }
    }
}

/// Give the context `__nsNative` (read-only, hidden from enumeration)
/// before any of our scripts run in it.
fn install_native_ipc(ctx: &mut V8Context) {
    if ctx.enter() == 0 {
        return;
    }
    if let Some(global) = ctx.global() {
        let name = CefString::from("__nsNative");
        let mut handler = NativeIpc::new();
        if let Some(mut f) = v8_value_create_function(Some(&name), Some(&mut handler)) {
            let attr = sys::cef_v8_propertyattribute_t::V8_PROPERTY_ATTRIBUTE_READONLY
                | sys::cef_v8_propertyattribute_t::V8_PROPERTY_ATTRIBUTE_DONTENUM
                | sys::cef_v8_propertyattribute_t::V8_PROPERTY_ATTRIBUTE_DONTDELETE;
            global.set_value_bykey(Some(&name), Some(&mut f), V8Propertyattribute::from(attr));
        }
    }
    ctx.exit();
}

wrap_render_process_handler! {
    struct Renderer {}

    impl RenderProcessHandler {
        fn on_browser_created(&self, browser: Option<&mut Browser>, extra_info: Option<&mut DictionaryValue>) {
            let (Some(b), Some(info)) = (browser, extra_info) else { return };
            let get = |k: &str| CefString::from(&info.string(Some(&CefString::from(k)))).to_string();
            let s = Scripts { main: get("ns_script"), trust: get("ns_trust"), every: get("ns_frame_script") };
            if !s.main.is_empty() || !s.every.is_empty() {
                scripts().lock().unwrap_or_else(|e| e.into_inner()).insert(b.identifier(), s);
            }
        }

        /// An invoke's answer (crate::scheme::reply) for the page that asked.
        fn on_process_message_received(&self, _browser: Option<&mut Browser>, frame: Option<&mut Frame>, _source: ProcessId, message: Option<&mut ProcessMessage>) -> i32 {
            let (Some(frame), Some(msg)) = (frame, message) else { return 0 };
            if CefString::from(&msg.name()).to_string() != IPC_REPLY {
                return 0;
            }
            let Some(list) = msg.argument_list() else { return 1 };
            let (id, text) = (list.int(0), CefString::from(&list.string(1)).to_string());
            let Some(mut ctx) = frame.v8_context() else { return 1 };
            let quoted = serde_json::to_string(&text).unwrap_or_else(|_| String::from("\"\""));
            let code = format!("window.__nsReply && window.__nsReply({id}, {quoted})");
            if ctx.enter() != 0 {
                run_js(&mut ctx, &code, "northstar://app/__reply.js");
                ctx.exit();
            }
            1
        }

        fn on_browser_destroyed(&self, browser: Option<&mut Browser>) {
            if let Some(b) = browser {
                scripts().lock().unwrap_or_else(|e| e.into_inner()).remove(&b.identifier());
            }
        }

        fn on_context_created(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, context: Option<&mut V8Context>) {
            let (Some(b), Some(frame), Some(ctx)) = (browser, frame, context) else { return };
            // The page's own world only: an extension's content scripts get
            // isolated worlds of their own, and the bridge (with its preloads)
            // is no business of theirs.
            let Some(mut own) = frame.v8_context() else { return };
            if ctx.is_same(Some(&mut own)) == 0 {
                return;
            }
            let Some(s) = scripts().lock().unwrap_or_else(|e| e.into_inner()).get(&b.identifier()).cloned() else { return };
            if !s.main.is_empty() || !s.every.is_empty() {
                install_native_ipc(ctx);
            }
            // The bridge (and the IPC it carries) is the main frame's alone.
            if frame.is_main() != 0 && !s.main.is_empty() {
                // The renderer knows which document this context is for; the
                // browser may not have heard yet that it committed.
                let internal = crate::is_internal(&CefString::from(&frame.url()).to_string());
                let code = s.main.replacen(TRUST_SLOT, if internal { &s.trust } else { "" }, 1);
                run_js(ctx, &code, "northstar://app/__bridge.js");
            }
            if s.every.is_empty() {
                return;
            }
            // What it hands back is the frame's own script (webFrame.executeJavaScript).
            let back = run_js(ctx, &s.every, "northstar://app/__frame.js")
                .filter(|v| v.is_string() != 0)
                .map(|v| CefString::from(&v.string_value()).to_string())
                .filter(|c| !c.is_empty());
            if let Some(code) = back {
                run_js(ctx, &code, "northstar://app/__frame-main.js");
            }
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
                crate::page::apply_site_permissions(&g);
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
            // Sign-in requests come to the request handler's
            // GetAuthCredentials only with this switch: without it CEF's
            // Chrome runtime hands them to Chromium's own login prompt
            // (ChromeContentBrowserClientCef::CreateLoginDelegate), which
            // shows its "Sign in" window or, with no browser window of
            // Chromium's to anchor to, nothing at all.
            cl.append_switch(Some(&CefString::from("disable-chrome-login-prompt")));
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
    // macOS: the framework sits beside the app's executable, or (for the
    // helper apps inside the bundle, run with --type=) three levels up.
    #[cfg(target_os = "macos")]
    let _loader = {
        let helper = std::env::args().any(|a| a.starts_with("--type="));
        let l = library_loader::LibraryLoader::new(&std::env::current_exe().unwrap_or_default(), helper);
        assert!(l.load(), "could not load the Chromium Embedded Framework");
        l
    };
    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);
    let args = args::Args::new();
    let _ = SWITCHES.set(config.switches.clone());
    let mut app = NsApp::new();
    // Renderer, GPU and utility processes run here and return.
    let sandbox = config.sandbox_info.cast::<u8>();
    let code = execute_process(Some(args.as_main_args()), Some(&mut app), sandbox);
    if code >= 0 {
        return code;
    }
    let root = config.data_dir.join("engine");
    let _ = std::fs::create_dir_all(&root);
    let _ = SHARED.set(Shared { data_dir: config.data_dir.clone(), assets: config.assets.clone(), bridge: config.bridge.clone(), request_filter: config.request_filter.clone(), request_headers: config.request_headers.clone() });
    #[cfg(windows)]
    crate::osr::enable(crate::osr::choose(config.osr, std::env::var("NORTHSTAR_OSR").ok().as_deref()));
    let settings = Settings {
        windowless_rendering_enabled: crate::osr_enabled() as i32,
        no_sandbox: sandbox.is_null() as i32,
        root_cache_path: CefString::from(root.to_string_lossy().as_ref()),
        cache_path: CefString::from(root.join("Default").to_string_lossy().as_ref()),
        user_agent_product: CefString::from(config.user_agent_product.as_deref().unwrap_or("")),
        user_agent: CefString::from(config.user_agent.as_deref().unwrap_or("")),
        persist_session_cookies: 1,
        ..Default::default()
    };
    // CEF wants its NSApplication subclass in place first (mac_app.rs).
    #[cfg(target_os = "macos")]
    crate::mac_app::init();
    if initialize(Some(args.as_main_args()), Some(&settings), Some(&mut app), sandbox) != 1 {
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
