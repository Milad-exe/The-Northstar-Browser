'use strict';
// alert/confirm/prompt, "Leave site?" and HTTP sign-in, shown as our own card over the page
// Electron has no prompt(), and w/o this a 401 just fails
// each belongs to a tab and only shows while that tab does, oldest first
// // alert etc: page-shims.js sends a sync IPC, so the page blocks until we answer
// leave/reload: will-prevent-unload needs an answer right away, so say no, ask the user
// and redo the navigation if they pick Leave
// sign-in: app 'login'
const { dialog } = require('electron');
const { resolveAppFile } = require('../app-paths');
const log = require('./log');
const { SHELL_PAD, PANEL_RADIUS } = require('./overlay-bounds');
const { signalEnter } = require('./overlay-anim');
const focusReturn = require('./focus-return');
const { createOverlayView } = require('./overlay-view');

const PANEL_WIDTH = 420;
const H_MAX = 300; // max height, the card reports its own
const H_MIN = 120;

let windowManager = null;
let nextId = 1;
// oldest first: { id, wcId, wc, auth, data, reply(ok, text, password) }
const pending = [];

function oldestFor(list, wcId) {
    if (wcId == null)
        return null;
    return list.find(d => d.wcId === wcId) || null;
}

// the page's host, or Northstar for our own pages
function askerLabel(origin) {
    const o = String(origin || '');
    if (!o || o.startsWith('file:') || o.startsWith('northstar:'))
        return 'Northstar';
    try { return new URL(o).host || o; }
    catch { return o; }
}

// `saved` is { username, password } or null, always null for a proxy or a private tab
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

function wcOfView(v) {
    try { return v?.webContents && !v.webContents.isDestroyed() ? v.webContents : null; }
    catch { return null; }
}

// null if it isn't a tab
function tabOf(wc) {
    if (!windowManager || !wc)
        return null;
    let windowRecord = null;
    try { windowRecord = windowManager.getWindowByWebContents(wc); }
    catch (e) { log.debug('page-dialogs', 'window of', e); }
    if (!windowRecord?.tabs?.records)
        return null;
    for (const [i, { view: v }] of windowRecord.tabs.records) {
        if (wcOfView(v) === wc)
            return { windowRecord, index: i };
    }
    return null;
}

function isPrivateTab(windowRecord, index) {
    try { return !!(windowRecord.tabs.isPrivateWindow || windowRecord.tabs.tab(index)?.private); }
    catch { return true; }
}

// `reply(ok, text, password)` gets the answer
function open(wc, data, reply, { auth = false } = {}) {
    const t = tabOf(wc);
    if (!t)
        return false;
    const d = { id: nextId++, wcId: wc.id, wc, auth, data, reply };
    pending.push(d);
    log.debug('page-dialogs', `${d.id} waits on tab ${t.index} (${data.kind})`);
    if (!wc.__nsDialogWatch) {
        wc.__nsDialogWatch = true;
        wc.once('destroyed', () => dropFor(wc.id, false));
    }
    refresh(t.windowRecord);
    return true;
}

function settle(d, ok, text, password) {
    try { d.reply(ok, text, password); }
    catch (e) { log.warn('page-dialogs', `answering ${d.id}`, e); }
}

// cancels them all, for when the tab closes or goes somewhere else
function dropFor(wcId, refreshAfter = true) {
    const gone = pending.filter(d => d.wcId === wcId);
    if (!gone.length)
        return;
    for (const d of gone) {
        pending.splice(pending.indexOf(d), 1);
        settle(d, false, null, null);
    }
    if (refreshAfter && windowManager) {
        for (const windowRecord of windowManager.windows?.values?.() || [])
            refresh(windowRecord);
    }
    else if (windowManager) {
        // the window may be closing too, so wait a tick
        setImmediate(() => { for (const windowRecord of windowManager.windows?.values?.() || []) refresh(windowRecord); });
    }
}

// the hang monitor leaves the tab alone then
function isWaiting(wc) {
    return !!wc && pending.some(d => d.wcId === wc.id);
}

function boundsFor(windowRecord) {
    let area = null;
    try {
        const pv = windowRecord.tabs?.tab(windowRecord.tabs.activeTabIndex)?.view;
        const r = pv?.getBounds?.();
        if (r && r.width)
            area = r;
    }
    catch (e) { log.debug('page-dialogs', 'bounds', e); }
    if (!area)
        area = { x: 0, y: 0, ...windowRecord.window.getContentBounds() };
    const width = Math.min(PANEL_WIDTH, Math.max(240, area.width - 2 * SHELL_PAD));
    const want = windowRecord.pageDialogH || H_MAX;
    const height = Math.max(H_MIN, Math.min(want, H_MAX, area.height - 2 * SHELL_PAD));
    return {
        x: Math.round(area.x + (area.width - width) / 2),
        y: Math.round(area.y + SHELL_PAD),
        width: Math.round(width),
        height: Math.round(height),
    };
}

