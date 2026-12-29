/**
 * chrome.devtools.* — DevTools-panel extensions (React DevTools, Vue DevTools…).
 *
 * WHAT CHROME DOES: when you open DevTools, Chrome loads the extension's
 * `devtools_page` INSIDE the DevTools frontend. That page calls
 * chrome.devtools.panels.create() and its panel appears as a tab next to
 * Elements/Console.
 *
 * WHAT ELECTRON DOES: nothing. `devtools_page` is ignored entirely and
 * chrome.devtools does not exist, so these extensions install and are simply
 * inert — there is no hook to load a page into Electron's DevTools frontend.
 *
 * WHAT THIS DOES INSTEAD: loads the devtools_page ourselves in a hidden view
 * (tagged with ?__inkDevtools=1 so the preload knows to install the API), lets
 * it register panels, and renders those panels in OUR side panel rather than
 * inside DevTools. inspectedWindow.eval runs against the active tab.
 *
 * WHAT STILL CANNOT WORK, and why it is not faked:
 *   - panels.elements / panels.sources sidebars: they attach to the DevTools
 *     Elements tree, which we have no access to. createSidebarPane() resolves
 *     with an object whose setters are no-ops.
 *   - inspectedWindow.getResources / the Network HAR: these come from the
 *     DevTools backend's resource tracking. getHAR returns an empty log rather
 *     than a fabricated one.
 * A panel that depends on those degrades; one that only needs eval + messaging
 * (which is how React and Vue DevTools mainly work) has what it needs.
 */
'use strict';
const log = require('./log');
const { WebContentsView } = require('electron');

// extension id → { view, panels: [{ id, title, iconPath, pagePath }] }
const hosts = new Map();

/** Extensions in this session that declare a devtools_page. */
function candidates(session) {
    const api = session.extensions || session;
    const out = [];
    try {
        for (const ext of api.getAllExtensions?.() || []) {
            const page = ext.manifest?.devtools_page;
            if (page)
                out.push({ id: ext.id, name: ext.name, page: String(page).replace(/^\/+/, '') });
        }
    }
    catch (e) { log.debug('devtools-ext', 'candidates', e); }
    return out;
}

/**
 * Boot an extension's devtools page so it can register its panels. The view is
 * never shown — it is the equivalent of Chrome's hidden devtools_page context.
 */
async function ensureHost(windowRecord, ext, session) {
    const existing = hosts.get(ext.id);
    if (existing?.view && !existing.view.webContents.isDestroyed())
        return existing;
    const view = new WebContentsView({
        webPreferences: {
            ...(session ? { session } : {}),
            contextIsolation: true,
            nodeIntegration: false,
        },
    });
    const record = { view, panels: [], extensionId: ext.id, name: ext.name };
    hosts.set(ext.id, record);
    // Parented but kept at zero size: it must exist in a window to get a
    // renderer, and must never be visible.
    view.setBounds({ x: -10000, y: -10000, width: 1, height: 1 });
    try { windowRecord.window.contentView.addChildView(view); }
    catch (e) { log.debug('devtools-ext', 'ensureHost', e); }
    const url = `chrome-extension://${ext.id}/${ext.page}?__inkDevtools=1`;
    try { await view.webContents.loadURL(url); }
    catch (e) { console.error(`[devtools] ${ext.id}: ${e.message}`); }
    return record;
}

/** Called from IPC when a devtools page registers a panel. */
function registerPanel(extensionId, panel) {
    const record = hosts.get(extensionId);
    if (!record)
        return null;
    const id = `${extensionId}:${record.panels.length}`;
    const entry = {
        id,
        title: panel.title || record.name || 'Panel',
        iconPath: panel.iconPath || null,
        pagePath: String(panel.pagePath || '').replace(/^\/+/, ''),
        extensionId,
    };
    record.panels.push(entry);
    log.debug('devtools-ext', `${record.name || extensionId} registered panel "${entry.title}"`);
    return entry;
}

/** Every panel currently registered, across extensions. */
function listPanels() {
    const out = [];
    for (const record of hosts.values())
        out.push(...record.panels.map(p => ({ ...p, extensionName: record.name })));
    return out;
}

/**
 * Load every devtools_page in this window's session, so their panels register.
 * Cheap enough to do on demand (usually zero or one extension).
 */
async function discover(windowRecord) {
    let session = null;
    try {
        const spaces = require('./spaces');
        session = spaces.sessionFor(windowRecord.spaceId || '1');
    }
    catch (e) { log.debug('devtools-ext', 'discover', e); }
    const found = candidates(session || require('electron').session.defaultSession);
    for (const ext of found)
        await ensureHost(windowRecord, ext, session);
    return listPanels();
}

/** Show a registered panel in the side panel column. */
async function openPanel(windowRecord, panelId, windowManager) {
    const panel = listPanels().find(p => p.id === panelId);
    if (!panel)
        throw new Error('no such panel');
    const sidePanel = require('./side-panel');
    sidePanel.setOptions(panel.extensionId, { path: panel.pagePath, enabled: true });
    return sidePanel.open(panel.extensionId, {}, windowManager);
}

/**
 * True only for a devtools_page view this module loaded. chrome.devtools.* IPC
 * must come from one of these: every extension page and worker can reach the
 * raw bridge, and inspectedWindow.eval runs arbitrary code in a tab.
 */
function isHostSender(sender) {
    if (!sender) return false;
    for (const record of hosts.values())
        if (record.view?.webContents === sender && !sender.isDestroyed()) return true;
    return false;
}

/**
 * The tab a devtools page is inspecting — always the active one, and only a
 * web page: never an internal page (Settings, the NTP…), whose preloads carry
 * privileged bridges such as password reveal.
 */
function inspectedTab(windowRecord) {
    try {
        const wc = windowRecord?.tabs?.tab(windowRecord.tabs.activeTabIndex)?.view?.webContents || null;
        return wc && /^https?:/i.test(wc.getURL()) ? wc : null;
    }
    catch { return null; }
}

function teardown(windowRecord) {
    for (const [id, record] of hosts) {
        try { windowRecord?.window?.contentView?.removeChildView(record.view); }
        catch (e) { log.debug('devtools-ext', 'remove a devtools page', e); }
        try { record.view.webContents.close(); }
        catch (e) { log.debug('devtools-ext', 'close a devtools page', e); }
        hosts.delete(id);
    }
}

module.exports = { discover, listPanels, registerPanel, openPanel, inspectedTab, isHostSender, teardown, candidates };
