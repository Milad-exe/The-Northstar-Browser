'use strict';
// sandboxed, so electron is the only thing it can require
// swaps alert/confirm/prompt and Notification for our own (features/page-dialogs.js,
// features/page-notify.js)
// Electron has no prompt() at all, and the sync IPC blocks the page just like the real ones
// goes through executeInMainWorld so the page's CSP can't block it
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
                    catch (e) { /* keep the page's own */ }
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
                catch (e) { /* keep the built-in one */ }
            },
            args: [ask, notify],
        });
    }
    catch (e) { console.error('page-shims', e); }
})();
