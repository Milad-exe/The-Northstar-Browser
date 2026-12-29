// the toolbar buttons and popups come from <browser-action-list>, the chrome.* APIs from ipc/ext-api/
const log = require('../features/log');
const { dialog } = require('electron');
const { definePanel } = require('../features/panel');
const extensions = require('../features/extensions');
const extEvents = require('../features/ext-events');
const { attachGapHandlers, registerFrameGapHandlers } = require('./ext-api');
const WEB_STORE_URL = 'https://chromewebstore.google.com/';
const { W_MD } = require('../features/overlay-bounds');
const { isTrustedInternalSender } = require('../features/ipc-guard');
// keep in sync with renderer/ExtensionsPanel/styles.css
const HEAD_H = 48;
const FOOT_H = 41;
const ITEM_H = 58;
const EMPTY_H = 108;
const MAX_PANEL_H = 500;
const heightFor = (count) => Math.min(MAX_PANEL_H, HEAD_H + FOOT_H + (count > 0 ? count * ITEM_H + 8 : EMPTY_H));
const panel = definePanel({
    name: 'extensions',
    field: 'extensionsPanel',
    preload: 'extensions-panel-preload.js',
    page: 'renderer/ExtensionsPanel/index.html',
    width: W_MD,
    height: heightFor(0),
    onClose: (windowRecord) => windowRecord.window.webContents.send('extensions-panel-closed'),
});

