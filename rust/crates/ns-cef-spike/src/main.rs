//! CEF spike for the cross-platform shell: proves, on the Chromium Embedded
//! Framework instead of a system WebView, the pieces the browser is built on.
//!
//! - one frameless Views window; the chrome page as its main BrowserView;
//! - a tab BrowserView and a transparent panel as positioned overlay views,
//!   stacked in creation order (the WebContentsView model);
//! - internal pages on a real custom scheme, `northstar://`, served from Rust
//!   (extensions' `<all_urls>` cannot match it; web pages cannot reach it);
//! - the preload bridge injected by the renderer before page scripts run;
//! - IPC on the same scheme: an async `fetch` (invoke) and a synchronous XHR
//!   (sendSync), answered by the browser process.
//!
//! It reports through page titles, saves a screenshot (Windows, when
//! NORTHSTAR_SHOTS names a folder) and quits. Exit code 0 = every check held.
//!
//! Findings (CEF 156, Windows; see rust/ROADMAP.md "Engine: CEF"):
//! - Several browsers in one window need ALLOY-style browsers. A Chrome-style
//!   browser cannot share a window with any other (overlay or panel child,
//!   Chrome- or Alloy-style window): it is never created. Try it with
//!   SPIKE_LAYOUT=mixed-child|mixed-overlay, SPIKE_WIN / SPIKE_TAB=chrome|alloy.
//! - Extensions run in Alloy tabs: SPIKE_EXT=1 loads a test extension with
//!   --load-extension; its <all_urls> content script stamps the tab's title,
//!   and leaves northstar:// pages alone.
//! - A windowed browser cannot be transparent (only off-screen rendering can):
//!   overlay panels are opaque rectangles; a card must fill its view, and
//!   rounded corners need per-OS native clipping.
//! - Overlays stack in creation order, above the window's child views.

use cef::*;
use std::{
    cell::RefCell,
    sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex, OnceLock,
    },
};

const SCHEME: &str = "northstar";

const CHROME_HTML: &str = r#"<!doctype html><html><head><title>chrome</title>
<meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#151a24;color:#e8ecf4;font:14px system-ui,sans-serif}
#bar{height:48px;display:flex;align-items:center;gap:10px;padding:0 14px}
.pill{background:#232a38;border-radius:9px;padding:7px 14px;flex:1;color:#9aa5bb}</style></head>
<body><div id="bar"><b>Northstar</b><div class="pill">CEF spike — chrome view</div></div>
<script>
(async () => {
  const bridge = typeof window.__nsBridge === 'object' && window.__nsBridge.injectedBeforePage === true;
  const a = await window.__nsBridge.invoke('ping', 1);
  const b = window.__nsBridge.sendSync('ping', 2);
  document.title = 'chrome:' + [bridge, a, b].join(',');
})().catch(e => { document.title = 'chrome:error ' + e; });
</script></body></html>"#;

const PANEL_HTML: &str = r#"<!doctype html><html><head><title>panel</title>
<meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#2b3345;font:13px system-ui,sans-serif}
.card{color:#e8ecf4;padding:14px}</style></head>
<body><div class="card"><b>Overlay panel</b><br>Floats over the tab view; it fills its own view.</div>
<script>document.title = 'panel:' + (window.__nsBridge ? 'bridge' : 'none');</script></body></html>"#;

/// The bridge, as the renderer injects it into every northstar:// page.
const BRIDGE_JS: &str = r#"(function(){
  if (window.__nsBridge) return;
  const post = (kind, channel, args) => fetch('northstar://app/__ipc/' + kind, { method: 'POST', body: JSON.stringify({ channel, args }) }).then(r => r.json());
  window.__nsBridge = {
    injectedBeforePage: document.readyState === 'loading' || !document.body,
    invoke: (channel, ...args) => post('invoke', channel, args).then(r => r.value),
    sendSync: (channel, ...args) => {
      const x = new XMLHttpRequest();
      x.open('POST', 'northstar://app/__ipc/sync', false);
      x.send(JSON.stringify({ channel, args }));
      return JSON.parse(x.responseText).value;
    },
  };
})();"#;

/// What the run observed.
#[derive(Default)]
struct Seen {
    chrome: Option<String>,
    panel: Option<String>,
    tab: Option<String>,
}

fn seen() -> &'static Mutex<Seen> {
    static S: OnceLock<Mutex<Seen>> = OnceLock::new();
    S.get_or_init(Default::default)
}

static IPC_CALLS: AtomicUsize = AtomicUsize::new(0);

