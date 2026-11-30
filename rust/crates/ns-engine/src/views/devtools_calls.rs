//! DevTools: showing it, and protocol calls whose results come back as
//! Event::EvalResult.

use super::*;

pub fn dev_tools(id: ViewId) {
    let Some(b) = browser_of(id) else { return };
    // In a window of the app's own (devtools.rs), not Chromium's frame.
    #[cfg(windows)]
    crate::devtools::show(&b);
    #[cfg(not(windows))]
    if let Some(h) = b.host() {
        h.show_dev_tools(Some(&WindowInfo::default()), None, None, None);
    }
}

pub fn close_dev_tools(id: ViewId) {
    if let Some(h) = browser_of(id).and_then(|b| b.host()) {
        h.close_dev_tools();
    }
}

/// Send a DevTools-protocol command; its result comes back as
/// [`Event::EvalResult`] with `request`.
pub fn devtools_method(id: ViewId, method: &str, params: Value, request: u64) -> bool {
    send_devtools(id, method, params, request, false)
}

/// Evaluate `js` in the page and get its (JSON) value back as
/// [`Event::EvalResult`] with `request`. Promises are awaited.
pub fn eval_with_result(id: ViewId, js: &str, request: u64) -> bool {
    send_devtools(id, "Runtime.evaluate", json!({"expression": js, "returnByValue": true, "awaitPromise": true}), request, true)
}

/// A DevTools call of the engine's own (`request` carries
/// [`crate::watchdog::PING_BIT`]); only sent once the browser exists.
pub(crate) fn devtools_internal(id: ViewId, method: &str, params: Value, request: u64) {
    if let Some(host) = browser_of(id).and_then(|b| b.host()) {
        send_now(&host, id, None, method, params, request, false);
    }
}

/// A DevTools call into a session attached through this view's own
/// (`Target.attachToTarget` with `flatten`): another target, such as an
/// extension's service worker or a page no view shows. Only once the
/// view's browser exists (a session needs an earlier call anyway).
pub fn devtools_session_method(id: ViewId, session: &str, method: &str, params: Value, request: u64) -> bool {
    match browser_of(id).and_then(|b| b.host()) {
        Some(host) => send_now(&host, id, Some(session), method, params, request, false),
        None => false,
    }
}

/// Send now, or once the view's browser exists. False when the view is gone.
pub(super) fn send_devtools(id: ViewId, method: &str, params: Value, request: u64, is_eval: bool) -> bool {
    match browser_of(id).and_then(|b| b.host()) {
        Some(host) => send_now(&host, id, None, method, params, request, is_eval),
        None => run_or_queue(id, Queued::Devtools(method.to_string(), params, request, is_eval)),
    }
}

pub(super) fn send_now(host: &BrowserHost, id: ViewId, session: Option<&str>, method: &str, params: Value, request: u64, is_eval: bool) -> bool {
    // One observer per view, registered on first use.
    VIEWS.with(|v| {
        let mut v = v.borrow_mut();
        if let Some(r) = v.get_mut(&id) {
            if r._devtools.is_none() {
                let mut obs = DevtoolsResults::new(id);
                r._devtools = host.add_dev_tools_message_observer(Some(&mut obs));
            }
        }
    });
    let msg_id = NEXT_MSG.with(|n| n.replace(n.get() + 1));
    PENDING.with(|p| p.borrow_mut().insert((id, msg_id), (request, is_eval)));
    let mut msg = json!({"id": msg_id, "method": method, "params": params});
    if let Some(s) = session {
        msg["sessionId"] = json!(s);
    }
    let msg = msg.to_string();
    host.send_dev_tools_message(Some(msg.as_bytes())) != 0
}

wrap_dev_tools_message_observer! {
    struct DevtoolsResults {
        view: ViewId,
    }

    impl DevToolsMessageObserver {
        fn on_dev_tools_message(&self, _browser: Option<&mut Browser>, message: Option<&[u8]>) -> i32 {
            // CEF hands a reply on to `on_dev_tools_method_result` only when the
            // message starts with its id, which a session's reply does not
            // (`{"sessionId":…,"id":…}` order is Chromium's to pick): those are
            // answered here.
            let Some(m) = message.filter(|m| m.windows(11).any(|w| w == b"\"sessionId\"")) else { return 0 };
            let Ok(v) = serde_json::from_slice::<Value>(m) else { return 0 };
            let Some(msg_id) = v["id"].as_i64() else { return 0 };
            let Some((request, _)) = PENDING.with(|p| p.borrow_mut().remove(&(self.view, msg_id as i32))) else { return 1 };
            if let Some(e) = v.get("error") {
                log::debug!("engine: devtools session call {msg_id} failed: {e}");
            }
            crate::emit(Event::EvalResult(request, v.get("result").cloned()));
            1
        }

        fn on_dev_tools_method_result(&self, _browser: Option<&mut Browser>, message_id: i32, success: i32, result: Option<&[u8]>) {
            let Some((request, is_eval)) = PENDING.with(|p| p.borrow_mut().remove(&(self.view, message_id))) else { return };
            if request & crate::watchdog::PING_BIT != 0 {
                crate::watchdog::answered(self.view, request);
                return;
            }
            if success == 0 {
                log::debug!("engine: devtools call {message_id} failed: {}", String::from_utf8_lossy(result.unwrap_or_default()));
            }
            let v: Option<Value> = if success != 0 { result.and_then(|r| serde_json::from_slice(r).ok()) } else { None };
            let v = if is_eval { v.map(|v| v["result"]["value"].clone()) } else { v };
            crate::emit(Event::EvalResult(request, v));
        }
    }
}
