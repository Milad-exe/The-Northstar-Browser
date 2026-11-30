//! Request contexts: one per profile, an in-memory one per private session.

use super::*;

wrap_request_context_handler! {
    struct CtxReady {
        key: String,
    }

    impl RequestContextHandler {
        fn on_request_context_initialized(&self, ctx: Option<&mut RequestContext>) {
            if let Some(c) = ctx {
                crate::spell::apply(c);
                if !self.key.starts_with('\u{0}') {
                    crate::page::apply_site_permissions(c);
                }
            }
            let waiting = CONTEXTS.with(|c| {
                let mut c = c.borrow_mut();
                match c.get_mut(&self.key) {
                    Some(x) => {
                        x.ready = true;
                        Some(std::mem::take(&mut x.waiting))
                    }
                    None => None,
                }
            });
            match waiting {
                Some(ids) => {
                    for id in ids {
                        build(id);
                    }
                }
                None => READY_EARLY.with(|r| r.borrow_mut().push(self.key.clone())),
            }
        }
    }
}

/// The context for a profile: (its key, the context, whether it is ready).
/// `None` = the global context, ready once the engine is.
/// Named profile `name`'s context, made (on disk) if no view has used it yet.
pub(crate) fn profile_context(name: &str) -> Option<RequestContext> {
    context_for(Some(name), false).map(|(_, c, _)| c)
}

pub(super) fn context_for(profile: Option<&str>, private: bool) -> Option<(String, RequestContext, bool)> {
    // Private views get an in-memory context (an empty cache path): one per
    // private session name, or one shared by the rest. It goes when the
    // browser quits, or when its session is forgotten.
    let key = match (private, profile) {
        (true, Some(p)) => private_key(p),
        (true, None) => "\u{0}private".to_string(),
        (false, p) => p?.to_string(),
    };
    if let Some(c) = CONTEXTS.with(|c| c.borrow().get(&key).map(|x| (x.ctx.clone(), x.ready))) {
        return Some((key, c.0, c.1));
    }
    let settings = if private {
        RequestContextSettings::default()
    } else {
        RequestContextSettings { cache_path: s(&profile_dir(&key).to_string_lossy()), persist_session_cookies: 1, ..Default::default() }
    };
    let mut handler = CtxReady::new(key.clone());
    let ctx = request_context_create_context(Some(&settings), Some(&mut handler))?;
    crate::scheme::register_on(Some(ctx.clone()));
    let early = READY_EARLY.with(|r| {
        let mut r = r.borrow_mut();
        let hit = r.contains(&key);
        r.retain(|k| *k != key);
        hit
    });
    CONTEXTS.with(|m| m.borrow_mut().insert(key.clone(), Ctx { ctx: ctx.clone(), ready: early, waiting: Vec::new() }));
    Some((key, ctx, early))
}

/// The folder named profile `name` keeps its data in.
pub fn profile_dir(name: &str) -> std::path::PathBuf {
    let safe: String = name.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect();
    crate::cef_app::shared().data_dir.join("engine").join(safe)
}

/// Named profile `name` is going away: drop the shell's hold on its context
/// so nothing new opens on it, and the engine can let go of its files once
/// its last view closes. Returns its folder, for the caller to delete.
pub fn forget_profile(name: &str) -> std::path::PathBuf {
    if CONTEXTS.with(|c| c.borrow_mut().remove(name)).is_some() {
        log::debug!("engine: profile {name} forgotten");
    }
    profile_dir(name)
}

fn private_key(name: &str) -> String {
    format!("\u{0}private:{name}")
}

/// A private session is over (its tab closed): drop its context and wipe
/// its cookies now. Views still on it keep it until they close; nothing new
/// can reach it.
pub fn forget_private(name: &str) {
    let Some(c) = CONTEXTS.with(|c| c.borrow_mut().remove(&private_key(name))) else { return };
    if c.ready {
        match c.ctx.cookie_manager(None) {
            Some(m) => {
                m.delete_cookies(None, None, None);
            }
            None => log::warn!("engine: no cookie manager to wipe private session {name}"),
        }
    }
    log::debug!("engine: private session {name} forgotten");
}

/// How many named private sessions are alive.
pub fn private_sessions() -> usize {
    CONTEXTS.with(|c| c.borrow().keys().filter(|k| k.starts_with("\u{0}private:")).count())
}

/// Run `f` on every profile's (and the private) request context.
pub(crate) fn each_context(f: impl Fn(&RequestContext)) {
    each_context_private(|c, _| f(c));
}

/// …told whether it is a private one.
pub(crate) fn each_context_private(f: impl Fn(&RequestContext, bool)) {
    let all: Vec<(RequestContext, bool)> = CONTEXTS.with(|c| c.borrow().iter().map(|(k, x)| (x.ctx.clone(), k.starts_with('\u{0}'))).collect());
    for (c, private) in &all {
        f(c, *private);
    }
}