function ensureView(windowRecord) {
    if (windowRecord.pageDialog)
        return windowRecord.pageDialog;
    // loaded further down, once the listeners are on
    const view = createOverlayView(windowRecord.window, {
        preload: 'page-dialog-preload.js',
        radius: PANEL_RADIUS,
        hidden: true,
        webPreferences: { sandbox: true },
        logTag: 'page-dialogs',
    });
    windowRecord.pageDialog = view;
    windowRecord.pageDialogLoaded = false;
    const ipc = view.webContents.ipc;
    ipc.on('dialog:answer', (_e, ok, text, password) => answer(windowRecord, !!ok,
        typeof text === 'string' ? text : null, typeof password === 'string' ? password : null));
    // follow the card's height, or the see-through part below it swallows clicks
    ipc.on('dialog:size', (_e, h) => {
        const n = Number(h);
        if (!Number.isFinite(n) || n <= 0)
            return;
        windowRecord.pageDialogH = Math.ceil(n);
        if (windowRecord.pageDialogShown) {
            try { view.setBounds(boundsFor(windowRecord)); }
            catch (e) { log.debug('page-dialogs', 'resize', e); }
        }
    });
    view.webContents.once('did-finish-load', () => {
        windowRecord.pageDialogLoaded = true;
        windowRecord.pageDialogShown = null; // send it again, the page is listening now
        refresh(windowRecord);
    });
    view.webContents.loadFile(resolveAppFile('renderer/PageDialog/index.html'))
        .catch(e => log.error('page-dialogs', 'loading the dialog card', e));
    return view;
}

// shows the active tab's oldest dialog, or hides the card
function refresh(windowRecord) {
    if (!windowRecord?.window || windowRecord.window.isDestroyed())
        return;
    let activeWc = null;
    try { activeWc = wcOfView(windowRecord.tabs?.tab(windowRecord.tabs.activeTabIndex)?.view); }
    catch (e) { log.debug('page-dialogs', 'active tab', e); }
    const want = activeWc ? oldestFor(pending, activeWc.id) : null;
    const view = windowRecord.pageDialog;
    if (!want) {
        if (view && windowRecord.pageDialogShown != null) {
            windowRecord.pageDialogShown = null;
            try { view.setVisible(false); }
            catch (e) { log.debug('page-dialogs', 'hide', e); }
            focusReturn.refocusPage(windowRecord);
        }
        return;
    }
    const v = ensureView(windowRecord);
    if (!windowRecord.pageDialogLoaded)
        return; // runs again once it's loaded
    try {
        v.setBounds(boundsFor(windowRecord));
        // has to be on top, or it ends up behind the page
        windowRecord.window.contentView.removeChildView(v);
        windowRecord.window.contentView.addChildView(v);
        if (windowRecord.pageDialogShown !== want.id) {
            windowRecord.pageDialogShown = want.id;
            v.webContents.send('dialog:data', want.data);
            v.setVisible(true);
            signalEnter(v);
            v.webContents.focus();
        }
    }
    catch (e) { log.error('page-dialogs', 'showing the dialog', e); }
}

function answer(windowRecord, ok, text, password) {
    const id = windowRecord.pageDialogShown;
    const at = pending.findIndex(d => d.id === id);
    if (at < 0) {
        log.debug('page-dialogs', `${id} was already gone`);
        return;
    }
    const [d] = pending.splice(at, 1);
    settle(d, ok, text, password);
    refresh(windowRecord);
}

function onPageDialog(e, kind, message, value) {
    const k = ['alert', 'confirm', 'prompt'].includes(kind) ? kind : 'alert';
    // a sync reply needs some value to unblock the page
    const fallback = k === 'confirm' ? false : null;
    const wc = e.sender;
    let origin = '';
    try { origin = e.senderFrame?.origin || wc.getURL(); }
    catch (err) { log.debug('page-dialogs', 'origin', err); }
    const data = { kind: k, host: askerLabel(origin), message: String(message || ''), value: String(value || '') };
    const reply = (ok, text) => {
        try {
            e.returnValue = k === 'confirm' ? !!ok : (k === 'prompt' && ok ? String(text ?? '') : null);
        }
        catch (err) { log.debug('page-dialogs', 'reply', err); }
    };
    if (open(wc, data, reply))
        return;
    // not a tab (popup, glance), so use the system one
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

// remember the last load/reload so "Leave" can do it again
// starting one also cancels the tab's waiting dialogs
function wrapIntent(wc) {
    if (!wc || wc.__nsIntentWrapped)
        return;
    wc.__nsIntentWrapped = true;
    // 'close' too, or "Leave" wouldn't close the tab, only let the next try through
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

function onWillPreventUnload(wc, e) {
    if (wc.__nsUnloadPass) {
        // they already said Leave, so let it through once
        wc.__nsUnloadPass = false;
        e.preventDefault();
        return;
    }
    if (!tabOf(wc))
        return; // not a tab, the page stays
    const intent = wc.__nsIntent && Date.now() - wc.__nsIntent.at < INTENT_FRESH_MS ? wc.__nsIntent : null;
    wc.__nsIntent = null;
    const kind = intent?.kind === 'reload' ? 'reload' : 'leave';
    open(wc, { kind, host: askerLabel((() => { try { return wc.getURL(); } catch { return ''; } })()) }, (ok) => {
        if (wc.isDestroyed())
            return;
        if (!ok) {
            // they stayed, so take the new address out of the bar
            const t = tabOf(wc);
            try { t?.windowRecord?.tabs?.revertToCommitted?.(t.index); }
            catch (err) { log.debug('page-dialogs', 'revert after stay', err); }
            return;
        }
        wc.__nsUnloadPass = true;
        // the page may not ask again, so don't leave this on
        setTimeout(() => { if (!wc.isDestroyed()) wc.__nsUnloadPass = false; }, 10000).unref?.();
        if (!intent)
            return; // the page's own navigation, goes through on the next try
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

function onLogin(event, wc, details, authInfo, callback) {
    const t = wc && !wc.isDestroyed() ? tabOf(wc) : null;
    if (!t)
        return; // not a tab, refuse it
    event.preventDefault();
    let saved = null;
    const isPrivate = isPrivateTab(t.windowRecord, t.index);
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
// call once
function bind({ ipcMain, app, windowManager: manager }) {
    windowManager = manager;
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

module.exports = { bind, refresh, isWaiting, oldestFor, asker: askerLabel, signinData, wrapIntent };
