'use strict';
/**
 * Site as an app: a site in its own window, with its own taskbar button and a
 * Start-menu shortcut you can pin. "Install as app" (tab menu, command bar)
 * records the site, writes the shortcut and moves the tab into an app window.
 *
 * An app window is one page and nothing else: no tab strip, no address bar.
 * It browses on the session of the space it was installed from, so you stay
 * signed in. Links that open a new window go to the browser instead.
 *
 * Launch: the shortcut runs Northstar with --app-id=<id>. A cold start opens
 * only the app window; a running browser opens it via 'second-instance'.
 * Never from a private window or tab.
 */
const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, WebContentsView, Menu, clipboard, nativeImage, shell } = require('electron');
const log = require('./log');

let wm = null;
const open = new Map(); // id → BrowserWindow
let shortcutDirOverride = null; // tests: never touch the real Start menu

const persistence = () => wm?.persistence || null;
const list = () => {
    const v = persistence()?.get('siteApps');
    return Array.isArray(v) ? v.filter((a) => a && a.id && /^https?:/i.test(a.url)) : [];
};
const find = (id) => list().find((a) => a.id === String(id)) || null;
const save = (apps) => persistence()?.set('siteApps', apps);

function iconDir() { return path.join(app.getPath('userData'), 'site-apps'); }
function iconPath(id) { return path.join(iconDir(), `${id}.ico`); }
function shortcutDir() {
    if (shortcutDirOverride)
        return shortcutDirOverride;
    return path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Northstar Apps');
}
const safeName = (s) => String(s || 'App').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '').trim().slice(0, 60) || 'App';
function shortcutPath(a) { return path.join(shortcutDir(), `${safeName(a.name)}.lnk`); }
const appUserModelId = (id) => `Northstar.App.${id}`;

/** One-image ICO around a PNG (Windows reads PNG-in-ICO since Vista). */
function pngToIco(png, size) {
    const head = Buffer.alloc(22);
    head.writeUInt16LE(0, 0); head.writeUInt16LE(1, 2); head.writeUInt16LE(1, 4);
    head.writeUInt8(size >= 256 ? 0 : size, 6); head.writeUInt8(size >= 256 ? 0 : size, 7);
    head.writeUInt16LE(1, 10); head.writeUInt16LE(32, 12);
    head.writeUInt32LE(png.length, 14); head.writeUInt32LE(22, 18);
    return Buffer.concat([head, png]);
}

/** The site's icon, from the favicon cache, written as an .ico. A site with
 *  no favicon gets Northstar's own mark (never the bare runtime's icon). */
function writeIcon(id, url) {
    try {
        const host = new URL(url).hostname;
        const data = require('./favicon-store').getForHost(host);
        let img = data ? nativeImage.createFromDataURL(data) : null;
        if (!img || img.isEmpty())
            img = require('./app-icon').icon();
        if (!img || img.isEmpty())
            return '';
        img = img.resize({ width: 256, height: 256, quality: 'best' });
        fs.mkdirSync(iconDir(), { recursive: true });
        fs.writeFileSync(iconPath(id), pngToIco(img.toPNG(), 256));
        return iconPath(id);
    }
    catch (e) {
        log.warn('site-apps', 'icon', e);
        return '';
    }
}

/** How the shortcut starts this app (an unpackaged run needs the app path). */
function launchArgs(id) {
    const own = process.defaultApp && process.argv[1] ? [`"${path.resolve(process.argv[1])}"`] : [];
    return [...own, `--app-id=${id}`].join(' ');
}

function writeShortcut(a) {
    if (process.platform !== 'win32')
        return false;
    try {
        fs.mkdirSync(shortcutDir(), { recursive: true });
        const icon = fs.existsSync(iconPath(a.id)) ? iconPath(a.id) : process.execPath;
        return shell.writeShortcutLink(shortcutPath(a), 'create', {
            target: process.execPath, args: launchArgs(a.id), description: a.name,
            icon, iconIndex: 0, appUserModelId: appUserModelId(a.id),
        });
    }
    catch (e) {
        log.warn('site-apps', 'shortcut', e);
        return false;
    }
}

/**
 * Install the site a tab shows as an app, open it in its own window and close
 * the tab. Resolves to the app record, or null if the tab can't be one.
 */
