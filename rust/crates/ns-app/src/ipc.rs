//! IPC calls and the identities of the views that make them.
//!
//! Pages reach the host at `nsipc://ipc/{send,invoke,sync}` (see
//! assets/bridge.js). The engine hands each request to the loop as an event
//! (view.rs makes it a [`crate::event::UserEvent::Ipc`]); its response stays
//! open until the loop answers. A synchronous XHR only blocks the calling
//! renderer, so answering on a later loop turn is safe.

use serde_json::{json, Value};

/// Which surface a view is; every engine event is tagged with its sender's.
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
    /// The request came from a frame showing an internal page. Web content
    /// can reach the scheme too, but cannot make its own frame internal —
    /// the native counterpart of features/ipc-guard.js.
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

/// Answer an open request.
pub fn finish(token: u64, reply: Reply) {
    ns_engine::reply(token, reply);
}

/// An open IPC request (the engine's token for it).
#[derive(Debug)]
pub struct Responder(pub u64);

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
