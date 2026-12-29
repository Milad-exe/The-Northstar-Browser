/**
 * IPC handlers — extension management (Settings page).
 *
 * Browser-action buttons/popups are handled by the <browser-action-list>
 * element (electron-chrome-extensions), the chrome.* APIs by ipc/ext-api/.
 */
const log = require('../features/log');
const { dialog } = require('electron');
const { definePanel } = require('../features/panel');
const extensions = require('../features/extensions');
const extEvents = require('../features/ext-events');
const { attachGapHandlers, registerFrameGapHandlers } = require('./ext-api');
const WEB_STORE_URL = 'https://chromewebstore.google.com/';
// ── Toolbar panel (puzzle icon) ──
const { W_MD } = require('../features/overlay-bounds');
const { isTrustedInternalSender } = require('../features/ipc-guard');
// Mirrors renderer/ExtensionsPanel/styles.css + the shared panel anatomy: a
// --bar-h head, a --row-h foot over its divider, two-line rows, and an empty
// state that needs more than one row's worth of room to read as a sentence.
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
    onClose: (wd) => wd.window.webContents.send('extensions-panel-closed'),
});

function register(ipcMain, { wm }) {
    // Extension pages (popups, options) reach the gap layer over the global
    // ipcMain; service workers get their own router in attachGapHandlers.
    extEvents.setWindowManager(wm);
    /* Hand the gap layer DOWN to features/extensions. It used to reach up and
       require this module at call time, which made features depend on ipc —
       the inverse of how these layers are meant to sit, and the one edge every
       circular dependency in the tree passed through. */
    try { extensions.setGapHandlers(attachGapHandlers); }
    catch (e) { log.debug('extensions', 'setGapHandlers', e); }
    registerFrameGapHandlers(ipcMain, wm);
    extensions.onChanged(() => {
        // Open Settings pages too: they are tabs, not the chrome, and never
        // heard about a change — a Settings tab restored at startup showed
        // "No extensions installed" for good, and Remove looked like it did
        // nothing because the list never redrew.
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
        for (const wd of wm.getAllWindows()) {
            try {
                wd.window.webContents.send('extensions-changed');
            }
            catch (e) { log.debug('extensions', 'register', e); }
            panel.send(wd, 'extensions-data', listWithPinned());
        }
    });
    // Side panel: Chrome opens it on the toolbar action click when the extension
    // called setPanelBehavior({openPanelOnActionClick:true}). The renderer has to
    // decide synchronously to beat the library's own click handling, so the set
    // of such extensions is pushed to it rather than queried per click.
    const sidePanelFeature = require('../features/side-panel');
    const pushBehavior = (ids) => {
        for (const wd of wm.getAllWindows()) {
            try { wd.window.webContents.send('ext-sidepanel-behavior', ids); }
            catch (e) { log.debug('extensions', 'pushBehavior', e); }
        }
    };
    sidePanelFeature.onBehaviorChanged(pushBehavior);
    ipcMain.handle('side-panel-behavior-get', () => sidePanelFeature.openOnActionClickIds());
    ipcMain.handle('side-panel-open-for', async (_e, extensionId) => {
        try {
            await sidePanelFeature.open(extensionId, {}, wm);
            return { ok: true };
        }
        catch (err) {
            return { ok: false, error: err.message };
        }
    });
    // Side panel — closed from its own header strip, or by the chrome UI.
    ipcMain.handle('side-panel-close', (_e) => {
        const sidePanel = require('../features/side-panel');
        let wd = wm.getWindowByWebContents(_e.sender);
        if (!wd) {
            for (const w of wm.getAllWindows()) {
                if (w.sidePanelHeader?.webContents === _e.sender) {
                    wd = w;
                    break;
                }
            }
        }
        return sidePanel.close(wd);
    });
    // Synchronous because chrome.devtools.inspectedWindow.tabId is a plain
    // property an extension reads the moment its devtools page runs.
    ipcMain.on('ext:devtools.tabIdSync', (e) => {
        let id = -1;
        try {
            const wd = wm.getMostRecentlyFocusedWindow?.() || wm.getPrimaryWindow?.();
            id = wd?.tabs?.tab(wd.tabs.activeTabIndex)?.view?.webContents?.id ?? -1;
        }
        catch (e) { log.debug('extensions', 'ext:devtools.tabIdSync', e); }
        e.returnValue = id;
    });
    // DevTools-panel extensions: load their devtools_page so panels register,
    // then show a chosen panel in the side panel column.
    ipcMain.handle('devtools-panels-list', async (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender) || wm.getPrimaryWindow();
        if (!wd)
            return [];
        try { return await require('../features/devtools-ext').discover(wd); }
        catch (err) {
            console.error('devtools-panels-list:', err.message);
            return [];
        }
    });
    ipcMain.handle('devtools-panel-open', async (_e, panelId) => {
        const wd = wm.getWindowByWebContents(_e.sender) || wm.getPrimaryWindow();
        try { return await require('../features/devtools-ext').openPanel(wd, panelId, wm); }
        catch (err) {
            return { ok: false, error: err.message };
        }
    });
    // Installing/removing/toggling extensions is a trusted-surface action:
    // answer only the app's own internal pages, never web or local-file content.
    const extTrusted = (e, channel) => {
        if (isTrustedInternalSender(e.sender))
            return true;
        log.warn('extensions', `blocked ${channel} from untrusted sender`);
        return false;
    };
    ipcMain.handle('extensions-list', () => listWithPinned());
    ipcMain.handle('extensions-remove', (_e, id) => extTrusted(_e, 'extensions-remove') ? extensions.remove(id) : false);
    ipcMain.handle('extensions-set-enabled', (_e, id, enabled) => extTrusted(_e, 'extensions-set-enabled') ? extensions.setEnabled(id, enabled) : false);
    ipcMain.handle('extensions-open-options', (_e, id) => extTrusted(_e, 'extensions-open-options') ? extensions.openOptions(id) : false);
    // Install by Chrome Web Store ID or URL.
    ipcMain.handle('extensions-install-id', async (_e, idOrUrl) => {
        if (!extTrusted(_e, 'extensions-install-id')) return { ok: false, error: 'blocked' };
        try {
            const info = await extensions.installById(idOrUrl);
            return { ok: true, ...info };
        }
        catch (err) {
            return { ok: false, error: err.message };
        }
    });
    // mode: 'unpacked' (folder) | 'crx' (file)
    ipcMain.handle('extensions-add', async (_e, mode) => {
        if (!extTrusted(_e, 'extensions-add')) return { canceled: true };
        const wd = wm.getWindowByWebContents(_e.sender);
        const parent = wd?.window;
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
    // Open the Chrome Web Store and bring it into focus. If a store tab is
    // already open in the window, switch to it instead of opening another.
    ipcMain.handle('extensions-open-store', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd?.tabs)
            return false;
        for (const [idx, { url }] of wd.tabs.records) {
            if (typeof url === 'string' && url.includes('chromewebstore.google.com')) {
                try {
                    wd.tabs.showTab(idx);
                    wd.window.focus();
                }
                catch (e) { log.debug('extensions', 'extensions-open-store', e); }
                return true;
            }
        }
        const idx = wd.tabs.createLazyTab(WEB_STORE_URL, 'Chrome Web Store', false, false, true, true);
        try {
            wd.tabs.showTab(idx);
            wd.window.focus();
        }
        catch (e) { log.debug('extensions', 'extensions-open-store', e); }
        return true;
    });
    // Chrome clicks / page clicks dismiss an open action popup.
    ipcMain.handle('extensions-close-action-popup', () => {
        extensions.closePopups();
        return true;
    });
    // standard pinning: missing key = pinned (extensions land in the
    // toolbar on install; unpinning moves them into the puzzle panel only).
    const pinnedMap = () => wm.persistence.get('extPinned') || {};
    const listWithPinned = () => {
        const pinned = pinnedMap();
        return extensions.list().map(row => ({ ...row, pinned: pinned[row.id] !== false }));
    };
    ipcMain.handle('extensions-set-pinned', (_e, id, pinned) => {
        const map = { ...pinnedMap(), [id]: !!pinned };
        wm.persistence.set('extPinned', map);
        for (const wd of wm.getAllWindows()) {
            try {
                wd.window.webContents.send('ext-pinned-changed', map);
            }
            catch (e) { log.debug('extensions', 'extensions-set-pinned', e); }
            panel.send(wd, 'extensions-data', listWithPinned());
        }
        return true;
    });
    // Panel row click — activate the extension's action in the chrome page
    // (opens its popup / fires its onClicked), exactly's panel.
    ipcMain.handle('extensions-activate', (_e, id) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return false;
        panel.close(wd);
        try {
            wd.window.webContents.send('ext-activate-action', id);
        }
        catch (e) { log.debug('extensions', 'extensions-activate', e); }
        return true;
    });
    // Toggle the panel under the puzzle toolbar button. Returns the new state.
    ipcMain.handle('extensions-panel-toggle', (_e, anchor) => {
        extensions.closePopups(); // opening the panel dismisses any action popup
        const items = listWithPinned();
        // DevTools panels get their own rows, so they count toward the
        // height — otherwise the section opens below the fold.
        let extraRows = 0;
        try { extraRows = require('../features/devtools-ext').listPanels().length; }
        catch (e) { log.debug('extensions', 'extensions-panel-toggle', e); }
        return panel.toggle(wm.getWindowByWebContents(_e.sender), {
            anchor, height: heightFor(items.length + extraRows),
            show: (wc) => wc.send('extensions-data', items),
        });
    });
    // The panel measures its own rendered height and asks to be resized. Rows
    // are not a uniform height (the DevTools section adds a header plus rows),
    // so a count-based estimate clipped the last row.
    ipcMain.handle('extensions-panel-height', (_e, height) => panel.resize(wm.getWindowByWebContents(_e.sender), {
        height: Math.max(80, Math.min(MAX_PANEL_H, Math.ceil(height) + 2)),
    }));
    // Called from the chrome renderer OR from inside the panel itself.
    ipcMain.handle('extensions-panel-close', (_e) => panel.close(wm.getWindowByWebContents(_e.sender)));
}

module.exports = { register };