function register(ipcMain, { windowManager }) {
    // service workers get theirs in attachGapHandlers
    extEvents.setWindowManager(windowManager);
    // passed down so features/ doesn't have to require ipc/, that was a circular dependency
    try { extensions.setGapHandlers(attachGapHandlers); }
    catch (e) { log.debug('extensions', 'setGapHandlers', e); }
    registerFrameGapHandlers(ipcMain, windowManager);
    extensions.onChanged(() => {
        // Settings pages are tabs, so they need telling separately or their list never updates
        try {
            const { webContents } = require('electron');
            for (const wc of webContents.getAllWebContents()) {
                try {
                    if (!wc.isDestroyed() && /\/renderer\/Settings\/index\.html/i.test(wc.getURL()) && isTrustedInternalSender(wc))
                        wc.send('extensions-changed');
                }
                catch (e) { log.debug('extensions', 'notify settings page', e); }
            }
        }
        catch (e) { log.debug('extensions', 'notify settings pages', e); }
        for (const windowRecord of windowManager.getAllWindows()) {
            try {
                windowRecord.window.webContents.send('extensions-changed');
            }
            catch (e) { log.debug('extensions', 'register', e); }
            panel.send(windowRecord, 'extensions-data', listWithPinned());
        }
    });
    // the renderer has to decide sync, before the library handles the click, so send it the list up front
    const sidePanelFeature = require('../features/side-panel');
    const pushBehavior = (ids) => {
        for (const windowRecord of windowManager.getAllWindows()) {
            try { windowRecord.window.webContents.send('ext-sidepanel-behavior', ids); }
            catch (e) { log.debug('extensions', 'pushBehavior', e); }
        }
    };
    sidePanelFeature.onBehaviorChanged(pushBehavior);
    ipcMain.handle('side-panel-behavior-get', () => sidePanelFeature.openOnActionClickIds());
    ipcMain.handle('side-panel-open-for', async (_e, extensionId) => {
        try {
            await sidePanelFeature.open(extensionId, {}, windowManager);
            return { ok: true };
        }
        catch (err) {
            return { ok: false, error: err.message };
        }
    });
    ipcMain.handle('side-panel-close', (_e) => {
        const sidePanel = require('../features/side-panel');
        let windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord) {
            for (const w of windowManager.getAllWindows()) {
                if (w.sidePanelHeader?.webContents === _e.sender) {
                    windowRecord = w;
                    break;
                }
            }
        }
        return sidePanel.close(windowRecord);
    });
    // sync because inspectedWindow.tabId is a plain property that gets read as soon as the page runs
    ipcMain.on('ext:devtools.tabIdSync', (e) => {
        let id = -1;
        try {
            const windowRecord = windowManager.getMostRecentlyFocusedWindow?.() || windowManager.getPrimaryWindow?.();
            id = windowRecord?.tabs?.tab(windowRecord.tabs.activeTabIndex)?.view?.webContents?.id ?? -1;
        }
        catch (e) { log.debug('extensions', 'ext:devtools.tabIdSync', e); }
        e.returnValue = id;
    });
    // their devtools_page has to be loaded first, that's what registers the panels
    ipcMain.handle('devtools-panels-list', async (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender) || windowManager.getPrimaryWindow();
        if (!windowRecord)
            return [];
        try { return await require('../features/devtools-ext').discover(windowRecord); }
        catch (err) {
            console.error('devtools-panels-list:', err.message);
            return [];
        }
    });
    ipcMain.handle('devtools-panel-open', async (_e, panelId) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender) || windowManager.getPrimaryWindow();
        try { return await require('../features/devtools-ext').openPanel(windowRecord, panelId, windowManager); }
        catch (err) {
            return { ok: false, error: err.message };
        }
    });
    // our own pages only, not web pages or local files
    const isTrustedExtSender = (e, channel) => {
        if (isTrustedInternalSender(e.sender))
            return true;
        log.warn('extensions', `blocked ${channel} from untrusted sender`);
        return false;
    };
    ipcMain.handle('extensions-list', () => listWithPinned());
    ipcMain.handle('extensions-remove', (_e, id) => isTrustedExtSender(_e, 'extensions-remove') ? extensions.remove(id) : false);
    ipcMain.handle('extensions-set-enabled', (_e, id, enabled) => isTrustedExtSender(_e, 'extensions-set-enabled') ? extensions.setEnabled(id, enabled) : false);
    ipcMain.handle('extensions-open-options', (_e, id) => isTrustedExtSender(_e, 'extensions-open-options') ? extensions.openOptions(id) : false);
    ipcMain.handle('extensions-install-id', async (_e, idOrUrl) => {
        if (!isTrustedExtSender(_e, 'extensions-install-id')) return { ok: false, error: 'blocked' };
        try {
            const info = await extensions.installById(idOrUrl);
            return { ok: true, ...info };
        }
        catch (err) {
            return { ok: false, error: err.message };
        }
    });
    // mode: 'unpacked' (folder) or 'crx' (file)
    ipcMain.handle('extensions-add', async (_e, mode) => {
        if (!isTrustedExtSender(_e, 'extensions-add')) return { canceled: true };
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        const parent = windowRecord?.window;
        const opts = mode === 'crx'
            ? { title: 'Select extension (.crx)', properties: ['openFile'], filters: [{ name: 'Chrome Extension', extensions: ['crx', 'zip'] }] }
            : { title: 'Select unpacked extension folder', properties: ['openDirectory'] };
        try {
            const res = parent ? await dialog.showOpenDialog(parent, opts) : await dialog.showOpenDialog(opts);
            if (res.canceled || !res.filePaths?.length)
                return { canceled: true };
            const info = mode === 'crx'
                ? await extensions.installCrx(res.filePaths[0])
                : await extensions.installUnpacked(res.filePaths[0]);
            return { ok: true, ...info };
        }
        catch (err) {
            return { ok: false, error: err.message };
        }
    });
    // switches to an open store tab if there is one
    ipcMain.handle('extensions-open-store', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord?.tabs)
            return false;
        for (const [idx, { url }] of windowRecord.tabs.records) {
            if (typeof url === 'string' && url.includes('chromewebstore.google.com')) {
                try {
                    windowRecord.tabs.showTab(idx);
                    windowRecord.window.focus();
                }
                catch (e) { log.debug('extensions', 'extensions-open-store', e); }
                return true;
            }
        }
        const idx = windowRecord.tabs.createLazyTab(WEB_STORE_URL, 'Chrome Web Store', false, false, true, true);
        try {
            windowRecord.tabs.showTab(idx);
            windowRecord.window.focus();
        }
        catch (e) { log.debug('extensions', 'extensions-open-store', e); }
        return true;
    });
    ipcMain.handle('extensions-close-action-popup', () => {
        extensions.closePopups();
        return true;
    });
    // no entry = pinned, new extensions go in the toolbar
    const pinnedMap = () => windowManager.persistence.get('extPinned') || {};
    const listWithPinned = () => {
        const pinned = pinnedMap();
        return extensions.list().map(row => ({ ...row, pinned: pinned[row.id] !== false }));
    };
    ipcMain.handle('extensions-set-pinned', (_e, id, pinned) => {
        const map = { ...pinnedMap(), [id]: !!pinned };
        windowManager.persistence.set('extPinned', map);
        for (const windowRecord of windowManager.getAllWindows()) {
            try {
                windowRecord.window.webContents.send('ext-pinned-changed', map);
            }
            catch (e) { log.debug('extensions', 'extensions-set-pinned', e); }
            panel.send(windowRecord, 'extensions-data', listWithPinned());
        }
        return true;
    });
    // same as clicking its toolbar button
    ipcMain.handle('extensions-activate', (_e, id) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord)
            return false;
        panel.close(windowRecord);
        try {
            windowRecord.window.webContents.send('ext-activate-action', id);
        }
        catch (e) { log.debug('extensions', 'extensions-activate', e); }
        return true;
    });
    // returns the new state
    ipcMain.handle('extensions-panel-toggle', (_e, anchor) => {
        extensions.closePopups();
        const items = listWithPinned();
        // the DevTools section adds rows too, count them or it opens cut off
        let extraRows = 0;
        try { extraRows = require('../features/devtools-ext').listPanels().length; }
        catch (e) { log.debug('extensions', 'extensions-panel-toggle', e); }
        return panel.toggle(windowManager.getWindowByWebContents(_e.sender), {
            anchor, height: heightFor(items.length + extraRows),
            show: (wc) => wc.send('extensions-data', items),
        });
    });
    // the panel measures itself, rows vary in height so counting them clipped the last one
    ipcMain.handle('extensions-panel-height', (_e, height) => panel.resize(windowManager.getWindowByWebContents(_e.sender), {
        height: Math.max(80, Math.min(MAX_PANEL_H, Math.ceil(height) + 2)),
    }));
    ipcMain.handle('extensions-panel-close', (_e) => panel.close(windowManager.getWindowByWebContents(_e.sender)));
}

module.exports = { register };
