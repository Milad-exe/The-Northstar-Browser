//! Preload scripts, run unmodified on top of the `require('electron')` shim.

use crate::assets;

const SHIM: &str = include_str!("../assets/bridge.js");

/// Which preload a surface gets — mirrors features/tabs/preload-for-page.js
/// plus the per-overlay preloads.
pub fn preload_for_page(url: &str) -> &'static str {
    if url.contains("/renderer/Settings/") {
        "settings-preload.js"
    } else {
        "preload.js"
    }
}

fn wrap(name: &str) -> String {
    let path = assets::root().join("preload").join(name);
    let src = match std::fs::read_to_string(&path) {
        Ok(s) => s,
        Err(e) => {
            log::error!("bridge: cannot read preload {}: {e}", path.display());
            return String::new();
        }
    };
    // Internal pages are served over the app origin rather than file://; the
    // trust decision itself is still the host's (ipc-guard:is-internal).
    let src = src.replace(
        "location.protocol === 'file:'",
        "(location.protocol === 'file:' || location.origin === 'northstar://app')",
    );
    format!(
        "(function(require, process, __dirname){{\ntry {{\n{src}\n}} catch (e) {{ console.error('[preload {name}]', e); }}\n}})(window.__nsBridge.require, window.__nsBridge.process, '/preload');"
    )
}

/// The script a surface runs before its page: the shim, then its preload.
/// (The engine moves and resizes frameless windows from the chrome's
/// `-webkit-app-region` areas itself, so the chrome needs no frame script.)
pub fn script(preload: &str) -> String {
    format!("{SHIM}\n;\n{}", wrap(preload))
}
