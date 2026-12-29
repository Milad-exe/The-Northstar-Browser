'use strict';
// light or dark for pages, and the background behind them
// mixed into Tabs, `this` is the Tabs instance
const { isAppFileUrl } = require('../../app-paths');
const log = require('../log');
const pageGround = require('./page-ground');
const { parseInternalToken } = require('./internal-page');

module.exports = {
    _applyTabBackground(tab, urlOrType) {
        // websites get a white background, ones w/o their own expect it
        // our pages stay see-through, and so do websites until the first paint so nothing flashes
        const t = urlOrType || 'newtab';
        pageGround.apply(tab, t === 'newtab' || !!parseInternalToken(t) || isAppFileUrl(t));
    },
    repaintTabBackgrounds() {
        for (const [idx, { view: tab }] of this.records)
            this._applyTabBackground(tab, this.tab(idx)?.url);
    },
    _colorSchemeMode() {
        try {
            return require('../theme-runtime').lookForWc(this.mainWindow.webContents).mode === 'light' ? 'light' : 'dark';
        }
        catch (e) { log.debug('tabs', '_colorSchemeMode', e); return 'dark'; }
    },
    _emulateColorScheme(tab, mode) {
        const wc = tab && tab.webContents;
        if (!wc || wc.isDestroyed())
            return;
        try {
            if (!wc.debugger.isAttached())
                wc.debugger.attach('1.3');
        }
        catch (e) { log.debug('tabs', 'colour scheme attach', e); return; }
        wc.debugger.sendCommand('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: mode }],
        }).catch((e) => log.debug('tabs', 'colour scheme send', e));
    },
    _markColorSchemeRendered(tab) {
        const mode = this._colorSchemeMode();
        if (tab) tab._renderedMode = mode;
        this._emulateColorScheme(tab, mode);
    },
    // CSS dark mode changes live, but some sites (YouTube, Google) only check it on load
    // so reload the active tab if it was rendered in the other mode
    applyColorSchemeAll() {
        const mode = this._colorSchemeMode();
        for (const [idx, { view: tab }] of this.records) {
            this._emulateColorScheme(tab, mode);
            if (idx !== this.activeTabIndex)
                continue;
            const wc = tab.webContents;
            const url = (wc && !wc.isDestroyed() && wc.getURL()) || '';
            if (/^https?:/i.test(url) && tab._renderedMode !== undefined && tab._renderedMode !== mode) {
                tab._renderedMode = mode;   // set it first, or did-navigate does this again
                try { wc.reload(); }
                catch (e) { log.debug('tabs', 'colour scheme reload', e); }
            }
        }
    },
};
