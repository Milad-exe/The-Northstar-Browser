//! Sign-in requests (HTTP auth from a site or proxy).

use super::*;

/// A site's or proxy's request for a username and password.
#[derive(Clone, Debug)]
pub struct Auth {
    pub view: ViewId,
    /// The origin asking.
    pub url: String,
    pub proxy: bool,
    pub host: String,
    pub port: i32,
    pub realm: String,
    /// `basic`, `digest`, …
    pub scheme: String,
}

/// CEF's auth callback may be used from any thread; it is asked for on the
/// IO thread and answered from the UI thread.
pub(super) struct SendAuth(pub(super) AuthCallback);
// SAFETY: CefAuthCallback is reference-counted thread-safely and its methods
// may be called on any thread (cef_auth_callback.h).
unsafe impl Send for SendAuth {}

thread_local! {
    static AUTHS: RefCell<HashMap<u64, (ViewId, AuthCallback)>> = RefCell::new(HashMap::new());
}

pub(super) fn open_auth(ask: Auth, cb: SendAuth) {
    let id = next_id();
    log::debug!("engine: sign-in {id} asked by {} (proxy {})", ask.url, ask.proxy);
    AUTHS.with(|m| m.borrow_mut().insert(id, (ask.view, cb.0)));
    crate::emit(Event::Auth { id, ask });
}

/// Answer sign-in request `id` with a username and password, or cancel it
/// (`None`: the page then shows the server's own 401 response). False when
/// it was already answered or dropped.
pub fn auth_answer(id: u64, login: Option<(&str, &str)>) -> bool {
    let Some((_, cb)) = AUTHS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    log::debug!("engine: sign-in {id} answered ({})", if login.is_some() { "credentials" } else { "cancel" });
    match login {
        Some((user, pass)) => cb.cont(Some(&s(user)), Some(&s(pass))),
        None => cb.cancel(),
    }
    true
}

/// A page going away or navigating elsewhere: its sign-in requests are
/// cancelled, and their cards go (as Chrome's prompt does).
pub(crate) fn drop_auths(view: ViewId) {
    let gone: Vec<(u64, AuthCallback)> = AUTHS.with(|m| {
        let mut m = m.borrow_mut();
        let ids: Vec<u64> = m.iter().filter(|(_, (v, _))| *v == view).map(|(k, _)| *k).collect();
        ids.into_iter().filter_map(|k| m.remove(&k).map(|(_, cb)| (k, cb))).collect()
    });
    for (id, cb) in gone {
        cb.cancel();
        crate::emit(Event::DialogClosed { view, id });
    }
}

/// Forget HTTP authentication (Basic/Digest) in every profile, as clearing
/// cookies does in Electron (`session.clearAuthCache`).
pub fn clear_auth_credentials() {
    if let Some(g) = request_context_get_global_context() {
        g.clear_http_auth_credentials(None);
    }
    crate::views::each_context(|c| c.clear_http_auth_credentials(None));
}
