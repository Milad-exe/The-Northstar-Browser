// chrome.sidePanel, next to the page and not over it
// two views, because one can't be nested in the other's page:
// sidePanelHeader = our title bar, sidePanel = the extension's page
'use strict';
const log = require('./log');
const { WebContentsView } = require('electron');
const { createOverlayView } = require('./overlay-view');

const PANEL_WIDTH = 340;
const HEADER_H = 34;
// setBorderRadius rounds all four corners or none, so touching cards left gaps in the corners
const HEADER_GAP = 6;

// extension id -> { path, enabled, tabPaths: Map(tabId -> path) }
const options = new Map();
// extension id -> openPanelOnActionClick
const behavior = new Map();
// the renderer needs to know this at the moment of the click, so tell it about changes
const listeners = new Set();
function onBehaviorChanged(fn) { listeners.add(fn); }
function _emit() {
    const ids = openOnActionClickIds();
    for (const fn of listeners) {
        try { fn(ids); }
        catch (e) { log.debug('side-panel', 'tell a listener', e); }
    }
}
function openOnActionClickIds() {
    const out = [];
    for (const [id, on] of behavior)
        if (on && pathFor(id, null))
            out.push(id);
    return out;
}

function record(extensionId) {
    let r = options.get(extensionId);
    if (!r) {
        r = { path: null, enabled: true, tabPaths: new Map() };
        options.set(extensionId, r);
    }
    return r;
}

function setOptions(extensionId, o = {}) {
    const r = record(extensionId);
    if (o.tabId != null) {
        if (o.path !== undefined)
            r.tabPaths.set(Number(o.tabId), o.path);
    }
    else {
        if (o.path !== undefined)
            r.path = o.path;
    }
    if (o.enabled !== undefined)
        r.enabled = !!o.enabled;
    _emit(); // it may have something to show now
    return true;
}

function getOptions(extensionId, o = {}) {
    const r = record(extensionId);
    const tabPath = o.tabId != null ? r.tabPaths.get(Number(o.tabId)) : undefined;
    return { path: tabPath ?? r.path ?? undefined, enabled: r.enabled, tabId: o.tabId };
}

function setPanelBehavior(extensionId, o = {}) {
    behavior.set(extensionId, !!o.openPanelOnActionClick);
    _emit();
    return true;
}

// a tab can have its own page
function pathFor(extensionId, tabId) {
    const r = record(extensionId);
    if (!r.enabled)
        return null;
    const p = (tabId != null ? r.tabPaths.get(Number(tabId)) : undefined) ?? r.path;
    return p || null;
}

// never more than 40% of the window
function widthFor(windowRecord) {
    try {
        const content = windowRecord.window.getContentBounds();
        return Math.max(220, Math.min(PANEL_WIDTH, Math.floor(content.width * 0.4)));
    }
    catch { return PANEL_WIDTH; }
}

function _activeWindow(windowManager) {
    return windowManager.getMostRecentlyFocusedWindow?.() || windowManager.getPrimaryWindow?.() || windowManager.getAllWindows?.()[0] || null;
}

