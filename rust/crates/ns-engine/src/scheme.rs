//! `northstar://app/`: the shell's files, and IPC.
//!
//! Requests arrive on CEF's IO thread. Files are answered at once from the
//! shell's `assets`; an IPC request is handed to the UI thread as
//! [`Event::Ipc`](crate::Event::Ipc) and its response is parked until the
//! shell calls [`crate::reply`] — so a handler may answer later (a deferred
//! invoke), and a synchronous XHR (sendSync) blocks only its own renderer.

use std::{
    collections::HashMap,
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, OnceLock,
    },
};

use cef::*;
use serde_json::{json, Value};

use crate::{Event, IpcKind, ViewId};

/// Browser id → the view it belongs to (written on the UI thread when a
/// browser is created, read here on the IO thread).
pub(crate) fn browser_views() -> &'static Mutex<HashMap<i32, ViewId>> {
    static M: OnceLock<Mutex<HashMap<i32, ViewId>>> = OnceLock::new();
    M.get_or_init(Default::default)
}

/// View → the key its internal pages prove themselves with. Issued to a view
/// made on an internal page; the renderer hands it only to a main-world
/// context whose document is an internal page (cef_app.rs). It decides trust
/// for a request made before the browser has heard that the document
/// committed, when the frame's URL still names the page before it.
pub(crate) fn trust_keys() -> &'static Mutex<HashMap<ViewId, String>> {
    static M: OnceLock<Mutex<HashMap<ViewId, String>>> = OnceLock::new();
    M.get_or_init(Default::default)
}

/// A key no page can guess: SipHash under the process's random keys.
pub(crate) fn new_trust_key() -> String {
    use std::hash::{BuildHasher, Hasher};
    static N: AtomicU64 = AtomicU64::new(0);
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    (0..2)
        .map(|k| {
            let mut h = std::collections::hash_map::RandomState::new().build_hasher();
            h.write_u64(N.fetch_add(1, Ordering::Relaxed));
            h.write_u128(nanos ^ k);
            format!("{:016x}", h.finish())
        })
        .collect()
}

// ── Parked responses ─────────────────────────────────────────────────────────

struct SendCallback(Callback);
// CEF callbacks may be continued from any thread.
unsafe impl Send for SendCallback {}

#[derive(Default)]
struct Parked {
    body: Option<Vec<u8>>,
    pos: usize,
    waiting: Option<SendCallback>,
    /// The engine dropped the request (its page went away): its callback
    /// must never be continued.
    cancelled: bool,
}

fn parked() -> &'static Mutex<HashMap<u64, Arc<Mutex<Parked>>>> {
    static M: OnceLock<Mutex<HashMap<u64, Arc<Mutex<Parked>>>>> = OnceLock::new();
    M.get_or_init(Default::default)
}

static NEXT_TOKEN: AtomicU64 = AtomicU64::new(1);

pub(crate) fn reply(token: u64, result: Result<Value, String>) {
    let body = match result {
        Ok(v) => json!({ "value": v }),
        Err(e) => json!({ "__error": e }),
    };
    // Asked by a process message: the answer goes back the same way.
    if let Some((frame, id)) = TO_FRAMES.with(|m| m.borrow_mut().remove(&token)) {
        let Some(mut msg) = process_message_create(Some(&CefString::from(crate::cef_app::IPC_REPLY))) else { return };
        if let Some(list) = msg.argument_list() {
            list.set_int(0, id);
            list.set_string(1, Some(&CefString::from(body.to_string().as_str())));
        }
        frame.send_process_message(ProcessId::RENDERER, Some(&mut msg));
        return;
    }
    let Some(slot) = parked().lock().unwrap_or_else(|e| e.into_inner()).remove(&token) else { return };
    let mut p = slot.lock().unwrap_or_else(|e| e.into_inner());
    if p.cancelled {
        return;
    }
    p.body = Some(serde_json::to_vec(&body).unwrap_or_default());
    if let Some(cb) = p.waiting.take() {
        cb.0.cont();
    }
}

