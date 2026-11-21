//! The `nsipc` transport and the identities of the views that use it.
//!
//! Pages reach the host at `http://nsipc.localhost/{send,invoke,sync}` (see
//! assets/bridge.js). The protocol handler runs on the UI thread but cannot
//! borrow the app, so it forwards each call to the event loop as a
//! [`UserEvent::Ipc`] carrying the responder; the loop answers once handled.
//! A synchronous XHR only blocks the calling renderer, so deferring the reply
//! to the next loop turn is safe.

use std::{borrow::Cow, sync::Mutex};

use serde_json::{json, Value};
use tao::event_loop::EventLoopProxy;
use wry::{
    http::{Request, Response},
    RequestAsyncResponder,
};

use crate::{assets, event::UserEvent};

/// Which surface a webview is. Encoded into the wry webview id so every
/// callback (and every IPC request) knows its sender without a lookup.
#[derive(Clone, Debug, PartialEq, Eq, Hash)]
pub enum ViewKey {
    Chrome(u32),
    Tab(u32, u32),
    Overlay(u32, String),
}

impl ViewKey {
    pub fn encode(&self) -> String {
        match self {
            ViewKey::Chrome(w) => format!("c:{w}"),
            ViewKey::Tab(w, t) => format!("t:{w}:{t}"),
            ViewKey::Overlay(w, n) => format!("o:{w}:{n}"),
        }
    }
    pub fn decode(s: &str) -> Option<ViewKey> {
        let mut it = s.splitn(3, ':');
        let kind = it.next()?;
        let w: u32 = it.next()?.parse().ok()?;
        match kind {
            "c" => Some(ViewKey::Chrome(w)),
            "t" => Some(ViewKey::Tab(w, it.next()?.parse().ok()?)),
            "o" => Some(ViewKey::Overlay(w, it.next()?.to_string())),
            _ => None,
        }
    }
    pub fn window(&self) -> u32 {
        match self {
            ViewKey::Chrome(w) | ViewKey::Tab(w, _) | ViewKey::Overlay(w, _) => *w,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Send,
    Invoke,
    Sync,
}

#[derive(Debug)]
pub struct Call {
    pub from: ViewKey,
    pub kind: Kind,
    pub channel: String,
    pub args: Vec<Value>,
    /// The request came from a page on the app origin. Web content can reach
    /// the protocol too, but cannot forge its Origin header — this is the
    /// native counterpart of features/ipc-guard.js.
    pub trusted: bool,
}

impl Call {
    pub fn arg(&self, i: usize) -> &Value {
        self.args.get(i).unwrap_or(&Value::Null)
    }
    pub fn str(&self, i: usize) -> &str {
        self.arg(i).as_str().unwrap_or("")
    }
    /// Tab indices arrive as numbers (sometimes as numeric strings).
    pub fn idx(&self, i: usize) -> Option<u32> {
        match self.arg(i) {
            Value::Number(n) => n.as_f64().filter(|v| *v >= 0.0).map(|v| v as u32),
            Value::String(s) => s.parse().ok(),
            _ => None,
        }
    }
}

pub type Reply = Result<Value, String>;

fn respond_json(status: u16, body: Vec<u8>) -> Response<Cow<'static, [u8]>> {
    Response::builder()
        .status(status)
        .header("Access-Control-Allow-Origin", "*")
        .header("Content-Type", "application/json")
        .body(Cow::Owned(body))
        .unwrap()
}

/// A handler that cannot answer yet returns `deferred(id)`; the page's
/// promise stays open until `App::answer(id, value)` (an async invoke, as
/// Electron's `ipcMain.handle` returning a promise).
const DEFER_KEY: &str = "__nsDeferred";

pub fn deferred(id: u64) -> Reply {
    Ok(json!({ DEFER_KEY: id }))
}

pub fn deferred_id(reply: &Reply) -> Option<u64> {
    let v = reply.as_ref().ok()?;
    v.as_object().filter(|o| o.len() == 1)?.get(DEFER_KEY)?.as_u64()
}

pub fn finish(responder: RequestAsyncResponder, reply: Reply) {
    let body = match reply {
        Ok(v) => json!({ "value": v }),
        Err(e) => json!({ "__error": e }),
    };
    responder.respond(respond_json(200, serde_json::to_vec(&body).unwrap_or_default()));
}

/// The asynchronous `nsipc` protocol handler for one webview.
pub fn handler(
    proxy: EventLoopProxy<UserEvent>,
) -> impl Fn(wry::WebViewId, Request<Vec<u8>>, RequestAsyncResponder) + Send + Sync + 'static {
    let proxy = Mutex::new(proxy);
    move |id, req, responder| {
        let Some(from) = ViewKey::decode(id) else {
            responder.respond(respond_json(400, Vec::new()));
            return;
        };
        let kind = match req.uri().path() {
            "/send" => Kind::Send,
            "/invoke" => Kind::Invoke,
            "/sync" => Kind::Sync,
            _ => {
                responder.respond(respond_json(404, Vec::new()));
                return;
            }
        };
        let trusted = req
            .headers()
            .get("Origin")
            .and_then(|v| v.to_str().ok())
            .map(|o| o == assets::ORIGIN)
            // A synchronous same-thread XHR may omit Origin; fall back to the
            // Referer, which a page cannot forge either.
            .or_else(|| {
                req.headers()
                    .get("Referer")
                    .and_then(|v| v.to_str().ok())
                    .map(assets::is_internal)
            })
            .unwrap_or(false);
        let msg: Value = serde_json::from_slice(req.body()).unwrap_or(Value::Null);
        let channel = msg["channel"].as_str().unwrap_or("").to_string();
        let args = match msg.get("args") {
            Some(Value::Array(a)) => a.clone(),
            _ => Vec::new(),
        };
        let call = Call { from, kind, channel, args, trusted };
        // `send` needs no answer: release the page now.
        let responder = if kind == Kind::Send {
            responder.respond(respond_json(204, Vec::new()));
            None
        } else {
            Some(responder)
        };
        let proxy = proxy.lock().unwrap_or_else(|p| p.into_inner());
        if let Err(e) = proxy.send_event(UserEvent::Ipc(call, responder.map(Responder))) {
            log::error!("ipc: event loop gone: {e}");
        }
    }
}

/// Wrapper so the event enum stays `Debug`.
pub struct Responder(pub RequestAsyncResponder);
impl std::fmt::Debug for Responder {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Responder")
    }
}

/// JS that delivers `channel(...args)` to a page's ipcRenderer listeners.
pub fn emit_script(channel: &str, args: &[Value]) -> String {
    let ch = serde_json::to_string(channel).unwrap_or_default();
    let a = serde_json::to_string(args).unwrap_or_else(|_| "[]".into());
    format!("window.__nsEmit && window.__nsEmit({ch}, ...{a});")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn view_keys_round_trip() {
        for k in [ViewKey::Chrome(1), ViewKey::Tab(2, 17), ViewKey::Overlay(3, "menu".into())] {
            assert_eq!(ViewKey::decode(&k.encode()), Some(k));
        }
        assert_eq!(ViewKey::decode("x:1"), None);
    }
    #[test]
    fn emit_escapes() {
        let s = emit_script("a'b", &[json!("</script>")]);
        assert!(s.contains("\"a'b\""));
    }
}
