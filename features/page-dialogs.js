'use strict';
/**
 * A page's alert / confirm / prompt, the leave-page question ("Leave site?" /
 * "Reload site?") and a site's or proxy's sign-in request (HTTP Basic/Digest),
 * as Northstar's own card at the top of the page card (renderer/PageDialog/)
 * — a port of the native build's features/dialogs.rs. Electron would
 * otherwise show a native message box for alert/confirm, support no prompt()
 * at all, silently keep a page that asked to stay, and fail a 401 outright.
 *
 * Dialogs are TAB-MODAL: each waits on its tab, and shows while that tab is
 * the one on screen. After every change (a dialog arriving or answered, a tab
 * shown, a relayout) the card is matched to the active tab's OLDEST waiting
 * dialog (refresh()).
 *
 * Where they come from:
 *   - alert/confirm/prompt: preload/page-shims.js replaces them in every web
 *     frame with a synchronous IPC ('page-dialog:open'); the page blocks until
 *     the card answers (event.returnValue set then).
 *   - leave/reload: the tab's 'will-prevent-unload'. Electron wants the answer
 *     synchronously, so the unload is held (not prevented) and, on "Leave",
 *     the navigation that asked is made again with the page's beforeunload
 *     passed over once (wrapIntent records what was asked).
 *   - sign-in: app 'login' (bind()).
 *
 * The card view is one per window, created lazily (wd.pageDialog, listed in
 * features/overlay-registry.js — CLAUDE.md invariant 4).
 */
const { dialog } = require('electron');
const { resolveAppFile } = require('../app-paths');
const log = require('./log');
const { SHELL_PAD, PANEL_RADIUS } = require('./overlay-bounds');
const { signalEnter } = require('./overlay-anim');
const focusReturn = require('./focus-return');
const { createOverlayView } = require('./overlay-view');

const W = 420;
const H_MAX = 300; // the view's ceiling; the card reports its own height
const H_MIN = 120;

let wm = null;
let nextId = 1;
/** Waiting dialogs, oldest first: { id, wcId, wc, auth, data, reply(ok, text, password) }. */
const pending = [];

// ── Pure helpers (tests/unit.js) ────────────────────────────────────────────

/** The oldest waiting dialog for the tab whose webContents id is `wcId`. */
function oldestFor(list, wcId) {
    if (wcId == null)
        return null;
    return list.find(d => d.wcId === wcId) || null;
}

/** What the card says about who is asking: the page's host, or Northstar for its own pages. */
function asker(origin) {
    const o = String(origin || '');
    if (!o || o.startsWith('file:') || o.startsWith('northstar:'))
        return 'Northstar';
    try { return new URL(o).host || o; }
    catch { return o; }
}

/** The sign-in card's data (dialogs.rs signin_data): who asks (the site's
 *  origin, or the proxy by host:port), the realm as given, whether the
 *  connection is private, and a saved login — never for a proxy, never in a
 *  private tab. `saved` is { username, password } or null. */
function signinData({ url, isProxy, host, port, realm }, saved, isPrivate) {
    let origin = null;
    try {
        const u = new URL(url);
        if (u.protocol === 'http:' || u.protocol === 'https:')
            origin = u.origin;
    }
    catch { /* no page origin: named by host */ }
    const who = (origin && !isProxy) ? origin : (port > 0 ? `${host}:${port}` : String(host || ''));
    const use = !isProxy && !isPrivate && saved ? saved : null;
    return {
        kind: 'signin',
        host: who,
        proxy: !!isProxy,
        realm: realm || '',
        secure: !isProxy && !!origin && origin.startsWith('https:'),
        username: use ? use.username || '' : '',
        password: use ? use.password || '' : '',
    };
}

// ── Tabs and windows ────────────────────────────────────────────────────────

function wcOfView(v) {
    try { return v?.webContents && !v.webContents.isDestroyed() ? v.webContents : null; }
    catch { return null; }
}

/** The window and tab index showing `wc` as a tab, or null. */
function tabOf(wc) {
    if (!wm || !wc)
        return null;
    let wd = null;
    try { wd = wm.getWindowByWebContents(wc); }
    catch (e) { log.debug('page-dialogs', 'window of', e); }
    if (!wd?.tabs?.records)
        return null;
    for (const [i, { view: v }] of wd.tabs.records) {
        if (wcOfView(v) === wc)
            return { wd, index: i };
    }
    return null;
}

