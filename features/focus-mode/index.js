const log = require('../log');
const { applyGrayscale, removeGrayscale } = require('./grayscale');
const { pauseMedia } = require('./media');
const { getFocusInjectionForUrl, getShortformInjectionForUrl } = require('./injections');
class FocusMode {
    state; // keyed by window id
    shortformEnabled;
    constructor() {
        // keyed by window id -> { active: bool }
        this.state = new Map();
        this.shortformEnabled = false;
    }
    isActive(windowRecord) {
        return this.state.get(windowRecord.id)?.active ?? false;
    }
    setShortformEnabled(windowManager, enabled) {
        this.shortformEnabled = !!enabled;
        if (!windowManager || typeof windowManager.getAllWindows !== 'function')
            return;
        windowManager.getAllWindows().forEach(windowRecord => {
            if (!windowRecord?.tabs)
                return;
            if (this.isActive(windowRecord))
                return;
            if (this.shortformEnabled)
                this.applyShortformToAll(windowRecord);
            else
                this.clearShortformFromAll(windowRecord);
        });
    }
    enable(windowRecord) {
        this.state.set(windowRecord.id, { active: true });
        this.applyToAll(windowRecord, true);
        if (windowRecord.window && !windowRecord.window.isDestroyed()) {
            windowRecord.window.webContents.send('focus-mode-changed', true);
        }
    }
    disable(windowRecord) {
        this.state.set(windowRecord.id, { active: false });
        this.applyToAll(windowRecord, false);
        if (windowRecord.window && !windowRecord.window.isDestroyed()) {
            windowRecord.window.webContents.send('focus-mode-changed', false);
        }
    }
    toggle(windowRecord) {
        if (this.isActive(windowRecord)) {
            this.disable(windowRecord);
        }
        else {
            this.enable(windowRecord);
        }
    }
    // Called from Tabs when a new tab finishes loading
    applyToTab(windowRecord, tabWebContents, url) {
        if (this.isActive(windowRecord)) {
            this.applyGrayscale(tabWebContents);
            this.injectFocus(tabWebContents, url);
            return;
        }
        if (this.shortformEnabled) {
            this.injectShortform(tabWebContents, url);
        }
    }
    applyGrayscale(wc) {
        applyGrayscale(wc);
    }
    removeGrayscale(wc) {
        removeGrayscale(wc);
    }
    injectFocus(wc, url) {
        const js = getFocusInjectionForUrl(url || '');
        if (js) {
            try {
                wc.executeJavaScript(js);
            }
            catch (e) { log.debug('focus-mode', 'injectFocus', e); }
        }
    }
    injectShortform(wc, url) {
        const js = getShortformInjectionForUrl(url || '');
        if (js) {
            try {
                wc.executeJavaScript(js);
            }
            catch (e) { log.debug('focus-mode', 'injectShortform', e); }
        }
    }
    applyShortformToAll(windowRecord) {
        if (!windowRecord.tabs)
            return;
        windowRecord.tabs.records.forEach(({ view: tab }) => {
            if (!tab.webContents || tab.webContents.isDestroyed())
                return;
            const url = tab.webContents.getURL ? tab.webContents.getURL() : '';
            this.injectShortform(tab.webContents, url);
        });
    }
    clearShortformFromAll(windowRecord) {
        if (!windowRecord.tabs)
            return;
        windowRecord.tabs.records.forEach(({ view: tab }, index) => {
            if (!tab.webContents || tab.webContents.isDestroyed())
                return;
            const url = tab.webContents.getURL ? tab.webContents.getURL() : '';
            if (!getShortformInjectionForUrl(url))
                return;
            if (windowRecord.tabs.activeTabIndex === index) {
                tab.webContents.reload();
            }
            else {
                tab.needsReloadForShortform = true;
            }
        });
    }
    applyToAll(windowRecord, enable) {
        if (!windowRecord.tabs)
            return;
        windowRecord.tabs.records.forEach(({ view: tab }, index) => {
            if (!tab.webContents || tab.webContents.isDestroyed())
                return;
            if (enable) {
                this.applyGrayscale(tab.webContents);
                pauseMedia(tab.webContents);
                const url = tab.webContents.getURL ? tab.webContents.getURL() : '';
                this.injectFocus(tab.webContents, url);
                pauseMedia(tab.webContents);
                return;
            }
            this.removeGrayscale(tab.webContents);
            const url = tab.webContents.getURL ? tab.webContents.getURL() : '';
            const needsReload = !!getFocusInjectionForUrl(url);
            if (needsReload) {
                if (windowRecord.tabs.activeTabIndex === index) {
                    tab.webContents.reload();
                }
                else {
                    tab.needsReloadForFocusMode = true;
                }
                return;
            }
            if (this.shortformEnabled) {
                this.injectShortform(tab.webContents, url);
            }
        });
    }
}

module.exports = new FocusMode();