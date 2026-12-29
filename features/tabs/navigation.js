'use strict';
/**
 * Moving a tab through its own history.
 *
 * Back/forward run off features/navigation-history.js, NOT the webContents'
 * own history — goBack() loads the previous entry itself (CLAUDE.md invariant
 * 9). Anything that replaces a tab's view must append to that tree rather than
 * reinitialising it, which is the reason this is its own file: the rule is
 * easy to miss when it is buried in a 2400-line class.
 */
 /* Mixed into Tabs.prototype at the bottom of features/tabs.js — `this` is the
    Tabs instance and nothing here requires Tabs back. */
const log = require('../log');
const { pathToFileURL } = require('url');
const { resolveAppFile } = require('../../app-paths');
const { sanitizeUrl } = require('../url-security');
const { internalHistoryEntry } = require('./internal-page');
const tabRecord = require('./tab-record');

/* When the custom history tree and Chromium's own session history agree on the
   adjacent entry, move through it with the NATIVE navigation — that restores the
   page from the back/forward cache instantly (no refetch, scroll and form state
   preserved) instead of a full reload. The custom tree stays the source of truth:
   it has already advanced by one step (goBack/goForward mutated it), so we only
   take the fast path when the native entry at that offset is exactly the same
   URL. Any mismatch — a tree that outlived a view replacement (reader/split), a
   restored tab whose native history holds a single entry, a divergent
   forward-truncation — falls through to loadURL, i.e. the previous behaviour.
   So the fast path can only ever make a correct navigation faster, never change
   where it lands. */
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

/* Load one history entry into the tab (`self` is the Tabs instance). An
   internal page is stored as its token ('home'), which is not a URL —
   loadURL('home') was ERR_INVALID_URL, so Back from a site typed on the new-tab
   page hit an error page. Resolve it to its file and load in place; Settings
   (privileged preload, fixed at tab creation) opens as its own tab instead.
   `dir` (-1/+1) allows the native back/forward-cache fast path. */
function loadHistoryEntry(self, index, tab, url, dir = 0) {
    const internal = internalHistoryEntry(url);
    if (internal && !internal.inPlace) {
        self.openInternalPage(internal.type, internal.section);
        return;
    }
    if (internal?.type === 'home') {
        self._loadNewTabPage(index); // keeps a private tab's #private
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
    /** Load a history entry (an address or an internal token) into tab `index`. */
    loadEntry(index, url) {
        loadHistoryEntry(this, index, this.tab(index)?.view, url);
    },
    goBack(index) {
        if (this.records.has(index)) {
            const tab = this.tab(index)?.view;
            const previousUrl = this.navigationHistory.goBack(index);
            // Only navigate to a REAL previous page. The blank tab ('newtab') is
            // the history root, not a destination — going "back" to it is never
            // what the user wants (and canGoBack already refuses it), so a
            // null/'newtab' result is a no-op rather than blanking the tab. The
            // new-tab PAGE ('home') is a destination, and Back returns to it.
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
    /**
     * Middle-click (or Ctrl+click) on Back/Forward: open that entry in a new
     * background tab right after this one, the way other browsers do — with a
     * COPY of this tab's history, standing on that entry, so the new tab's own
     * Back and Forward lead where this one's would. `which` is 'back',
     * 'forward' or a history index. This tab does not move.
     */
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
        // The blank-tab root is not a place (canGoBack refuses it too).
        if (pos < 0 || !target || !target.data || target.data === 'newtab')
            return null;
        const record = tabRecord.capture(this, index);
        const here = at === pos;
        return tabRecord.open(this, {
            ...record, url: target.data, title: target.title || (here ? record.title : ''),
            historyIndex: at, scroll: here ? record.scroll : 0, page: here ? record.page : null,
        }, { as: 'duplicate', after: index, activate: false });
    },
    /**
     * Duplicate a tab the way other browsers do: right after it, with its
     * Back/Forward history and reading position, and shown. The pin, custom
     * name and icon stay with the original.
     */
    duplicateTab(index) {
        const idx = this.openHistoryInNewTab(index, 'current');
        if (idx != null)
            this.showTab(idx);
        return idx;
    },
    /** A web page's source, in front, in a new tab beside the one you are on. */
    openSource(view) {
        const url = view?.webContents.getURL();
        if (/^https?:/i.test(url || ''))
            this.showTab(this.openFromPage(view, 'view-source:' + url, new URL(url).hostname));
    },
    /** Open `url` in a tab behind the page `view` it was picked on, and as that
     *  page is: from a private page privately, from a profile signed in to it (what
     *  a click on a link does). Returns the new tab's index. */
    openFromPage(view, url, title = null) {
        return this.createLazyTab(sanitizeUrl(url), title, false, !!view?.isPrivate, true, true, view?.containerId || null);
    },
    // Jump straight to a history entry (back/forward long-press dropdown)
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
            // On the crash or error page, Reload means "try the site again":
            // reloading the stand-in page itself just showed it again.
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
