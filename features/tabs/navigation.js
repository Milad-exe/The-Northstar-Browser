'use strict';
// back and forward. they use navigation-history.js and not the page's own history
// so if you swap a tab's view, add to that history and don't reset it
 // mixed into Tabs, `this` is the Tabs instance
const log = require('../log');
const { pathToFileURL } = require('url');
const { resolveAppFile } = require('../../app-paths');
const { sanitizeUrl } = require('../url-security');
const { internalHistoryEntry } = require('./internal-page');
const tabRecord = require('./tab-record');

// native back is instant and keeps scroll and form state
// only used if the engine's next entry is the same url, otherwise load it
function nativeHistoryHas(tab, url, dir) {
    try {
        const nav = tab.webContents.navigationHistory;
        if (!nav)
            return false;
        if (dir < 0 && !nav.canGoBack())
            return false;
        if (dir > 0 && !nav.canGoForward())
            return false;
        const target = nav.getActiveIndex() + dir;
        const len = typeof nav.length === 'function' ? nav.length() : nav.length;
        if (target < 0 || target >= len)
            return false;
        const entry = nav.getEntryAtIndex(target);
        return !!entry && entry.url === url;
    }
    catch {
        return false;
    }
}

// an entry can be a token like 'home', which isn't a url, so look up its file
// Settings opens in its own tab. `dir` (-1/+1) allows native back/forward
function loadHistoryEntry(self, index, tab, url, dir = 0) {
    const internal = internalHistoryEntry(url);
    if (internal && !internal.inPlace) {
        self.openInternalPage(internal.type, internal.section);
        return;
    }
    if (internal?.type === 'home') {
        self._loadNewTabPage(index); // keeps #private for a private tab
        return;
    }
    const target = internal
        ? pathToFileURL(resolveAppFile(internal.file)).href + (internal.section ? '#' + internal.section : '')
        : url;
    tab.setNavigatingProgrammatically(true);
    if (dir < 0 && nativeHistoryHas(tab, target, -1))
        tab.webContents.navigationHistory.goBack();
    else if (dir > 0 && nativeHistoryHas(tab, target, 1))
        tab.webContents.navigationHistory.goForward();
    else
        tab.webContents.loadURL(target);
    self.updateTab(index, { url });
}

module.exports = {
    loadEntry(index, url) {
        loadHistoryEntry(this, index, this.tab(index)?.view, url);
    },
    goBack(index) {
        if (this.records.has(index)) {
            const tab = this.tab(index)?.view;
            const previousUrl = this.navigationHistory.goBack(index);
            // 'newtab' is only the root, there's nothing to go back to. 'home' is a real page
            if (previousUrl && previousUrl !== 'newtab') {
                loadHistoryEntry(this, index, tab, previousUrl, -1);
                this.sendNavigationUpdate(index);
            }
        }
    },
    goForward(index) {
        if (this.records.has(index)) {
            const tab = this.tab(index)?.view;
            const nextUrl = this.navigationHistory.goForward(index);
            const isPriv = this.tab(index)?.private;
            if (nextUrl && nextUrl !== 'newtab') {
                loadHistoryEntry(this, index, tab, nextUrl, 1);
            }
            else if (nextUrl === 'newtab') {
                tab.setNavigatingProgrammatically(true);
                this._loadBlank(tab);
                this.updateTab(index, { url: 'newtab' });
            }
            this.sendNavigationUpdate(index);
        }
    },
    // middle click on Back/Forward, opens it in the background with a copy of the history
    // `which`: 'back', 'forward' or an index
    openHistoryInNewTab(index, which) {
        if (!this.records.has(index))
            return null;
        const h = this.navigationHistory.getHistory(index);
        if (!h || !Array.isArray(h.entries) || !h.entries.length)
            return null;
        const pos = h.entries.findIndex(e => e.index === h.currentIndex);
        const at = which === 'back' ? pos - 1
            : which === 'forward' ? pos + 1
                : which === 'current' ? pos
                : h.entries.findIndex(e => e.index === Number(which));
        const target = h.entries[at];
        if (pos < 0 || !target || !target.data || target.data === 'newtab')
            return null;
        const record = tabRecord.capture(this, index);
        const here = at === pos;
        return tabRecord.open(this, {
            ...record, url: target.data, title: target.title || (here ? record.title : ''),
            historyIndex: at, scroll: here ? record.scroll : 0, page: here ? record.page : null,
        }, { as: 'duplicate', after: index, activate: false });
    },
    // right after it, with its history and scroll position. pin, name and icon stay on the original
    duplicateTab(index) {
        const idx = this.openHistoryInNewTab(index, 'current');
        if (idx != null)
            this.showTab(idx);
        return idx;
    },
    openSource(view) {
        const url = view?.webContents.getURL();
        if (/^https?:/i.test(url || ''))
            this.showTab(this.openFromPage(view, 'view-source:' + url, new URL(url).hostname));
    },
    // same privacy and container as the page it came from, returns the index
    openFromPage(view, url, title = null) {
        return this.createLazyTab(sanitizeUrl(url), title, false, !!view?.isPrivate, true, true, view?.containerId || null);
    },
    goToHistoryIndex(index, historyIndex) {
        if (!this.records.has(index))
            return;
        const tab = this.tab(index)?.view;
        const url = this.navigationHistory.goToIndex(index, historyIndex);
        if (url === null)
            return;
        tab.setNavigatingProgrammatically(true);
        if (url && url !== 'newtab') {
            loadHistoryEntry(this, index, tab, url);
        }
        else {
            const isPriv = this.tab(index)?.private;
            this._loadBlank(tab);
            this.updateTab(index, { url: 'newtab' });
        }
        this.sendTabUpdate(index, tab, this.tab(index)?.url);
        this.sendNavigationUpdate(index);
    },
    reload(index, { ignoreCache = false } = {}) {
        if (this.records.has(index)) {
            const tab = this.tab(index)?.view;
            // on the crash or error page, reload the site and not that page
            const failed = this._standInFor?.(tab);
            if (failed) {
                tab.webContents.loadURL(failed);
                return;
            }
            if (ignoreCache)
                tab.webContents.reloadIgnoringCache();
            else
                tab.webContents.reload();
            setTimeout(() => {
                this.sendNavigationUpdate(index);
            }, 100);
        }
    },
    canGoBack(index) {
        if (this.records.has(index)) {
            const canGoBack = this.navigationHistory.canGoBack(index);
            return canGoBack;
        }
        return false;
    },
    canGoForward(index) {
        if (this.records.has(index)) {
            const canGoForward = this.navigationHistory.canGoForward(index);
            return canGoForward;
        }
        return false;
    },
};