function isPrivateTab(wd, index) {
    try { return !!(wd.tabs.isPrivateWindow || wd.tabs.tab(index)?.private); }
    catch { return true; }
}

// ── Queue ───────────────────────────────────────────────────────────────────

/** Queue a dialog for tab `wc`; `reply(ok, text, password)` answers it. */
function open(wc, data, reply, { auth = false } = {}) {
    const t = tabOf(wc);
    if (!t)
        return false;
    const d = { id: nextId++, wcId: wc.id, wc, auth, data, reply };
    pending.push(d);
    log.debug('page-dialogs', `${d.id} waits on tab ${t.index} (${data.kind})`);
    if (!wc.__nsDialogWatch) {
        wc.__nsDialogWatch = true;
        // The tab closed: its dialogs go unanswered (cancelled).
        wc.once('destroyed', () => dropFor(wc.id, false));
    }
    refresh(t.wd);
    return true;
}

function settle(d, ok, text, password) {
    try { d.reply(ok, text, password); }
    catch (e) { log.warn('page-dialogs', `answering ${d.id}`, e); }
}

/** Answer (cancel) every dialog waiting on `wcId` — the tab closed, or is
 *  being sent somewhere else. */
function dropFor(wcId, refreshAfter = true) {
    const gone = pending.filter(d => d.wcId === wcId);
    if (!gone.length)
        return;
    for (const d of gone) {
        pending.splice(pending.indexOf(d), 1);
        settle(d, false, null, null);
    }
    if (refreshAfter && wm) {
        for (const wd of wm.windows?.values?.() || [])
            refresh(wd);
    }
    else if (wm) {
        // The tab's window may be closing; refresh on the next tick.
        setImmediate(() => { for (const wd of wm.windows?.values?.() || []) refresh(wd); });
    }
}

/** Is a dialog waiting on this tab? (The hang monitor stays quiet then.) */
function isWaiting(wc) {
    return !!wc && pending.some(d => d.wcId === wc.id);
}

// ── The card ────────────────────────────────────────────────────────────────

function boundsFor(wd) {
    let area = null;
    try {
        const pv = wd.tabs?.tab(wd.tabs.activeTabIndex)?.view;
        const r = pv?.getBounds?.();
        if (r && r.width)
            area = r;
    }
    catch (e) { log.debug('page-dialogs', 'bounds', e); }
    if (!area)
        area = { x: 0, y: 0, ...wd.window.getContentBounds() };
    const width = Math.min(W, Math.max(240, area.width - 2 * SHELL_PAD));
    const want = wd.pageDialogH || H_MAX;
    const height = Math.max(H_MIN, Math.min(want, H_MAX, area.height - 2 * SHELL_PAD));
    return {
        x: Math.round(area.x + (area.width - width) / 2),
        y: Math.round(area.y + SHELL_PAD),
        width: Math.round(width),
        height: Math.round(height),
    };
}

function ensureView(wd) {
    if (wd.pageDialog)
        return wd.pageDialog;
    // Its page is loaded below, once the listeners are on (and its load error logged).
    const view = createOverlayView(wd.window, {
        preload: 'page-dialog-preload.js',
        radius: PANEL_RADIUS,
        hidden: true,
        webPreferences: { sandbox: true },
        logTag: 'page-dialogs',
    });
    wd.pageDialog = view;
    wd.pageDialogLoaded = false;
    const ipc = view.webContents.ipc;
    ipc.on('dialog:answer', (_e, ok, text, password) => answer(wd, !!ok,
        typeof text === 'string' ? text : null, typeof password === 'string' ? password : null));
    // The card is as tall as its text; the view follows so no transparent
    // strip under it swallows clicks meant for the page.
    ipc.on('dialog:size', (_e, h) => {
        const n = Number(h);
        if (!Number.isFinite(n) || n <= 0)
            return;
        wd.pageDialogH = Math.ceil(n);
        if (wd.pageDialogShown) {
            try { view.setBounds(boundsFor(wd)); }
            catch (e) { log.debug('page-dialogs', 'resize', e); }
        }
    });
    view.webContents.once('did-finish-load', () => {
        wd.pageDialogLoaded = true;
        wd.pageDialogShown = null; // (re)send the data now the page listens
        refresh(wd);
    });
    view.webContents.loadFile(resolveAppFile('renderer/PageDialog/index.html'))
        .catch(e => log.error('page-dialogs', 'loading the dialog card', e));
    return view;
}

