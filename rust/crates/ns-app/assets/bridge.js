// Northstar native bridge.
//
// The chrome UI and every overlay page were written against Electron preloads
// (`require('electron')` → contextBridge + ipcRenderer). Rather than rewrite 27
// preloads, the native shell runs each one UNMODIFIED inside a function that is
// handed this shim as its `require`. The shim speaks to the Rust host over the
// `nsipc` custom protocol:
//   send       → async POST, no reply awaited
//   invoke     → async POST, JSON reply (or {__error})
//   sendSync   → synchronous XHR (blocks only this renderer; the host answers
//                on its UI thread)
//   on/once    → host pushes events with window.__nsEmit(channel, ...args)
(function () {
  if (window.__nsBridge) return;
  const IPC = 'nsipc://ipc/';
  const listeners = new Map();
  // Filled in by the engine, for an internal page only: it proves the page to
  // the host before the host has seen the document commit.
  const TRUST = '__NS_TRUST__';

  function encode(channel, args) {
    const msg = { channel, args: Array.from(args) };
    if (TRUST) msg.trust = TRUST;
    return JSON.stringify(msg);
  }
  // Send and invoke go as process messages (`__nsNative`, put here by the
  // engine): a site's Content Security Policy blocks a fetch to nsipc://
  // (connect-src / default-src) but not those. An answer comes back to
  // __nsReply. The fetch stays as the fallback where there is no native door.
  const native = typeof window.__nsNative === 'function' ? window.__nsNative : null;
  const answers = new Map();
  let nextCall = 1;
  if (native) {
    Object.defineProperty(window, '__nsReply', {
      value(id, text) {
        const done = answers.get(id);
        if (!done) return;
        answers.delete(id);
        done(text);
      },
    });
  }
  function post(kind, channel, args) {
    const body = encode(channel, args);
    if (native) {
      if (kind === 'send') {
        native('send', body, 0);
        return Promise.resolve({ text: () => Promise.resolve('') });
      }
      const id = nextCall++;
      return new Promise((resolve) => {
        answers.set(id, (text) => resolve({ text: () => Promise.resolve(text) }));
        native(kind, body, id);
      });
    }
    return fetch(IPC + kind, { method: 'POST', body, headers: { 'Content-Type': 'text/plain' } });
  }
  async function unwrap(res) {
    const text = await res.text();
    const msg = text ? JSON.parse(text) : { value: undefined };
    if (msg.__error) throw new Error(msg.__error);
    return msg.value;
  }

  const ipcRenderer = {
    send(channel, ...args) { post('send', channel, args).catch((e) => console.error('[bridge] send', channel, e)); },
    invoke(channel, ...args) { return post('invoke', channel, args).then(unwrap); },
    sendSync(channel, ...args) {
      const xhr = new XMLHttpRequest();
      xhr.open('POST', IPC + 'sync', false);
      xhr.setRequestHeader('Content-Type', 'text/plain');
      xhr.send(encode(channel, args));
      if (!xhr.responseText) return undefined;
      const msg = JSON.parse(xhr.responseText);
      if (msg.__error) throw new Error(msg.__error);
      return msg.value;
    },
    on(channel, fn) {
      if (!listeners.has(channel)) listeners.set(channel, new Set());
      listeners.get(channel).add(fn);
      return ipcRenderer;
    },
    once(channel, fn) {
      const wrap = (...a) => { ipcRenderer.removeListener(channel, wrap); fn(...a); };
      return ipcRenderer.on(channel, wrap);
    },
    removeListener(channel, fn) { const s = listeners.get(channel); if (s) s.delete(fn); return ipcRenderer; },
    off(channel, fn) { return ipcRenderer.removeListener(channel, fn); },
    removeAllListeners(channel) { if (channel) listeners.delete(channel); else listeners.clear(); return ipcRenderer; },
    postMessage(channel, message) { ipcRenderer.send(channel, message); },
  };

  // Host → page events. The fake IpcRendererEvent carries `sender` so code that
  // reads e.sender doesn't throw.
  window.__nsEmit = function (channel, ...args) {
    const set = listeners.get(channel);
    if (!set) return;
    const evt = { sender: ipcRenderer, senderId: 0, ports: [] };
    for (const fn of Array.from(set)) {
      try { fn(evt, ...args); } catch (e) { console.error('[bridge] listener', channel, e); }
    }
  };

  const contextBridge = {
    exposeInMainWorld(name, api) {
      try { Object.defineProperty(window, name, { value: api, configurable: true, writable: false }); }
      catch (e) { window[name] = api; }
    },
  };
  const webUtils = { getPathForFile: (f) => (f && f.path) || '' };

  const electron = { contextBridge, ipcRenderer, webUtils };
  // Reported as a pre-Mica build: the native window paints a solid shell, so
  // the translucent [data-vibrancy] styling must stay off.
  const os = { release: () => '10.0.19045', platform: () => 'win32', homedir: () => '' };
  const pathMod = {
    join: (...p) => p.join('/').replace(/\/+/g, '/'),
    dirname: (p) => p.replace(/\/[^/]*$/, ''),
    basename: (p) => p.replace(/^.*[\\/]/, ''),
  };
  function shimRequire(name) {
    if (name === 'electron') return electron;
    if (name === 'os') return os;
    if (name === 'path') return pathMod;
    // The chrome's extension toolbar (assets/browser-action.js).
    if (/electron-chrome-extensions[\/]dist[\/]cjs[\/]browser-action\.js$/.test(name)) return { injectBrowserAction: () => __nsInjectBrowserAction(ipcRenderer) };
    throw new Error('[bridge] module not available in the native shell: ' + name);
  }
  const shimProcess = {
    platform: 'win32',
    env: {},
    versions: { chrome: (navigator.userAgent.match(/Chrome\/([\d.]+)/) || [])[1] || '', electron: '' },
    argv: [],
    contextIsolated: true,
  };

  window.__nsBridge = { require: shimRequire, process: shimProcess, ipcRenderer };

  // Whether the page is making sound, for the tab's speaker icon and the
  // mini player (the engine reports no such state): a media element playing
  // with sound, or a running Web Audio context. Sent on change only.
  (function () {
    let last = false;
    const contexts = new Set();
    function mediaPlaying() {
      for (const m of document.querySelectorAll('audio, video')) {
        if (!m.paused && !m.ended && !m.muted && m.volume > 0) return true;
      }
      return false;
    }
    function check() {
      let now = mediaPlaying();
      if (!now) for (const c of contexts) if (c.state === 'running') { now = true; break; }
      if (now === last) return;
      last = now;
      try { ipcRenderer.send('__ns:audible', now); } catch (e) {}
    }
    const soon = () => setTimeout(check, 0);
    for (const ev of ['play', 'playing', 'pause', 'ended', 'emptied', 'volumechange']) {
      document.addEventListener(ev, soon, true);
    }
    for (const name of ['AudioContext', 'webkitAudioContext']) {
      const Real = window[name];
      if (typeof Real !== 'function') continue;
      window[name] = new Proxy(Real, {
        construct(target, args, newTarget) {
          const c = Reflect.construct(target, args, newTarget);
          contexts.add(c);
          c.addEventListener('statechange', () => {
            if (c.state === 'closed') contexts.delete(c);
            check();
          });
          soon();
          return c;
        },
      });
    }
    window.addEventListener('pagehide', () => { if (last) { last = false; try { ipcRenderer.send('__ns:audible', false); } catch (e) {} } });
  })();
})();
