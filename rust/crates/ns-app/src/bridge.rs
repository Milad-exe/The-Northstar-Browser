//! Preload scripts, run unmodified on top of the `require('electron')` shim.

use crate::assets;

/// The shim, after the chrome's extension toolbar it hands out
/// (assets/browser-action.js).
const SHIM: &str = concat!(include_str!("../assets/browser-action.js"), "\n;\n", include_str!("../assets/bridge.js"));

/// Which preload a surface gets — mirrors features/tabs/preload-for-page.js
/// plus the per-overlay preloads.
pub fn preload_for_page(url: &str) -> &'static str {
    // Only Northstar's own Settings page: a substring match handed the
    // privileged preload to any site whose path held `/renderer/Settings/`.
    if url.starts_with(&assets::url("renderer/Settings/")) {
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
    format!("{FRAME_HEAD}\n{}\n;\n{FRAME_AUDIO}\n;\n{NOTIFY}\n{FRAME_TAIL}", body.join("\n;\n"))
}

/// Web notifications as Northstar's own (features/notify.rs), not the
/// engine's card: `Notification` and a service worker registration's
/// `showNotification` / `getNotifications` hand the notification to the shell,
/// which shows it as the system's and reports back show / click / close /
/// error. Permission stays the engine's (`Notification.permission`,
/// `requestPermission` run through the site's stored decision and the
/// permission prompt); the shell checks it again before showing anything.
/// A same-site subframe (about:blank ones included) uses its top page's; any
/// other subframe is denied, as the engine denies a cross-origin frame.
const NOTIFY: &str = r#"(function () {
    if (bridge && !/^(https?|file):$/.test(location.protocol)) return;
    // The engine adds `Notification` only after the document is in, which is
    // after this runs: take it over then — at the latest when the parser
    // first inserts a node, a microtask checkpoint before any page script.
    let done = false;
    const go = () => { if (!done && typeof window.Notification === 'function') { done = true; install(window.Notification); } return done; };
    if (go()) return;
    queueMicrotask(go);
    let mo = null;
    try { mo = new MutationObserver(() => { if (go()) mo.disconnect(); }); mo.observe(document, { childList: true, subtree: true }); } catch (e) { console.error('[notify]', e); }
    document.addEventListener('DOMContentLoaded', () => { go(); if (mo) mo.disconnect(); }, { once: true });
    function install(Real) {
      const define = (o, k, v) => { try { Object.defineProperty(o, k, { value: v, configurable: true, writable: true }); } catch (e) { console.error('[notify]', e); } };
      const reg = window.ServiceWorkerRegistration && window.ServiceWorkerRegistration.prototype;
      if (!bridge) {
        let top = null;
        try { top = (window.top !== window && window.top.__nsNotify) || null; } catch (e) { top = null; }
        if (top) {
          define(window, 'Notification', top.Notification);
          if (reg) {
            define(reg, 'showNotification', function (title, options) { return top.show(this, arguments.length, title, options); });
            define(reg, 'getNotifications', function (filter) { return top.list(this, filter); });
          }
          return;
        }
      }
      const TYPES = ['show', 'click', 'close', 'error'];
      const FIELDS = ['title', 'body', 'icon', 'tag', 'data', 'silent', 'requireInteraction', 'dir', 'lang', 'badge', 'image', 'renotify', 'timestamp', 'actions', 'vibrate'];
      const pid = Math.random().toString(36).slice(2) + Date.now().toString(36);
      const state = new WeakMap();
      const live = new Map();
      const persistent = new Map();
      let seq = 0;
      let adopt = null;
      const permission = () => (bridge ? Real.permission : 'denied');
      const absolute = (u) => { if (u === undefined || u === null || u === '') return ''; try { return new URL(String(u), document.baseURI).href; } catch (e) { return ''; } };
      function normalize(title, o, isPersistent) {
        o = o || {};
        const actions = Array.from(o.actions || []).map((a) => ({ action: String(a.action), title: String(a.title), icon: absolute(a.icon) }));
        if (actions.length && !isPersistent) throw new TypeError("Failed to construct 'Notification': Actions are only supported for persistent notifications shown using ServiceWorkerRegistration.showNotification().");
        if (o.renotify && !o.tag) throw new TypeError('Notifications which set the renotify flag must specify a non-empty tag.');
        return {
          title: String(title), body: o.body === undefined ? '' : String(o.body), icon: absolute(o.icon), tag: o.tag === undefined ? '' : String(o.tag),
          data: o.data === undefined ? null : structuredClone(o.data), silent: o.silent === undefined || o.silent === null ? null : !!o.silent,
          requireInteraction: !!o.requireInteraction, dir: o.dir || 'auto', lang: o.lang === undefined ? '' : String(o.lang),
          badge: absolute(o.badge), image: absolute(o.image), renotify: !!o.renotify, timestamp: typeof o.timestamp === 'number' ? o.timestamp : Date.now(),
          actions: Object.freeze(actions), vibrate: Object.freeze([].concat(o.vibrate === undefined ? [] : o.vibrate).map(Number)),
        };
      }
      function fire(n, type) {
        const s = state.get(n);
        if (!s || s.done) return;
        if (type === 'close' || type === 'error') { s.done = true; live.delete(s.id); }
        n.dispatchEvent(new Event(type));
      }
      function payload(s) {
        const o = s.o;
        return { id: s.id, title: o.title, body: o.body, icon: o.icon, tag: o.tag, silent: o.silent === true, requireInteraction: o.requireInteraction, persistent: s.persistent };
      }
      function post(n) {
        const s = state.get(n);
        if (s.closing) return;
        if (permission() !== 'granted') { fire(n, 'error'); return; }
        // The same tag replaces the one before, which gets no event (as the spec has it).
        if (s.o.tag) for (const [id, m] of live) if (state.get(m).o.tag === s.o.tag) live.delete(id);
        live.set(s.id, n);
        s.sent = true;
        ipcRenderer.send('__ns:notify', payload(s));
      }
      class Notification extends EventTarget {
        constructor(title, options) {
          if (arguments.length < 1) throw new TypeError("Failed to construct 'Notification': 1 argument required, but only 0 present.");
          super();
          const s = adopt || { id: pid + '.' + ++seq, o: normalize(title, options, false), persistent: false };
          s.on = {};
          state.set(this, s);
          for (const t of TYPES) this.addEventListener(t, (e) => { const h = s.on[t]; if (typeof h === 'function') h.call(this, e); });
          if (!adopt) setTimeout(() => post(this), 0);
        }
        close() {
          const s = state.get(this);
          if (!s || s.closing || s.done) return;
          s.closing = true;
          if (s.persistent) { persistent.delete(s.id); ipcRenderer.send('__ns:notify-close', s.id); return; }
          if (s.sent) ipcRenderer.send('__ns:notify-close', s.id);
          setTimeout(() => fire(this, 'close'), 0);
        }
        static get permission() { return permission(); }
        static requestPermission(callback) {
          if (!bridge) { const p = Promise.resolve('denied'); if (typeof callback === 'function') p.then(callback); return p; }
          return Real.requestPermission.apply(Real, arguments);
        }
        static get maxActions() { return Real.maxActions; }
      }
      for (const f of FIELDS) Object.defineProperty(Notification.prototype, f, { get() { const s = state.get(this); return s ? s.o[f] : undefined; }, configurable: true, enumerable: true });
      for (const t of TYPES) {
        Object.defineProperty(Notification.prototype, 'on' + t, {
          get() { const s = state.get(this); return (s && s.on[t]) || null; },
          set(f) { const s = state.get(this); if (s) s.on[t] = typeof f === 'function' ? f : null; },
          configurable: true, enumerable: true,
        });
      }
      function show(registration, count, title, options) {
        try {
          if (count < 1) throw new TypeError("Failed to execute 'showNotification' on 'ServiceWorkerRegistration': 1 argument required, but only 0 present.");
          if (permission() !== 'granted') throw new TypeError("Failed to execute 'showNotification' on 'ServiceWorkerRegistration': No notification permission has been granted for this origin.");
          if (!registration.active) throw new TypeError("Failed to execute 'showNotification' on 'ServiceWorkerRegistration': No active registration available on the ServiceWorkerRegistration.");
          const s = { id: pid + '.' + ++seq, o: normalize(title, options, true), persistent: true, scope: registration.scope };
          if (s.o.tag) for (const [id, r] of persistent) if (r.scope === s.scope && r.o.tag === s.o.tag) persistent.delete(id);
          persistent.set(s.id, s);
          ipcRenderer.send('__ns:notify', payload(s));
          return Promise.resolve();
        } catch (e) { return Promise.reject(e); }
      }
      function list(registration, filter) {
        const tag = filter && filter.tag ? String(filter.tag) : '';
        const out = [];
        for (const s of persistent.values()) {
          if (s.scope !== registration.scope || (tag && s.o.tag !== tag)) continue;
          adopt = Object.assign({}, s, { closing: false, done: false });
          try { out.push(new Notification(s.o.title)); } finally { adopt = null; }
        }
        return Promise.resolve(out);
      }
      if (bridge) {
        ipcRenderer.on('__ns:notification', (e, id, type) => {
          if (persistent.has(id)) { if (type === 'close' || type === 'error') persistent.delete(id); return; }
          const n = live.get(id);
          if (n) fire(n, type);
        });
        // A new document: the last one's notifications go with it.
        ipcRenderer.send('__ns:notify-reset');
        // A same-site frame reached before its own script has taken over
        // (an about:blank one, the moment it is added) gets this page's.
        const adoptFrame = (win) => {
          try {
            if (!win || win === window || win.Notification === Notification) return;
            define(win, 'Notification', Notification);
            const r = win.ServiceWorkerRegistration && win.ServiceWorkerRegistration.prototype;
            if (r) {
              define(r, 'showNotification', function (title, options) { return show(this, arguments.length, title, options); });
              define(r, 'getNotifications', function (filter) { return list(this, filter); });
            }
          } catch (e) { /* a cross-origin frame: its own script denies it */ }
        };
        for (const C of [window.HTMLIFrameElement, window.HTMLFrameElement, window.HTMLObjectElement]) {
          if (!C) continue;
          for (const prop of ['contentWindow', 'contentDocument']) {
            const d = Object.getOwnPropertyDescriptor(C.prototype, prop);
            if (!d || !d.get) continue;
            const get = d.get;
            Object.defineProperty(C.prototype, prop, Object.assign({}, d, { get() { const v = get.call(this); adoptFrame(prop === 'contentWindow' ? v : v && v.defaultView); return v; } }));
          }
        }
        define(window, '__nsNotify', Object.freeze({ Notification, show, list }));
      }
      define(window, 'Notification', Notification);
      if (reg) {
        define(reg, 'showNotification', function (title, options) { return show(this, arguments.length, title, options); });
        define(reg, 'getNotifications', function (filter) { return list(this, filter); });
      }
    }
  })();"#;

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
  // A frame without the bridge reaches the host for its two channels the
  // same way the bridge does: a process message (__nsNative), which a site's
  // CSP cannot block; a fetch where there is none.
  const native = typeof window.__nsNative === 'function' ? window.__nsNative : null;
  const answers = new Map();
  let nextCall = 1;
  if (native && !bridge) {
    Object.defineProperty(window, '__nsReply', { value(id, text) { const done = answers.get(id); if (done) { answers.delete(id); done(text); } } });
  }
  const call = (kind, channel, args) => {
    const body = JSON.stringify({ channel, args });
    if (native && !bridge) {
      if (kind === 'send') { native('send', body, 0); return Promise.resolve(''); }
      const id = nextCall++;
      return new Promise((resolve) => { answers.set(id, resolve); native(kind, body, id); });
    }
    return fetch('nsipc://ipc/' + kind, { method: 'POST', body, headers: { 'Content-Type': 'text/plain' } }).then((r) => r.text());
  };
  const ipcRenderer = bridge ? bridge.ipcRenderer : {
    invoke(channel, ...args) {
      if (channel !== 'cosmetic-filter-state') return Promise.reject(new Error('not available in a frame: ' + channel));
      return call('invoke', channel, args).then((t) => { const m = t ? JSON.parse(t) : {}; if (m.__error) throw new Error(m.__error); return m.value; });
    },
    on() { return ipcRenderer; },
    send(channel, ...args) {
      if (channel !== '__ns:audible') return;
      call('send', channel, args).catch(() => {});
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
