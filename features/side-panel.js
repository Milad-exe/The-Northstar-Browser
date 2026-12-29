/**
 * chrome.sidePanel — a dockable panel on the right of the page area.
 *
 * Chrome renders extension side panels beside the page, not over it, so this
 * genuinely reserves layout space rather than floating an overlay: Tabs keeps a
 * `sidePanelWidth` that getTabBounds() subtracts, and the page view shrinks.
 *
 * Two native views make up the panel, because a WebContentsView cannot be
 * nested inside another one's DOM:
 *   windowRecord.sidePanelHeader  our own title + close strip (renderer/SidePanel)
 *   windowRecord.sidePanel        the extension's page, in that space's session
 *
 * Both must stay listed in raiseFloatingViews() and getWindowByWebContents().
 */
'use strict';
const log = require('./log');
const { WebContentsView } = require('electron');
const { createOverlayView } = require('./overlay-view');

const PANEL_WIDTH = 340;
const HEADER_H = 34;
// Vertical gap between the header strip and the extension's page.
//
// Electron's setBorderRadius takes ONE radius for all four corners, so the page
// view cannot round only its bottom. Butting it straight under the header left
// 10px notches at the seam where the shell showed through. Separating them
// slightly instead makes both read as rounded cards, which is what the rest of
// the shell does anyway.
const HEADER_GAP = 6;

// extension id → { path, enabled, tabPaths: Map(tabId → path) }
const options = new Map();
// extension id → openPanelOnActionClick
const behavior = new Map();
// Notified whenever the set of "clicking the toolbar button opens a panel"
// extensions changes, so the renderer can decide synchronously on click.
const listeners = new Set();
function onBehaviorChanged(fn) { listeners.add(fn); }
function _emit() {
    const ids = openOnActionClickIds();
    for (const fn of listeners) {
        try { fn(ids); }
        catch (e) { log.debug('side-panel', 'tell a listener', e); }
    }
}
/** Extensions whose action click should open the side panel instead of a popup. */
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
    _emit(); // a path arriving can make an action click meaningful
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

/** Resolve the page an extension wants shown, honouring per-tab overrides. */
function pathFor(extensionId, tabId) {
    const r = record(extensionId);
    if (!r.enabled)
        return null;
    const p = (tabId != null ? r.tabPaths.get(Number(tabId)) : undefined) ?? r.path;
    return p || null;
}

/**
 * How wide the panel may actually be. On a narrow window the full width would
 * squeeze the page card to nothing, so never take more than 40% of the content.
 */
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

/** Build (or reuse) the two views and dock them. */
async function open(extensionId, o = {}, windowManager) {
    const windowRecord = _activeWindow(windowManager);
    if (!windowRecord?.window)
        throw new Error('no window');
    const rel = pathFor(extensionId, o.tabId);
    if (!rel)
        throw new Error('No side panel path set for this extension');
    const url = `chrome-extension://${extensionId}/${String(rel).replace(/^\/+/, '')}`;

    // The panel page has to run in the session its extension is loaded into,
    // or chrome.* inside it resolves to nothing.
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
        // Keep the load promise: the title is sent below, and a send that lands
        // before the page is ready is silently dropped.
        windowRecord.sidePanelHeaderReady = new Promise((res) => {
            header.webContents.once('did-finish-load', () => res());
        });
    }
    // Rebuild the content view when the session changes — a view's session is
    // fixed at construction, and the user may have switched spaces.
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
    // Title for the header strip.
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

/** Position both views in the column the page layout has reserved. */
function layout(windowRecord) {
    if (!windowRecord?.sidePanelOpen || !windowRecord.window || !windowRecord.tabs)
        return;
    // getTabBounds() has already reserved PANEL_WIDTH on the right, so the
    // column starts exactly where the page ends. GAP keeps the two cards apart.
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

/**
 * Re-clamp the reserved width before the page bounds are computed. Tabs calls
 * this at the top of resizeAllTabs(), so a window resize never lays the page
 * out against a stale panel width.
 */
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