wrap_resource_handler! {
    struct IpcResponse {
        slot: Arc<Mutex<Parked>>,
    }

    impl ResourceHandler {
        fn open(&self, _request: Option<&mut Request>, handle_request: Option<&mut i32>, callback: Option<&mut Callback>) -> i32 {
            let mut p = self.slot.lock().unwrap_or_else(|e| e.into_inner());
            let ready = p.body.is_some();
            if let Some(h) = handle_request {
                *h = ready as i32;
            }
            if !ready {
                p.waiting = callback.map(|c| SendCallback(c.clone()));
            }
            1
        }

        fn response_headers(&self, response: Option<&mut Response>, response_length: Option<&mut i64>, _redirect_url: Option<&mut CefString>) {
            let p = self.slot.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(r) = response {
                r.set_status(200);
                r.set_mime_type(Some(&CefString::from("application/json")));
                r.set_header_by_name(Some(&CefString::from("Access-Control-Allow-Origin")), Some(&CefString::from("*")), 1);
            }
            if let Some(len) = response_length {
                *len = p.body.as_ref().map(|b| b.len() as i64).unwrap_or(0);
            }
        }

        fn cancel(&self) {
            let mut p = self.slot.lock().unwrap_or_else(|e| e.into_inner());
            p.cancelled = true;
            p.waiting = None;
        }

        fn read(&self, data_out: *mut u8, bytes_to_read: i32, bytes_read: Option<&mut i32>, _callback: Option<&mut ResourceReadCallback>) -> i32 {
            let mut p = self.slot.lock().unwrap_or_else(|e| e.into_inner());
            let Some(out) = bytes_read else { return 0 };
            let (pos, len) = (p.pos, p.body.as_ref().map(Vec::len).unwrap_or(0));
            let n = (len - pos).min(bytes_to_read.max(0) as usize);
            if n == 0 {
                *out = 0;
                return 0;
            }
            if let Some(b) = p.body.as_ref() {
                unsafe { std::ptr::copy_nonoverlapping(b[pos..].as_ptr(), data_out, n) };
            }
            p.pos += n;
            *out = n as i32;
            1
        }
    }
}

// ── Files ────────────────────────────────────────────────────────────────────

fn bytes_response(mime: &str, mut body: Vec<u8>) -> Option<ResourceHandler> {
    // The engine wants a bare type ("text/html"); a parameter such as
    // "; charset=utf-8" makes it show the page as text.
    let mime = mime.split(';').next().unwrap_or(mime).trim().to_string();
    // (The reader copies the bytes.)
    let stream = stream_reader_create_for_data(body.as_mut_ptr(), body.len())?;
    Some(wrapper::stream_resource_handler::StreamResourceHandler::new_with_stream(mime, stream))
}