// ── Scheme: pages and IPC ────────────────────────────────────────────────────

fn bytes_handler(mime: &str, body: Vec<u8>) -> Option<ResourceHandler> {
    let mut body = body;
    let stream = stream_reader_create_for_data(body.as_mut_ptr(), body.len())?;
    Some(wrapper::stream_resource_handler::StreamResourceHandler::new_with_stream(mime.to_string(), stream))
}

fn post_body(request: &mut Request) -> Vec<u8> {
    let Some(pd) = request.post_data() else { return Vec::new() };
    let n = pd.element_count();
    let mut elements: Vec<Option<PostDataElement>> = vec![None; n];
    pd.elements(Some(&mut elements));
    let mut out = Vec::new();
    for e in elements.into_iter().flatten() {
        let len = e.bytes_count();
        let mut buf = vec![0u8; len];
        e.bytes(len, buf.as_mut_ptr());
        out.extend_from_slice(&buf);
    }
    out
}

wrap_scheme_handler_factory! {
    struct Pages;

    impl SchemeHandlerFactory {
        fn create(
            &self,
            _browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            _scheme_name: Option<&CefString>,
            request: Option<&mut Request>,
        ) -> Option<ResourceHandler> {
            let request = request?;
            let url = CefString::from(&request.url()).to_string();
            let path = url.split_once("://app/").map(|(_, p)| p).unwrap_or("");
            let path = path.split(['?', '#']).next().unwrap_or("").to_string();
            match path.as_str() {
                "chrome.html" => bytes_handler("text/html", CHROME_HTML.as_bytes().to_vec()),
                "panel.html" => bytes_handler("text/html", PANEL_HTML.as_bytes().to_vec()),
                p if p.starts_with("__ipc/") => {
                    IPC_CALLS.fetch_add(1, Ordering::SeqCst);
                    let body = post_body(request);
                    let msg: serde_json::Value = serde_json::from_slice(&body).unwrap_or_default();
                    let value = match msg["channel"].as_str() {
                        Some("ping") => serde_json::json!(format!("pong{}", msg["args"][0])),
                        _ => serde_json::Value::Null,
                    };
                    bytes_handler("application/json", serde_json::json!({ "value": value }).to_string().into_bytes())
                }
                _ => None,
            }
        }
    }
}

// ── Renderer: the bridge before page scripts ─────────────────────────────────

wrap_render_process_handler! {
    struct Renderer;

    impl RenderProcessHandler {
        fn on_context_created(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            context: Option<&mut V8Context>,
        ) {
            let (Some(frame), Some(context)) = (frame, context) else { return };
            let url = CefString::from(&frame.url()).to_string();
            // Internal pages only: a web page never gets the bridge.
            if frame.is_main() == 0 || !url.starts_with(&format!("{SCHEME}://")) {
                return;
            }
            let code = CefString::from(BRIDGE_JS);
            let mut ret = None;
            let mut exc = None;
            context.eval(Some(&code), None, 0, Some(&mut ret), Some(&mut exc));
        }
    }
}

// ── App ──────────────────────────────────────────────────────────────────────

wrap_app! {
    struct SpikeApp;

    impl App {
        fn on_register_custom_schemes(&self, registrar: Option<&mut SchemeRegistrar>) {
            let Some(r) = registrar else { return };
            let opts = SchemeOptions::STANDARD.get_raw()
                | SchemeOptions::SECURE.get_raw()
                | SchemeOptions::CORS_ENABLED.get_raw()
                | SchemeOptions::FETCH_ENABLED.get_raw();
            r.add_custom_scheme(Some(&CefString::from(SCHEME)), opts);
        }

        fn on_before_command_line_processing(&self, process_type: Option<&CefString>, command_line: Option<&mut CommandLine>) {
            let is_browser = process_type.map(|p| p.to_string().is_empty()).unwrap_or(true);
            if let (true, Some(cl), Ok(ext)) = (is_browser, command_line, std::env::var("SPIKE_EXT")) {
                cl.append_switch_with_value(Some(&CefString::from("load-extension")), Some(&CefString::from(ext.as_str())));
            }
        }

        fn browser_process_handler(&self) -> Option<BrowserProcessHandler> {
            Some(BrowserSide::new())
        }

        fn render_process_handler(&self) -> Option<RenderProcessHandler> {
            Some(Renderer::new())
        }
    }
}

