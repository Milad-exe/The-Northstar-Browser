'use strict';
/**
 * Page shims — registered on every browsing session as a FRAME preload
 * (features/page-dialogs.js attachSession), so it runs in each web frame's
 * isolated world before the page's scripts. SANDBOXED: require('electron')
 * only (CLAUDE.md invariant 13).
 *
 * 1. alert / confirm / prompt become Northstar's tab-modal card
 *    (features/page-dialogs.js, renderer/PageDialog/) instead of Electron's
 *    native message box (and prompt(), which Electron does not support at
 *    all). The call blocks the page exactly as the real one does: a
 *    synchronous IPC that main answers when the card is.
 * 2. Notification becomes Northstar's own toast (features/page-notify.js):
 *    the site named as sender, its icon, a click that brings up the window
 *    and the tab, and the site's stored decision checked again in main.
 *
 * Both are installed with contextBridge.executeInMainWorld, so nothing new
 * is left on the page's window and a page CSP cannot block it.
 */
const { contextBridge, ipcRenderer } = require('electron');

(function () {
    let proto = '';
    try { proto = location.protocol; }
    catch { return; }
    if (proto !== 'http:' && proto !== 'https:')
        return;

    const ask = (kind, message, value) => {
        try { return ipcRenderer.sendSync('page-dialog:open', String(kind), message == null ? '' : String(message), value == null ? '' : String(value)); }
        catch (e) { console.error(e); return null; }
    };
    // Notification: page → main (show / close), main → page (show/click/close/error).
    const notifyListeners = [];
    ipcRenderer.on('page-notify:event', (_e, id, what) => {
        for (const fn of notifyListeners) {
            try { fn(String(id), String(what)); }
            catch (e) { console.error(e); }
        }
    });
    const notify = {
        show: (id, title, options) => ipcRenderer.send('page-notify:show', String(id), String(title), options),
        close: (id) => ipcRenderer.send('page-notify:close', String(id)),
        listen: (fn) => { notifyListeners.push(fn); },
    };

    try {
        contextBridge.executeInMainWorld({
            func: (askFn, notifyApi) => {
                const define = (name, fn) => {
                    try {
                        Object.defineProperty(fn, 'name', { value: name });
                        Object.defineProperty(window, name, { value: fn, writable: true, configurable: true, enumerable: true });
                    }
                    catch (e) { /* the page's own definition stays */ }
                };
                define('alert', function alert(message) { askFn('alert', arguments.length ? String(message) : '', ''); });
                define('confirm', function confirm(message) { return askFn('confirm', arguments.length ? String(message) : '', '') === true; });
                define('prompt', function prompt(message, value) {
                    const r = askFn('prompt', arguments.length ? String(message) : '', value === undefined ? '' : String(value));
                    return typeof r === 'string' ? r : null;
                });

                const Native = window.Notification;
                if (typeof Native !== 'function')
                    return;
                const live = new Map();
                let seq = 0;
                const fire = (n, type) => {
                    let ev;
                    try { ev = new Event(type, { cancelable: type === 'click' }); }
                    catch (e) { return; }
                    const h = n['on' + type];
                    if (typeof h === 'function') {
                        try { h.call(n, ev); }
                        catch (e) { setTimeout(() => { throw e; }); }
                    }
                    n.dispatchEvent(ev);
                };
                notifyApi.listen((id, what) => {
                    const n = live.get(id);
                    if (!n)
                        return;
                    if (what === 'close' || what === 'error')
                        live.delete(id);
                    fire(n, what);
                });
                class Notification extends EventTarget {
                    #id; #title; #o;
                    constructor(title, options = {}) {
                        super();
                        if (arguments.length < 1)
                            throw new TypeError("Failed to construct 'Notification': 1 argument required, but only 0 present.");
                        const o = options || {};
                        this.#id = String(++seq);
                        this.#title = String(title);
                        this.#o = {
                            body: o.body == null ? '' : String(o.body),
                            tag: o.tag == null ? '' : String(o.tag),
                            icon: o.icon ? new URL(String(o.icon), location.href).href : '',
                            silent: !!o.silent,
                            requireInteraction: !!o.requireInteraction,
                            dir: o.dir || 'auto', lang: o.lang || '', data: o.data === undefined ? null : o.data,
                        };
                        this.onclick = null; this.onshow = null; this.onclose = null; this.onerror = null;
                        if (Native.permission !== 'granted') {
                            setTimeout(() => fire(this, 'error'));
                            return;
                        }
                        live.set(this.#id, this);
                        const { body, tag, icon, silent, requireInteraction } = this.#o;
                        notifyApi.show(this.#id, this.#title, { body, tag, icon, silent, requireInteraction });
                    }
                    get title() { return this.#title; }
                    get body() { return this.#o.body; }
                    get tag() { return this.#o.tag; }
                    get icon() { return this.#o.icon; }
                    get silent() { return this.#o.silent; }
                    get requireInteraction() { return this.#o.requireInteraction; }
                    get dir() { return this.#o.dir; }
                    get lang() { return this.#o.lang; }
                    get data() { return this.#o.data; }
                    close() { if (live.has(this.#id)) notifyApi.close(this.#id); }
                    static get permission() { return Native.permission; }
                    static requestPermission(cb) { return Native.requestPermission(cb); }
                    static get maxActions() { return Native.maxActions || 0; }
                }
                try {
                    Object.defineProperty(window, 'Notification', { value: Notification, writable: true, configurable: true });
                }
                catch (e) { /* left as the engine's */ }
            },
            args: [ask, notify],
        });
    }
    catch (e) { console.error('page-shims', e); }
})();
