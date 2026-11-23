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

/// Preloads of the shell's own pages (assets/), not the Electron build's.
const BUILT_IN_PRELOADS: &[(&str, &str)] = &[("__ns/js-dialog-preload.js", include_str!("../assets/js-dialog-preload.js"))];

fn wrap(name: &str) -> String {
    wrap_in(name, "window.__nsBridge.require, window.__nsBridge.process")
}

/// A preload as a function of `require` and `process` (`with`: the two
/// arguments it is called with).
fn wrap_in(name: &str, with: &str) -> String {
    let src = match BUILT_IN_PRELOADS.iter().find(|(n, _)| *n == name) {
        Some((_, s)) => s.to_string(),
        None => {
            let path = assets::root().join("preload").join(name);
            match std::fs::read_to_string(&path) {
                Ok(s) => s,
                Err(e) => {
                    log::error!("bridge: cannot read preload {}: {e}", path.display());
                    return String::new();
                }
            }
        }
    };
    // Internal pages are served over the app origin rather than file://; the
    // trust decision itself is still the host's (ipc-guard:is-internal).
    let src = src.replace(
        "location.protocol === 'file:'",
        "(location.protocol === 'file:' || location.origin === 'northstar://app')",
    );
    format!(
        "(function(require, process, __dirname){{\ntry {{\n{src}\n}} catch (e) {{ console.error('[preload {name}]', e); }}\n}})({with}, '/preload');"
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

/// The page scripts every frame of a web page runs, cross-origin frames
/// included (the Electron build's session preloads): the browser's JS
/// surface, cosmetic ad hiding and, in private tabs, fingerprint hardening.
/// Each skips the app's own pages itself. The main frame hands them its
/// bridge; a subframe never gets one: its `require('electron')` can only ask
/// for its cosmetic state and report whether it makes sound ([`FRAME_AUDIO`];
/// the two channels the shell takes from a subframe, view.rs).
/// `webFrame.executeJavaScript` code is handed back to the engine, which runs
/// it as the frame's own (past the page's CSP).
pub fn frame_script(private: bool) -> String {
    let mut names = vec!["chrome-spoof.js", "ad-block-cosmetic.js"];
    if private {
        names.push("private-hardening.js");
    }
    let body: Vec<String> = names.iter().map(|n| wrap_in(n, "require, process")).collect();
    format!("{FRAME_HEAD}\n{}\n;\n{FRAME_AUDIO}\n{FRAME_TAIL}", body.join("\n;\n"))
}

/// Whether a subframe is making sound, as bridge.js reports it for the main
/// frame (media in a cross-origin player, a Web Audio game): sent on change,
/// with an id of the frame's own, so the tab is audible while any of its
/// frames is. The main frame, on each new document, tells the shell the
/// last document's frames are gone (view.rs).
const FRAME_AUDIO: &str = r#"(function () {
    if (bridge) { if (/^https?:$/.test(location.protocol)) ipcRenderer.send('__ns:audible-reset'); return; }
    const id = Math.random().toString(36).slice(2) + Date.now().toString(36);
    let last = false;
    const contexts = new Set();
    function check() {
      let now = false;
      for (const m of document.querySelectorAll('audio, video')) {
        if (!m.paused && !m.ended && !m.muted && m.volume > 0) { now = true; break; }
      }
      if (!now) for (const c of contexts) if (c.state === 'running') { now = true; break; }
      if (now === last) return;
      last = now;
      ipcRenderer.send('__ns:audible', now, id);
    }
    const soon = () => setTimeout(check, 0);
    for (const ev of ['play', 'playing', 'pause', 'ended', 'emptied', 'volumechange']) document.addEventListener(ev, soon, true);
    for (const name of ['AudioContext', 'webkitAudioContext']) {
      const Real = window[name];
      if (typeof Real !== 'function') continue;
      window[name] = new Proxy(Real, {
        construct(target, args, newTarget) {
          const c = Reflect.construct(target, args, newTarget);
          contexts.add(c);
          c.addEventListener('statechange', () => { if (c.state === 'closed') contexts.delete(c); check(); });
          soon();
          return c;
        },
      });
    }
    window.addEventListener('pagehide', () => { if (last) { last = false; ipcRenderer.send('__ns:audible', false, id); } });
  })();"#;

/// Opens [`frame_script`]: the `require` and `process` its preloads get.
const FRAME_HEAD: &str = r#";(function () {
  const pending = [];
  const bridge = window.__nsBridge;
  const ipcRenderer = bridge ? bridge.ipcRenderer : {
    invoke(channel, ...args) {
      if (channel !== 'cosmetic-filter-state') return Promise.reject(new Error('not available in a frame: ' + channel));
      return fetch('nsipc://ipc/invoke', { method: 'POST', body: JSON.stringify({ channel, args }), headers: { 'Content-Type': 'text/plain' } })
        .then((r) => r.text())
        .then((t) => { const m = t ? JSON.parse(t) : {}; if (m.__error) throw new Error(m.__error); return m.value; });
    },
    on() { return ipcRenderer; },
    send(channel, ...args) {
      if (channel !== '__ns:audible') return;
      fetch('nsipc://ipc/send', { method: 'POST', body: JSON.stringify({ channel, args }), headers: { 'Content-Type': 'text/plain' } }).catch(() => {});
    },
  };
  const webFrame = { executeJavaScript(code) { pending.push(String(code)); return Promise.resolve(); } };
  const electron = { ipcRenderer, webFrame };
  const require = (name) => { if (name === 'electron') return electron; throw new Error('[frame] module not available: ' + name); };
  const process = bridge ? bridge.process : {
    platform: 'win32', env: {}, argv: [],
    versions: { chrome: (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || '', electron: '' },
  };"#;

/// Closes [`frame_script`]: its value is the code to run as the frame's own.
const FRAME_TAIL: &str = "  return pending.join('\\n;\\n');\n})();";

/// The script a surface runs before its page: the shim, then its preload.
/// (The engine moves and resizes frameless windows from the chrome's
/// `-webkit-app-region` areas itself, so the chrome needs no frame script.)
/// An empty name is the shim alone (an extension's own page).
pub fn script(preload: &str) -> String {
    if preload.is_empty() {
        return SHIM.to_string();
    }
    // A web tab's page may be the extension store (the script checks).
    let store = if preload == "preload.js" { crate::features::extensions::STORE_SCRIPT } else { "" };
    format!("{SHIM}\n;\n{}\n;\n{store}", wrap(preload))
}