wrap_display_handler! {
    struct Titles {
        role: &'static str,
    }

    impl DisplayHandler {
        fn on_title_change(&self, _browser: Option<&mut Browser>, title: Option<&CefString>) {
            let t = title.map(CefString::to_string).unwrap_or_default();
            let mut s = seen().lock().unwrap();
            match self.role {
                "chrome" if t.starts_with("chrome:") => s.chrome = Some(t),
                "panel" if t.starts_with("panel:") => s.panel = Some(t),
                "tab" => s.tab = Some(t),
                _ => {}
            }
        }
    }
}

wrap_client! {
    struct Spike {
        role: &'static str,
    }

    impl Client {
        fn display_handler(&self) -> Option<DisplayHandler> {
            Some(Titles::new(self.role))
        }

        fn life_span_handler(&self) -> Option<LifeSpanHandler> {
            Some(Life::new(self.role))
        }
    }
}

/// Alloy: the style that lets one window host many browsers.
fn style() -> RuntimeStyle {
    RuntimeStyle::ALLOY
}

/// Experiment switches (SPIKE_LAYOUT / SPIKE_WIN / SPIKE_TAB): which style
/// the window and the tab use, and whether the tab is a child or an overlay.
fn env_style(var: &str) -> RuntimeStyle {
    match std::env::var(var).as_deref() {
        Ok("chrome") => RuntimeStyle::CHROME,
        _ => RuntimeStyle::ALLOY,
    }
}

wrap_browser_view_delegate! {
    struct PageViewDelegate {
        style: RuntimeStyle,
    }

    impl ViewDelegate {}

    impl BrowserViewDelegate {
        fn browser_runtime_style(&self) -> RuntimeStyle {
            self.style
        }
    }
}

wrap_panel_delegate! {
    struct Container {}

    impl ViewDelegate {}

    impl PanelDelegate {}
}

wrap_life_span_handler! {
    struct Life {
        role: &'static str,
    }

    impl LifeSpanHandler {
        fn on_after_created(&self, _browser: Option<&mut Browser>) {
            println!("  created {}", self.role);
        }
    }
}

fn browser_view(role: &'static str, url: &str, transparent: bool) -> Option<BrowserView> {
    browser_view_styled(role, url, transparent, style())
}

fn browser_view_styled(role: &'static str, url: &str, transparent: bool, style: RuntimeStyle) -> Option<BrowserView> {
    let mut client = Spike::new(role);
    let settings = BrowserSettings {
        background_color: if transparent { 0x0000_0000 } else { 0xff15_1a24 },
        ..Default::default()
    };
    let mut delegate = PageViewDelegate::new(style);
    let view = browser_view_create(Some(&mut client), Some(&CefString::from(url)), Some(&settings), None, None, Some(&mut delegate))?;
    let _ = transparent; // Windowed browsers cannot be transparent (header).
    Some(view)
}