fn post_body(request: &mut Request) -> Vec<u8> {
    let Some(pd) = request.post_data() else { return Vec::new() };
    let mut elements: Vec<Option<PostDataElement>> = vec![None; pd.element_count()];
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

/// A request made by a frame showing an internal page — the only callers
/// trusted with privileged channels. Decided by the requesting frame's own
/// URL, which a page cannot forge (custom-scheme requests carry an opaque
/// `Origin: null` and no referrer, so headers cannot decide it).
fn trusted(frame: Option<&mut Frame>) -> bool {
    frame.map(|f| crate::is_internal(&CefString::from(&f.url()).to_string())).unwrap_or(false)
}

wrap_scheme_handler_factory! {
    struct Pages {}

    impl SchemeHandlerFactory {
        fn create(&self, browser: Option<&mut Browser>, frame: Option<&mut Frame>, _scheme: Option<&CefString>, request: Option<&mut Request>) -> Option<ResourceHandler> {
            let request = request?;
            let url = CefString::from(&request.url()).to_string();
            if let Some(kind) = url.strip_prefix(crate::IPC_BASE) {
                let kind = ipc_kind(kind.split(['?', '#']).next().unwrap_or(""));
                let body = post_body(request);
                let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
                let slot = Arc::new(Mutex::new(Parked::default()));
                if kind == IpcKind::Send {
                    slot.lock().unwrap_or_else(|e| e.into_inner()).body = Some(b"{}".to_vec());
                } else {
                    parked().lock().unwrap_or_else(|e| e.into_inner()).insert(token, slot.clone());
                }
                dispatch(browser, frame, kind, &body, token);
                return Some(IpcResponse::new(slot));
            }
            let rel = url.strip_prefix(crate::ORIGIN).unwrap_or("").trim_start_matches('/');
            let rel = rel.split(['?', '#']).next().unwrap_or("").to_string();
            let (mime, body) = (crate::cef_app::shared().assets)(&rel)?;
            bytes_response(&mime, body)
        }
    }
}

fn ipc_kind(kind: &str) -> IpcKind {
    match kind {
        "send" => IpcKind::Send,
        "sync" => IpcKind::Sync,
        _ => IpcKind::Invoke,
    }
}

/// One IPC call, however it came (an `nsipc://` request or a process
/// message): who sent it, whether it is trusted, and on to the shell.
fn dispatch(browser: Option<&mut Browser>, frame: Option<&mut Frame>, kind: IpcKind, body: &[u8], token: u64) {
    let view = browser.and_then(|b| browser_views().lock().unwrap_or_else(|e| e.into_inner()).get(&b.identifier()).copied());
    let msg: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
    let channel = msg["channel"].as_str().unwrap_or("").to_string();
    let args = msg["args"].as_array().cloned().unwrap_or_default();
    let key = view.and_then(|v| trust_keys().lock().unwrap_or_else(|e| e.into_inner()).get(&v).cloned());
    let proven = matches!((&key, msg["trust"].as_str()), (Some(k), Some(t)) if k == t);
    let main_frame = frame.as_deref().is_some_and(|f| f.is_main() != 0);
    let is_trusted = main_frame && (proven || trusted(frame));
    match view {
        Some(view) => crate::post(move || crate::emit(Event::Ipc { view, kind, channel, args, trusted: is_trusted, main_frame, token })),
        // Not one of ours (a DevTools page, a popup in flight).
        None => reply(token, Err("unknown sender".into())),
    }
}

thread_local! {
    /// Invokes that came as process messages: token -> (the frame that
    /// asked, its call id). Answered on the UI thread, where they arrive.
    static TO_FRAMES: std::cell::RefCell<HashMap<u64, (Frame, i32)>> = std::cell::RefCell::new(HashMap::new());
}

/// A page's IPC call as a process message (crate::cef_app `__nsNative`).
/// True when the message was one.
pub(crate) fn from_renderer(browser: Option<&mut Browser>, frame: Option<&mut Frame>, message: Option<&mut ProcessMessage>) -> bool {
    let Some(msg) = message else { return false };
    if CefString::from(&msg.name()).to_string() != crate::cef_app::IPC_MESSAGE {
        return false;
    }
    let Some(list) = msg.argument_list() else { return true };
    let kind = ipc_kind(&CefString::from(&list.string(0)).to_string());
    let body = CefString::from(&list.string(1)).to_string();
    let id = list.int(2);
    let token = NEXT_TOKEN.fetch_add(1, Ordering::Relaxed);
    if kind != IpcKind::Send {
        if let Some(f) = frame.as_deref() {
            TO_FRAMES.with(|m| m.borrow_mut().insert(token, (f.clone(), id)));
        }
    }
    dispatch(browser, frame, kind, body.as_bytes(), token);
    true
}

/// Serve the scheme in `ctx` (every profile's request context needs it).
pub(crate) fn register_on(ctx: Option<RequestContext>) {
    if let Some(ctx) = ctx {
        let mut f = Pages::new();
        ctx.register_scheme_handler_factory(Some(&CefString::from(crate::SCHEME)), Some(&CefString::from("app")), Some(&mut f));
        let mut f = Pages::new();
        ctx.register_scheme_handler_factory(Some(&CefString::from(crate::IPC_SCHEME)), Some(&CefString::from("ipc")), Some(&mut f));
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn trust_keys_are_long_and_unrepeated() {
        let (a, b) = (super::new_trust_key(), super::new_trust_key());
        assert_eq!(a.len(), 32);
        assert!(a.bytes().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }
}

/// The engine's browser id of `view`, once its browser exists. Chromium
/// numbers tabs in the same order it creates browsers, so this lines our
/// views up with the tab ids extensions see (features/extensions/live.rs).
pub fn browser_id(view: ViewId) -> Option<i32> {
    browser_views().lock().unwrap_or_else(|e| e.into_inner()).iter().find(|(_, v)| **v == view).map(|(b, _)| *b)
}