async function open(extensionId, o = {}, windowManager) {
    const windowRecord = _activeWindow(windowManager);
    if (!windowRecord?.window)
        throw new Error('no window');
    const rel = pathFor(extensionId, o.tabId);
    if (!rel)
        throw new Error('No side panel path set for this extension');
    const url = `chrome-extension://${extensionId}/${String(rel).replace(/^\/+/, '')}`;

    // has to be the session the extension is loaded in, or chrome.* doesn't work
    let session = null;
    try {
        const spaces = require('./spaces');
        session = spaces.sessionFor(windowRecord.spaceId || '1');
    }
    catch (e) { log.debug('side-panel', 'open', e); }

    if (!windowRecord.sidePanelHeader) {
        const header = createOverlayView(windowRecord.window, {
            preload: 'side-panel-preload.js',
            page: 'renderer/SidePanel/index.html',
            logTag: 'side-panel',
        });
        windowRecord.sidePanelHeader = header;
        // a message sent before the page is ready just gets lost
        windowRecord.sidePanelHeaderReady = new Promise((res) => {
            header.webContents.once('did-finish-load', () => res());
        });
    }
    // a view can't change session, and you may have switched spaces
    if (windowRecord.sidePanel && windowRecord.sidePanelSession !== session) {
        try { windowRecord.window.contentView.removeChildView(windowRecord.sidePanel); }
        catch (e) { log.debug('side-panel', 'remove the old panel', e); }
        try { windowRecord.sidePanel.webContents.close(); }
        catch (e) { log.debug('side-panel', 'close the old panel', e); }
        windowRecord.sidePanel = null;
    }
    if (!windowRecord.sidePanel) {
        const view = new WebContentsView({
            webPreferences: {
                ...(session ? { session } : {}),
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        try { view.setBorderRadius(10); }
        catch (e) { log.debug('side-panel', 'panel corners', e); }
        windowRecord.sidePanel = view;
        windowRecord.sidePanelSession = session;
        windowRecord.window.contentView.addChildView(view);
    }
    if (windowRecord.sidePanelUrl !== url) {
        windowRecord.sidePanelUrl = url;
        try { await windowRecord.sidePanel.webContents.loadURL(url); }
        catch (e) { throw new Error(`side panel failed to load: ${e.message}`); }
    }
    windowRecord.sidePanelExtId = extensionId;
    windowRecord.sidePanelOpen = true;
    if (windowRecord.tabs)
        windowRecord.tabs.sidePanelWidth = widthFor(windowRecord);
    layout(windowRecord);
    try { windowRecord.sidePanel.setVisible(true); }
    catch (e) { log.debug('side-panel', 'show the panel', e); }
    try { windowRecord.sidePanelHeader.setVisible(true); }
    catch (e) { log.debug('side-panel', 'show the header', e); }
    let name = extensionId;
    try {
        const extensions = require('./extensions');
        name = extensions.list().find(r => r.id === extensionId)?.name || extensionId;
    }
    catch (e) { log.debug('side-panel', 'extension name', e); }
    try {
        await windowRecord.sidePanelHeaderReady;
        windowRecord.sidePanelHeader.webContents.send('side-panel-info', { name });
    }
    catch (e) { log.debug('side-panel', 'send the title', e); }
    try { windowRecord.tabs?.resizeAllTabs(); }
    catch (e) { log.debug('side-panel', 'make room for the panel', e); }
    return true;
}

function close(windowRecord) {
    if (!windowRecord?.sidePanelOpen)
        return false;
    windowRecord.sidePanelOpen = false;
    try { windowRecord.sidePanel?.setVisible(false); }
    catch (e) { log.debug('side-panel', 'close', e); }
    try { windowRecord.sidePanelHeader?.setVisible(false); }
    catch (e) { log.debug('side-panel', 'close', e); }
    if (windowRecord.tabs)
        windowRecord.tabs.sidePanelWidth = 0;
    try { windowRecord.tabs?.resizeAllTabs(); }
    catch (e) { log.debug('side-panel', 'close', e); }
    return true;
}

function layout(windowRecord) {
    if (!windowRecord?.sidePanelOpen || !windowRecord.window || !windowRecord.tabs)
        return;
    // getTabBounds() already left room for it on the right
    const GAP = 6;
    const page = windowRecord.tabs.getTabBounds();
    const x = page.x + page.width + GAP;
    const width = Math.max(0, windowRecord.tabs.sidePanelWidth - GAP);
    try {
        windowRecord.sidePanelHeader?.setBounds({ x, y: page.y, width, height: HEADER_H });
        windowRecord.sidePanel?.setBounds({
            x, y: page.y + HEADER_H + HEADER_GAP,
            width,
            height: Math.max(0, page.height - HEADER_H - HEADER_GAP),
        });
    }
    catch (e) { log.debug('side-panel', 'layout', e); }
}

// call before measuring the page, or it uses the old width
function syncWidth(windowRecord) {
    if (windowRecord?.tabs && windowRecord.sidePanelOpen)
        windowRecord.tabs.sidePanelWidth = widthFor(windowRecord);
}

module.exports = {
    setOptions, getOptions, setPanelBehavior,
    onBehaviorChanged, openOnActionClickIds,
    open, close, layout, syncWidth, pathFor,
    PANEL_WIDTH, HEADER_H,
};