// The window: chrome fills it; the tab and the panel are overlays.
wrap_window_delegate! {
    struct Shell {
        chrome: RefCell<Option<BrowserView>>,
        overlays: RefCell<Vec<OverlayController>>,
    }

    impl ViewDelegate {
        fn preferred_size(&self, _view: Option<&mut View>) -> Size {
            Size { width: 1200, height: 780 }
        }
    }

    impl PanelDelegate {}

    impl WindowDelegate {
        fn on_window_created(&self, window: Option<&mut Window>) {
            let Some(window) = window else { return };
            let layout = std::env::var("SPIKE_LAYOUT").unwrap_or_default();
            if layout == "mixed-child" || layout == "mixed-overlay" {
                let tab_style = env_style("SPIKE_TAB");
                let page = Rect { x: 8, y: 56, width: 1184, height: 716 };
                if layout == "mixed-child" {
                    // The chrome UI and the tab as children of one panel: the
                    // chrome underneath, the tab above it at the page card.
                    let mut pd = Container::new();
                    let Some(panel) = panel_create(Some(&mut pd)) else { return };
                    window.add_child_view(Some(&mut View::from(&panel)));
                    if let Some(chrome) = self.chrome.borrow().as_ref() {
                        let mut v = View::from(chrome);
                        panel.add_child_view(Some(&mut v));
                        v.set_bounds(Some(&Rect { x: 0, y: 0, width: 1200, height: 780 }));
                    }
                    if let Some(tab) = browser_view_styled("tab", "https://example.com/", false, tab_style) {
                        let mut v = View::from(&tab);
                        panel.add_child_view(Some(&mut v));
                        v.set_bounds(Some(&page));
                    }
                } else {
                    if let Some(chrome) = self.chrome.borrow().as_ref() {
                        window.add_child_view(Some(&mut View::from(chrome)));
                    }
                    if let Some(tab) = browser_view_styled("tab", "https://example.com/", false, tab_style) {
                        if let Some(c) = window.add_overlay_view(Some(&mut View::from(&tab)), DockingMode::CUSTOM, 0) {
                            c.set_bounds(Some(&page));
                            c.set_visible(1);
                            self.overlays.borrow_mut().push(c);
                        }
                    }
                }
                window.show();
                if let Some(p) = browser_view("panel", &format!("{SCHEME}://app/panel.html"), false) {
                    if let Some(c) = window.add_overlay_view(Some(&mut View::from(&p)), DockingMode::CUSTOM, 0) {
                        c.set_bounds(Some(&Rect { x: 872, y: 64, width: 300, height: 76 }));
                        c.set_visible(1);
                        self.overlays.borrow_mut().push(c);
                    }
                }
                let mut task = Finish::new(window.clone());
                post_delayed_task(ThreadId::UI, Some(&mut task), 7000);
                return;
            }
            if let Some(chrome) = self.chrome.borrow().as_ref() {
                window.add_child_view(Some(&mut View::from(chrome)));
            }
            window.show();
            // Overlays stack in creation order: the page card, then a panel.
            let mut out = self.overlays.borrow_mut();
            if let Some(tab) = browser_view("tab", "https://example.com/", false) {
                if let Some(c) = window.add_overlay_view(Some(&mut View::from(&tab)), DockingMode::CUSTOM, 0) {
                    c.set_bounds(Some(&Rect { x: 8, y: 56, width: 1184, height: 716 }));
                    c.set_visible(1);
                    out.push(c);
                }
            }
            if let Some(panel) = browser_view("panel", &format!("{SCHEME}://app/panel.html"), false) {
                if let Some(c) = window.add_overlay_view(Some(&mut View::from(&panel)), DockingMode::CUSTOM, 0) {
                    c.set_bounds(Some(&Rect { x: 872, y: 64, width: 300, height: 76 }));
                    c.set_visible(1);
                    out.push(c);
                }
            }
            let mut task = Finish::new(window.clone());
            post_delayed_task(ThreadId::UI, Some(&mut task), 6000);
        }

        fn is_frameless(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn window_runtime_style(&self) -> RuntimeStyle {
            if std::env::var("SPIKE_LAYOUT").is_ok() { env_style("SPIKE_WIN") } else { style() }
        }

        fn can_close(&self, _window: Option<&mut Window>) -> i32 {
            1
        }

        fn on_window_destroyed(&self, _window: Option<&mut Window>) {
            self.overlays.borrow_mut().clear();
            *self.chrome.borrow_mut() = None;
            quit_message_loop();
        }
    }
}

wrap_browser_process_handler! {
    struct BrowserSide;

    impl BrowserProcessHandler {
        fn on_context_initialized(&self) {
            let mut factory = Pages::new();
            if let Some(ctx) = request_context_get_global_context() {
                ctx.register_scheme_handler_factory(Some(&CefString::from(SCHEME)), Some(&CefString::from("app")), Some(&mut factory));
            }
            let chrome = browser_view("chrome", &format!("{SCHEME}://app/chrome.html"), false);
            let mut delegate = Shell::new(RefCell::new(chrome), RefCell::new(Vec::new()));
            window_create_top_level(Some(&mut delegate));
        }
    }
}

// After the pages had time: screenshot, report, close.
wrap_task! {
    struct Finish {
        window: Window,
    }

    impl Task {
        fn execute(&self) {
            #[cfg(target_os = "windows")]
            if let Ok(dir) = std::env::var("NORTHSTAR_SHOTS") {
                let hwnd = self.window.window_handle();
                shot::save(hwnd.0 as isize, &std::path::Path::new(&dir).join("cef-spike.png"));
            }
            self.window.close();
        }
    }
}

#[cfg(target_os = "windows")]
mod shot {
    /// The whole composited window as PNG (PrintWindow, full content).
    pub fn save(hwnd: isize, out: &std::path::Path) {
        use windows::Win32::{
            Foundation::{HWND, RECT},
            Graphics::Gdi::*,
            Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS},
            UI::WindowsAndMessaging::GetClientRect,
        };
        unsafe {
            let hwnd = HWND(hwnd as _);
            let mut rc = RECT::default();
            if GetClientRect(hwnd, &mut rc).is_err() {
                return;
            }
            let (w, h) = (rc.right - rc.left, rc.bottom - rc.top);
            let screen = GetDC(Some(hwnd));
            let mem = CreateCompatibleDC(Some(screen));
            let bmp = CreateCompatibleBitmap(screen, w, h);
            let old = SelectObject(mem, bmp.into());
            let _ = PrintWindow(hwnd, mem, PRINT_WINDOW_FLAGS(2 | 1));
            let mut info = BITMAPINFO {
                bmiHeader: BITMAPINFOHEADER { biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32, biWidth: w, biHeight: -h, biPlanes: 1, biBitCount: 32, biCompression: BI_RGB.0, ..Default::default() },
                ..Default::default()
            };
            let mut buf = vec![0u8; (w * h * 4) as usize];
            GetDIBits(mem, bmp, 0, h as u32, Some(buf.as_mut_ptr() as _), &mut info, DIB_RGB_COLORS);
            SelectObject(mem, old);
            let _ = DeleteObject(bmp.into());
            let _ = DeleteDC(mem);
            ReleaseDC(Some(hwnd), screen);
            for px in buf.chunks_exact_mut(4) {
                px.swap(0, 2);
                px[3] = 255;
            }
            if let Ok(f) = std::fs::File::create(out) {
                let mut enc = png::Encoder::new(std::io::BufWriter::new(f), w as u32, h as u32);
                enc.set_color(png::ColorType::Rgba);
                enc.set_depth(png::BitDepth::Eight);
                if let Ok(mut wr) = enc.write_header() {
                    let _ = wr.write_image_data(&buf);
                }
                println!("  shot {}", out.display());
            }
        }
    }
}

