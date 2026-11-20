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
  const IPC = (window.location.protocol === 'https:' ? 'https' : 'http') + '://nsipc.localhost/';
  const listeners = new Map();

  function encode(channel, args) {
    return JSON.stringify({ channel, args: Array.from(args) });
  }
  function post(kind, channel, args) {
    return fetch(IPC + kind, { method: 'POST', body: encode(channel, args), headers: { 'Content-Type': 'text/plain' } });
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
})();
