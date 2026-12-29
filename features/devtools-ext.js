// Electron ignores devtools_page, so React/Vue DevTools etc. install but do nothing
// we load that page in a hidden view (?__inkDevtools=1 tells the preload to add the API)
// and show its panels in our side panel. inspectedWindow.eval runs on the active tab
// elements/sources sidebars, getResources and network HAR can't work, there's no access
// to the real DevTools. the sidebar setters do nothing and getHAR is empty
'use strict';
const log = require('./log');
const { WebContentsView } = require('electron');

const hosts = new Map();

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

// the view is never shown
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
    // it needs to be in a window to get a renderer, so park it off screen
    view.setBounds({ x: -10000, y: -10000, width: 1, height: 1 });
    try { windowRecord.window.contentView.addChildView(view); }
    catch (e) { log.debug('devtools-ext', 'ensureHost', e); }
    const url = `chrome-extension://${ext.id}/${ext.page}?__inkDevtools=1`;
    try { await view.webContents.loadURL(url); }
    catch (e) { console.error(`[devtools] ${ext.id}: ${e.message}`); }
    return record;
}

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

// across all extensions
function listPanels() {
    const out = [];
    for (const record of hosts.values())
        out.push(...record.panels.map(p => ({ ...p, extensionName: record.name })));
    return out;
}

// usually zero or one extension, so cheap enough to do on demand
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

async function openPanel(windowRecord, panelId, windowManager) {
    const panel = listPanels().find(p => p.id === panelId);
    if (!panel)
        throw new Error('no such panel');
    const sidePanel = require('./side-panel');
    sidePanel.setOptions(panel.extensionId, { path: panel.pagePath, enabled: true });
    return sidePanel.open(panel.extensionId, {}, windowManager);
}

// every extension page can reach the bridge and eval runs code in a tab,
// so only take calls from a view we loaded
function isHostSender(sender) {
    if (!sender) return false;
    for (const record of hosts.values())
        if (record.view?.webContents === sender && !sender.isDestroyed()) return true;
    return false;
}

// always the active tab, and only web pages: internal ones have preloads that can reveal passwords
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