fn main() {
    let _ = api_hash(sys::CEF_API_VERSION_LAST, 0);
    let args = args::Args::new();
    let mut app = SpikeApp::new();
    // Subprocesses (renderer, GPU, …) run here and return.
    let code = execute_process(Some(args.as_main_args()), Some(&mut app), std::ptr::null_mut());
    if code >= 0 {
        std::process::exit(code);
    }
    let cache = std::env::temp_dir().join(format!("ns-cef-spike-{}", std::process::id()));
    if std::env::var("SPIKE_EXT").as_deref() == Ok("1") {
        let ext = cache.join("ext");
        let _ = std::fs::create_dir_all(&ext);
        let _ = std::fs::write(ext.join("manifest.json"), r#"{"manifest_version": 3, "name": "Spike Marker", "version": "1.0", "content_scripts": [{"matches": ["<all_urls>"], "js": ["cs.js"], "run_at": "document_idle"}]}"#);
        let _ = std::fs::write(ext.join("cs.js"), "document.title = 'EXT ' + document.title;");
        std::env::set_var("SPIKE_EXT", ext.to_string_lossy().as_ref());
    }
    let settings = Settings {
        no_sandbox: 1,
        root_cache_path: CefString::from(cache.to_string_lossy().as_ref()),
        cache_path: CefString::from(cache.join("default").to_string_lossy().as_ref()),
        ..Default::default()
    };
    assert_eq!(initialize(Some(args.as_main_args()), Some(&settings), Some(&mut app), std::ptr::null_mut()), 1, "CEF failed to start");
    run_message_loop();
    shutdown();
    let _ = std::fs::remove_dir_all(&cache);

    let s = seen().lock().unwrap();
    let checks = [
        ("chrome page served from northstar://, bridge injected before page scripts, invoke + sendSync answered", s.chrome.as_deref() == Some("chrome:true,pong1,pong2")),
        ("overlay panel loads with the bridge", s.panel.as_deref() == Some("panel:bridge")),
        ("tab overlay loads a real web page", s.tab.as_deref().is_some_and(|t| t.contains("Example Domain"))),
        ("IPC reached the browser process", IPC_CALLS.load(Ordering::SeqCst) >= 2),
    ];
    let mut failed = 0;
    for (name, ok) in checks {
        if !ok {
            failed += 1;
        }
        println!("  {}  {name}", if ok { "ok  " } else { "FAIL" });
    }
    println!("  seen: chrome={:?} panel={:?} tab={:?}", s.chrome, s.panel, s.tab);
    if std::env::var("SPIKE_EXT").is_ok() {
        println!("  {}  extension content script ran in the tab", if s.tab.as_deref().is_some_and(|t| t.starts_with("EXT ")) { "ok  " } else { "FAIL" });
    }
    std::process::exit(if failed == 0 { 0 } else { 1 });
}
