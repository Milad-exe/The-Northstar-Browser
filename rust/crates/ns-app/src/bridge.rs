//! Preload scripts, run unmodified on top of the `require('electron')` shim.

use crate::assets;

const SHIM: &str = include_str!("../assets/bridge.js");
const CHROME_FRAME: &str = include_str!("../assets/chrome-frame.js");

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
        "(location.protocol === 'file:' || location.origin === 'http://northstar.localhost')",
    );
    format!(
        "(function(require, process, __dirname){{\ntry {{\n{src}\n}} catch (e) {{ console.error('[preload {name}]', e); }}\n}})(window.__nsBridge.require, window.__nsBridge.process, '/preload');"
    )
}

/// Init scripts for a surface, in order.
pub fn scripts(preload: &str, chrome: bool) -> Vec<String> {
    let mut v = vec![SHIM.to_string(), wrap(preload)];
    if chrome {
        v.push(CHROME_FRAME.to_string());
    }
    v
}
