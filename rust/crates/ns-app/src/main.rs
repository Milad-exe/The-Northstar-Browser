// Spike: load the existing chrome page through the bridge and log every IPC
// channel it touches. Replaced by the real shell once the contract is known.
use std::{borrow::Cow, path::PathBuf};
use tao::{event::{Event, WindowEvent}, event_loop::{ControlFlow, EventLoop}, window::WindowBuilder};
use wry::{http::{Request, Response}, WebViewBuilder};

fn root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../..").canonicalize().unwrap()
}

fn mime(p: &str) -> &'static str {
    match p.rsplit('.').next().unwrap_or("") {
        "html" => "text/html", "js" => "text/javascript", "css" => "text/css",
        "svg" => "image/svg+xml", "png" => "image/png", "woff2" => "font/woff2",
        "json" => "application/json", _ => "application/octet-stream",
    }
}

fn wrap_preload(name: &str) -> String {
    let src = std::fs::read_to_string(root().join("preload").join(name)).unwrap();
    let src = src.replace("location.protocol === 'file:'", "(location.protocol === 'file:' || location.hostname === 'northstar.localhost')");
    format!("(function(require, process, __dirname){{\n{src}\n}})(window.__nsBridge.require, window.__nsBridge.process, '/preload');")
}

fn main() {
    let el = EventLoop::new();
    let win = WindowBuilder::new().with_title("Northstar spike").build(&el).unwrap();
    let bridge = include_str!("../assets/bridge.js");
    let _wv = WebViewBuilder::new()
        .with_initialization_script(bridge)
        .with_initialization_script(wrap_preload("preload.js"))
        .with_custom_protocol("northstar".into(), |_id, req: Request<Vec<u8>>| {
            let p = req.uri().path().trim_start_matches('/').to_string();
            match std::fs::read(root().join(&p)) {
                Ok(b) => Response::builder().header("Content-Type", mime(&p)).body(Cow::Owned(b)).unwrap(),
                Err(_) => { eprintln!("404 {p}"); Response::builder().status(404).body(Cow::Borrowed(&[][..])).unwrap() }
            }
        })
        .with_custom_protocol("nsipc".into(), |_id, req: Request<Vec<u8>>| {
            let v: serde_json::Value = serde_json::from_slice(req.body()).unwrap_or_default();
            println!("IPC {} {} {}", req.uri().path(), v["channel"], v["args"].to_string().chars().take(120).collect::<String>());
            Response::builder().header("Access-Control-Allow-Origin", "*").header("Content-Type", "application/json")
                .body(Cow::Borrowed(&b"{\"value\":null}"[..])).unwrap()
        })
        .with_devtools(true)
        .with_url("http://northstar.localhost/renderer/Browser/index.html")
        .build(&win).unwrap();
    let start = std::time::Instant::now();
    el.run(move |ev, _, cf| {
        *cf = ControlFlow::WaitUntil(std::time::Instant::now() + std::time::Duration::from_millis(500));
        if start.elapsed().as_secs() > 8 { *cf = ControlFlow::Exit; }
        if let Event::WindowEvent { event: WindowEvent::CloseRequested, .. } = ev { *cf = ControlFlow::Exit; }
    });
}
