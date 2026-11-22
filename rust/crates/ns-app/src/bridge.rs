//! Preload scripts, run unmodified on top of the `require('electron')` shim.

use crate::assets;

/// The shim, after the chrome's extension toolbar it hands out
/// (assets/browser-action.js).
const SHIM: &str = concat!(include_str!("../assets/browser-action.js"), "\n;\n", include_str!("../assets/bridge.js"));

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

/// For an overlay view: report the box of its card (`selector`, every match
/// that shows) whenever it may have moved, so the engine shows only that.
/// Cards are square in the page; the popup window the OS rounds is the edge.
pub fn card_script(selector: &str) -> String {
    let sel = serde_json::to_string(selector).unwrap_or_else(|_| "\"body\"".into());
    format!(
        r#";(function () {{
  const SEL = {sel};
  const ipc = window.__nsBridge && window.__nsBridge.ipcRenderer;
  if (!ipc) return;
  let timer = 0;
  function measure() {{
    timer = 0;
    let l = Infinity, t = Infinity, r = -Infinity, b = -Infinity;
    for (const e of document.querySelectorAll(SEL)) {{
      const cs = getComputedStyle(e);
      if (cs.display === 'none' || cs.visibility === 'hidden') continue;
      const x = e.getBoundingClientRect();
      if (x.width < 1 || x.height < 1) continue;
      l = Math.min(l, x.left); t = Math.min(t, x.top); r = Math.max(r, x.right); b = Math.max(b, x.bottom);
    }}
    const box = r > l ? {{ x: Math.floor(l), y: Math.floor(t), w: Math.ceil(r) - Math.floor(l), h: Math.ceil(b) - Math.floor(t) }} : {{ x: 0, y: 0, w: 0, h: 0 }};
    try {{ ipc.send('__ns:card', box); }} catch (e) {{ console.error('[card] ' + e); }}
  }}
  function soon() {{ if (!timer) timer = setTimeout(measure, 0); }}
  function start() {{
    // A constructed sheet: the pages' CSP blocks inline <style>, not CSSOM.
    // The page's ground is the card colour, so a gap inside the box (between
    // two menus, around a rounding pixel) reads as card, not as a hole.
    try {{
      const sheet = new CSSStyleSheet();
      sheet.replaceSync('html{{background:var(--surface) !important}}' + SEL.split(',').map(s => s.trim() + '{{border-radius:0 !important}}').join(''));
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
    }} catch (e) {{ console.error('[card] ' + e); }}
    new MutationObserver(soon).observe(document.documentElement, {{ subtree: true, childList: true, attributes: true, characterData: true }});
    if (typeof ResizeObserver === 'function') new ResizeObserver(soon).observe(document.documentElement);
    for (const ev of ['resize', 'load', 'focus', 'pageshow']) window.addEventListener(ev, soon);
    for (const ev of ['transitionend', 'animationend', 'scroll']) document.addEventListener(ev, soon, true);
    soon();
  }}
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, {{ once: true }});
  else start();
}})();"#
    )
}

/// A tab's script: its preload, then the page scripts every web page runs
/// (the Electron build's session preloads): the browser's JS surface, cosmetic
/// ad hiding and, in private tabs, fingerprint hardening. Each skips the
/// app's own pages itself.
pub fn tab_script(preload: &str, private: bool) -> String {
    let mut s = script(preload);
    let mut extra = vec!["chrome-spoof.js", "ad-block-cosmetic.js"];
    if private {
        extra.push("private-hardening.js");
    }
    for name in extra {
        s.push_str("\n;\n");
        s.push_str(&wrap(name));
    }
    s
}

/// The script a surface runs before its page: the shim, then its preload.
/// (The engine moves and resizes frameless windows from the chrome's
/// `-webkit-app-region` areas itself, so the chrome needs no frame script.)
/// An empty name is the shim alone (an extension's own page).
pub fn script(preload: &str) -> String {
    if preload.is_empty() {
        return SHIM.to_string();
    }
    format!("{SHIM}\n;\n{}", wrap(preload))
}