function installFromTab(wd, index) {
    const t = wd?.tabs;
    const url = t?.tab(index)?.url || '';
    if (!/^https?:\/\//i.test(url))
        return null;
    if (t.isPrivateWindow || t.tab(index)?.private || t.tab(index)?.view?.isPrivate)
        return null; // private means nothing kept
    let title = '';
    try { title = t.tab(index)?.view?.webContents?.getTitle() || ''; }
    catch (e) { log.debug('site-apps', 'title', e); }
    const host = new URL(url).hostname.replace(/^www\./, '');
    const id = `${host.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}-${Date.now().toString(36)}`;
    const a = { id, url, name: safeName(title.split(/\s[|–—-]\s/)[0] || host), profile: String(t.tab(index)?.workspace || wd.profileId || '1') };
    save([...list(), a]);
    writeIcon(id, url);
    writeShortcut(a);
    openApp(id);
    // Moved, not copied: the tab goes (and, like any moved tab, skips the
    // reopen-closed stack — the app window is where it went).
    try { t.removeTab(index); }
    catch (e) { log.debug('site-apps', 'close source tab', e); }
    return a;
}

function uninstall(id) {
    const a = find(id);
    if (!a)
        return false;
    save(list().filter((x) => x.id !== a.id));
    for (const p of [shortcutPath(a), iconPath(a.id)]) {
        try { if (fs.existsSync(p)) fs.unlinkSync(p); }
        catch (e) { log.warn('site-apps', 'remove file', e); }
    }
    const w = open.get(a.id);
    if (w && !w.isDestroyed())
        w.close();
    return true;
}

/** Open a link in the browser (the app window keeps to its one page). */
function inBrowser(url) {
    try { require('./default-browser').openInBrowser(url); }
    catch (e) { log.warn('site-apps', 'open in browser', e); }
}

/** The page menu, as Electron template rows. Pure enough to test. */
function menuTemplate(win, wc, params) {
    const h = wc.navigationHistory;
    const t = [
        { label: 'Back', enabled: h.canGoBack(), accelerator: 'Alt+Left', click: () => h.goBack() },
        { label: 'Forward', enabled: h.canGoForward(), accelerator: 'Alt+Right', click: () => h.goForward() },
        { label: 'Reload', accelerator: 'CmdOrCtrl+R', click: () => wc.reload() },
        { type: 'separator' },
    ];
    if (params.linkURL)
        t.push(...(/^https?:/i.test(params.linkURL) ? [{ label: 'Open link in Northstar', click: () => inBrowser(params.linkURL) }] : []),
            { label: 'Copy link address', click: () => clipboard.writeText(params.linkURL) }, { type: 'separator' });
    // Labelled rows, not roles: the app's own menu draws labels, and a role
    // row has none.
    if (params.isEditable)
        t.push({ label: 'Cut', accelerator: 'CmdOrCtrl+X', enabled: !!params.editFlags?.canCut, click: () => wc.cut() },
            { label: 'Copy', accelerator: 'CmdOrCtrl+C', enabled: !!params.editFlags?.canCopy, click: () => wc.copy() },
            { label: 'Paste', accelerator: 'CmdOrCtrl+V', enabled: params.editFlags?.canPaste !== false, click: () => wc.paste() },
            { type: 'separator' });
    else if (params.selectionText)
        t.push({ label: 'Copy', accelerator: 'CmdOrCtrl+C', click: () => wc.copy() }, { type: 'separator' });
    t.push({ label: 'Open in Northstar', accelerator: 'CmdOrCtrl+L', click: () => inBrowser(wc.getURL()) },
        { label: 'Copy address', click: () => clipboard.writeText(wc.getURL()) },
        { type: 'separator' },
        // Its window and Start menu shortcut go at once, so it asks, one level in.
        { label: 'Uninstall app', glyph: 'trash', submenu: [{ label: 'Uninstall and close', click: () => win.__uninstall?.() }] });
    return t;
}

/* The app's own themed menu (renderer/CtxMenu, via features/overlay-menu),
   like a right-click anywhere else in Northstar; the OS menu only if that
   cannot be shown. */
function contextMenu(win, view, params, wd) {
    const t = menuTemplate(win, view.webContents, params);
    let shown = false;
    try { shown = !!wd && require('./overlay-menu').popup(wd, t, params.x, params.y); }
    catch (e) { log.warn('site-apps', 'app menu', e); }
    if (!shown)
        Menu.buildFromTemplate(t).popup({ window: win });
}

/** Open (or focus) an installed app's window. */
function openApp(id) {
    const a = find(id);
    if (!a) {
        log.warn('site-apps', `no app ${id}`);
        return null;
    }
    const existing = open.get(a.id);
    if (existing && !existing.isDestroyed()) {
        if (existing.isMinimized()) existing.restore();
        existing.focus();
        return existing;
    }
    let sess;
    try { sess = require('./profiles').sessionFor(a.profile || '1'); }
    catch (e) { log.warn('site-apps', 'session', e); }
    const icon = fs.existsSync(iconPath(a.id)) ? iconPath(a.id) : undefined;
    const b = a.bounds || {};
    const win = new BrowserWindow({
        width: b.width || 1100, height: b.height || 760, x: b.x, y: b.y,
        minWidth: 360, minHeight: 300, title: a.name, icon, show: false,
        backgroundColor: require('./theme-runtime').globalMode?.() === 'light' ? '#f6f6f4' : '#16161a',
        autoHideMenuBar: true,
    });
    win.removeMenu();
    if (process.platform === 'win32') {
        try {
            win.setAppDetails({
                appId: appUserModelId(a.id), appIconPath: icon || process.execPath, appIconIndex: 0,
                relaunchCommand: `"${process.execPath}" ${launchArgs(a.id)}`, relaunchDisplayName: a.name,
            });
        }
        catch (e) { log.debug('site-apps', 'app details', e); }
    }
    const view = new WebContentsView({
        webPreferences: { session: sess, sandbox: true, contextIsolation: true, nodeIntegration: false, spellcheck: true },
    });
    win.contentView.addChildView(view);
    const fit = () => { const [w, h] = win.getContentSize(); view.setBounds({ x: 0, y: 0, width: w, height: h }); };
    fit();
    win.on('resize', fit);
    const wc = view.webContents;
    wc.setWindowOpenHandler(({ url }) => {
        if (/^https?:\/\//i.test(url)) inBrowser(url);
        return { action: 'deny' };
    });
    wc.on('page-title-updated', (_e, title) => { if (!win.isDestroyed()) win.setTitle(title || a.name); });
    // Registered with the window manager as a satellite, so the app's own
    // overlays (its menu, a site's permission prompt) can find this window.
    // Without it a permission request found no window and was refused.
    const wd = { id: `app-${a.id}`, satellite: true, window: win, appView: view, profileId: a.profile || '1' };
    try { wm?.addSatellite?.(wd); }
    catch (e) { log.warn('site-apps', 'register window', e); }
    wc.on('context-menu', (_e, params) => contextMenu(win, view, params, wd));
    wc.on('before-input-event', (e, i) => {
        if (i.type !== 'keyDown')
            return;
        const ctrl = i.control || i.meta, k = (i.key || '').toLowerCase();
        const h = wc.navigationHistory;
        let done = true;
        if ((ctrl && k === 'r') || k === 'f5') require('./shortcuts').afterKeyPress(() => { if (!wc.isDestroyed()) wc.reload(); });
        else if (i.alt && k === 'arrowleft') { if (h.canGoBack()) h.goBack(); }
        else if (i.alt && k === 'arrowright') { if (h.canGoForward()) h.goForward(); }
        else if (ctrl && i.shift && k === 'i') wc.toggleDevTools();
        else if (k === 'f12') wc.toggleDevTools();
        else if (ctrl && k === 'w') win.close();
        else if (ctrl && k === 'l') inBrowser(wc.getURL());
        else done = false;
        if (done) e.preventDefault();
    });
    win.__uninstall = () => uninstall(a.id);
    win.once('ready-to-show', () => win.show());
    setTimeout(() => { if (!win.isDestroyed() && !win.isVisible()) win.show(); }, 1500);
    win.on('close', () => {
        // Remember where it was, for next time.
        const apps = list();
        const rec = apps.find((x) => x.id === a.id);
        if (rec && !win.isMinimized()) {
            rec.bounds = win.getNormalBounds();
            save(apps);
        }
    });
    win.on('closed', () => { open.delete(a.id); try { wc.close(); } catch { /* already gone */ } });
    open.set(a.id, win);
    wc.loadURL(a.url).catch((e) => log.debug('site-apps', 'load', e));
    return win;
}

/** The app id a command line asks for, or null. */
function appIdIn(argv) {
    for (const arg of argv || []) {
        const m = typeof arg === 'string' && /^--app-id=([\w.-]+)$/.exec(arg);
        if (m)
            return m[1];
    }
    return null;
}

/** Wire launches. Returns true if this cold start is an app launch. */
function bind(windowManager) {
    wm = windowManager;
    app.on('second-instance', (_e, argv) => {
        const id = appIdIn(argv);
        if (id)
            openApp(id);
    });
    return !!appIdIn(process.argv.slice(1));
}
/** Cold start from a shortcut: open just that app. */
function openFromArgv() {
    const id = appIdIn(process.argv.slice(1));
    return id ? !!openApp(id) : false;
}

function _setShortcutDir(dir) { shortcutDirOverride = dir || null; }

module.exports = { list, find, installFromTab, uninstall, openApp, appIdIn, bind, openFromArgv, pngToIco, _setShortcutDir, _open: open, _menuTemplate: menuTemplate };