/** Show the active tab's oldest waiting dialog in window `wd`, or none. */
function refresh(wd) {
    if (!wd?.window || wd.window.isDestroyed())
        return;
    let activeWc = null;
    try { activeWc = wcOfView(wd.tabs?.tab(wd.tabs.activeTabIndex)?.view); }
    catch (e) { log.debug('page-dialogs', 'active tab', e); }
    const want = activeWc ? oldestFor(pending, activeWc.id) : null;
    const view = wd.pageDialog;
    if (!want) {
        if (view && wd.pageDialogShown != null) {
            wd.pageDialogShown = null;
            try { view.setVisible(false); }
            catch (e) { log.debug('page-dialogs', 'hide', e); }
            // The keyboard goes back to the page the dialog belonged to.
            focusReturn.refocusPage(wd);
        }
        return;
    }
    const v = ensureView(wd);
    if (!wd.pageDialogLoaded)
        return; // refresh() runs again once it has loaded
    try {
        v.setBounds(boundsFor(wd));
        // Above the page and the other panels (CLAUDE.md invariant 4).
        wd.window.contentView.removeChildView(v);
        wd.window.contentView.addChildView(v);
        if (wd.pageDialogShown !== want.id) {
            wd.pageDialogShown = want.id;
            v.webContents.send('dialog:data', want.data);
            v.setVisible(true);
            signalEnter(v);
            v.webContents.focus();
        }
    }
    catch (e) { log.error('page-dialogs', 'showing the dialog', e); }
}

/** The card in window `wd` was answered. */
function answer(wd, ok, text, password) {
    const id = wd.pageDialogShown;
    const at = pending.findIndex(d => d.id === id);
    if (at < 0) {
        log.debug('page-dialogs', `${id} was already gone`);
        return;
    }
    const [d] = pending.splice(at, 1);
    settle(d, ok, text, password);
    refresh(wd);
}

// ── Sources ─────────────────────────────────────────────────────────────────

/** alert/confirm/prompt from preload/page-shims.js (synchronous IPC). */
function onPageDialog(e, kind, message, value) {
    const k = ['alert', 'confirm', 'prompt'].includes(kind) ? kind : 'alert';
    // alert's answer is null: a sync reply needs a value to unblock the page.
    const fallback = k === 'confirm' ? false : null;
    const wc = e.sender;
    let origin = '';
    try { origin = e.senderFrame?.origin || wc.getURL(); }
    catch (err) { log.debug('page-dialogs', 'origin', err); }
    const data = { kind: k, host: asker(origin), message: String(message || ''), value: String(value || '') };
    const reply = (ok, text) => {
        try {
            e.returnValue = k === 'confirm' ? !!ok : (k === 'prompt' && ok ? String(text ?? '') : null);
        }
        catch (err) { log.debug('page-dialogs', 'reply', err); }
    };
    if (open(wc, data, reply))
        return;
    // Not a tab (a popup window, a glance): the system's own box, as before.
    if (k === 'prompt') {
        e.returnValue = fallback;
        return;
    }
    const win = (() => {
        try { return require('electron').BrowserWindow.fromWebContents(wc) || undefined; }
        catch { return undefined; }
    })();
    const opts = {
        type: k === 'confirm' ? 'question' : 'none',
        title: data.host,
        message: data.message,
        buttons: k === 'confirm' ? ['OK', 'Cancel'] : ['OK'],
        defaultId: 0,
        cancelId: k === 'confirm' ? 1 : 0,
    };
    (win ? dialog.showMessageBox(win, opts) : dialog.showMessageBox(opts))
        .then(r => { e.returnValue = k === 'confirm' ? r.response === 0 : null; })
        .catch(err => { log.warn('page-dialogs', 'system dialog', err); e.returnValue = fallback; });
}

/* Remember what a tab was last asked to do (load / reload), so a "Leave"
   on the leave-page card can do it again. Anything we start also answers
   the dialogs still waiting on the tab — the page is going away. */
function wrapIntent(wc) {
    if (!wc || wc.__nsIntentWrapped)
        return;
    wc.__nsIntentWrapped = true;
    // 'close' too: closing a tab (Tabs.askToClose) asks like leaving does,
    // and "Leave" must close it, not just let the next try through.
    for (const m of ['loadURL', 'loadFile', 'reload', 'reloadIgnoringCache', 'close']) {
        const orig = wc[m];
        if (typeof orig !== 'function')
            continue;
        wc[m] = function (...args) {
            const kind = m.startsWith('reload') ? 'reload' : 'leave';
            wc.__nsIntent = { kind, at: Date.now(), redo: () => orig.apply(wc, args) };
            if (!wc.__nsRedoing && isWaiting(wc))
                dropFor(wc.id);
            return orig.apply(wc, args);
        };
    }
}

const INTENT_FRESH_MS = 3000;

/** A page's beforeunload asked to stay. */
function onWillPreventUnload(wc, e) {
    if (wc.__nsUnloadPass) {
        // The user already said "Leave": let it go this once.
        wc.__nsUnloadPass = false;
        e.preventDefault();
        return;
    }
    if (!tabOf(wc))
        return; // not a tab: Electron's default (the page stays)
    const intent = wc.__nsIntent && Date.now() - wc.__nsIntent.at < INTENT_FRESH_MS ? wc.__nsIntent : null;
    wc.__nsIntent = null;
    const kind = intent?.kind === 'reload' ? 'reload' : 'leave';
    open(wc, { kind, host: asker((() => { try { return wc.getURL(); } catch { return ''; } })()) }, (ok) => {
        if (wc.isDestroyed())
            return;
        if (!ok) {
            // "Stay": the address typed for the navigation that didn't happen
            // must not stay in the bar or on the tab.
            const t = tabOf(wc);
            try { t?.wd?.tabs?.revertToCommitted?.(t.index); }
            catch (err) { log.debug('page-dialogs', 'revert after stay', err); }
            return;
        }
        wc.__nsUnloadPass = true;
        // If the page does not ask again, the pass must not linger.
        setTimeout(() => { if (!wc.isDestroyed()) wc.__nsUnloadPass = false; }, 10000).unref?.();
        if (!intent)
            return; // the page's own navigation: it goes through on its next try
        wc.__nsRedoing = true;
        try {
            const r = intent.redo();
            if (r && typeof r.catch === 'function')
                r.catch(err => log.debug('page-dialogs', 'redo after leave', err));
        }
        catch (err) { log.warn('page-dialogs', 'redo after leave', err); }
        finally { wc.__nsRedoing = false; }
    });
}

/** A site or proxy asks for a username and password (app 'login'). */
function onLogin(event, wc, details, authInfo, callback) {
    const t = wc && !wc.isDestroyed() ? tabOf(wc) : null;
    if (!t)
        return; // not a tab: the request is refused, as before
    event.preventDefault();
    let saved = null;
    const isPrivate = isPrivateTab(t.wd, t.index);
    if (!authInfo.isProxy && !isPrivate) {
        try {
            const origin = new URL(details.url).origin;
            saved = require('./password-store').getForOrigin(origin)[0] || null;
        }
        catch (e) { log.debug('page-dialogs', 'saved login', e); }
    }
    const data = signinData({ url: details.url, isProxy: authInfo.isProxy, host: authInfo.host, port: authInfo.port, realm: authInfo.realm }, saved, isPrivate);
    let done = false;
    const reply = (ok, user, pass) => {
        if (done)
            return;
        done = true;
        try {
            if (ok)
                callback(user || '', pass || '');
            else
                callback();
        }
        catch (e) { log.debug('page-dialogs', 'sign-in answer', e); }
    };
    if (!open(wc, data, reply, { auth: true }))
        reply(false);
}

let bound = false;
/** Install the sources (once): the page IPC, every tab's unload and the app's 'login'. */
function bind({ ipcMain, app, wm: windowManager }) {
    wm = windowManager;
    if (bound)
        return;
    bound = true;
    ipcMain.on('page-dialog:open', onPageDialog);
    app.on('web-contents-created', (_e, wc) => {
        try {
            wrapIntent(wc);
            wc.on('will-prevent-unload', (e) => {
                try { onWillPreventUnload(wc, e); }
                catch (err) { log.error('page-dialogs', 'leave-page question', err); }
            });
        }
        catch (err) { log.warn('page-dialogs', 'watching a page', err); }
    });
    app.on('login', (event, wc, details, authInfo, callback) => {
        try { onLogin(event, wc, details, authInfo, callback); }
        catch (err) { log.error('page-dialogs', 'sign-in request', err); }
    });
}

module.exports = { bind, refresh, isWaiting, oldestFor, asker, signinData, wrapIntent };
