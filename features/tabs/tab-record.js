'use strict';
/**
 * The tab record — everything that makes a tab that tab, in one plain object.
 *
 * A window keeps one live record per tab in `tabs.records` (index → record),
 * and it is the only copy of these details:
 *
 *   tabs.tab(index)                 the live record, undefined when it closed
 *   tabs.updateTab(index, changes)  change it; nothing happens once it closed,
 *                                   so a late page event cannot revive a tab
 *   add(tabs, index, view, details) a new tab's record
 *
 * A tab used to be moved, duplicated, reopened and restored by six pieces of
 * code that each copied the details they remembered, so each lost different
 * ones (a private tab came out normal, a reopened tab forgot its space and its
 * name). They all go through here instead:
 *
 *   capture(tabs, index)            the record of an open tab
 *   open(tabs, record, { as })      a tab made from a record; returns its index
 *   forget(tabs, index)             drop a closed tab's details
 *   sessionRow(tabs, index)         the record as the session file keeps it
 *
 * `as` says why, and CARRIES says what comes along. A new per-tab detail is
 * added in this file and nowhere else.
 *
 * What capture() returns is a copy to keep: the live record without what dies
 * with the page, plus { title, page, seen, reloadEvery,
 * history: [{url,title}], historyIndex }. A session row is that without the
 * live-only fields, so session files written before this module still open.
 */
const log = require('../log');
const i18n = require('../i18n');
const { INTERNAL_PAGES, internalHistoryEntry } = require('./internal-page');

/** Back/forward entries kept per tab in the session file. */
const MAX_SAVED_HISTORY = 25;

/* What each way of opening a record brings along, besides the page itself, its
   history, reading position, privacy and logins, which always come.
     own     the pin, custom name and icon
     folder  its folder, if that still exists (a move leaves it: folders belong
             to a window; a duplicate gets its neighbour's from createTab)
     live    the page itself, still running, and its "reload every…"
     lazy    the page loads when it is first shown */
const CARRIES = {
    move: { own: true, live: true },
    duplicate: {},
    reopen: { own: true, folder: true },
    restore: { own: true, folder: true, lazy: true },
};

/* A tab nobody has touched. Records are sealed, so a misspelt detail throws
   instead of being kept somewhere nothing reads. */
const BLANK = Object.freeze({
    view: null, // its live WebContentsView
    url: 'newtab', // last committed address, or an internal page's token
    workspace: '1', // the space it was opened in
    container: null, // container id, fixed when it was made
    private: false, // fixed when it was made
    pinned: false,
    home: null, // the address a pinned tab resets to
    label: null, // the user's own name, over the page title
    icon: null, // the user's own icon, over the favicon
    folder: null, // folder id
    scroll: 0, // last reported scrollY, for restore and waking
    lastActive: null, // when it was last the active tab
    reading: false, // the reader view is showing
    article: null, // what the reader shows; can hold a whole article's HTML
    articleUrl: null, // the address the reader goes back to
    searchFrom: null, // a tab-search page: the tab it was opened from
});

/** Start the record of a new tab. */
function add(tabs, index, view, details = {}) {
    const record = Object.assign(Object.seal({ ...BLANK, view }), details);
    tabs.records.set(index, record);
    return record;
}

/** Mixed into Tabs.prototype. */
const onTabs = {
    tab(index) {
        return this.records.get(index);
    },
    updateTab(index, changes) {
        const record = this.records.get(index);
        if (record)
            Object.assign(record, changes);
    },
};

const pageOf = (url) => (url && url !== 'newtab' ? internalHistoryEntry(url) : null);

function historyOf(tabs, index) {
    const h = tabs.navigationHistory.getHistory(index);
    if (!h || !Array.isArray(h.entries) || !h.entries.length)
        return { history: [], historyIndex: 0 };
    const entries = h.entries.slice().sort((a, b) => a.index - b.index);
    const at = entries.findIndex(e => e.index === h.currentIndex);
    return {
        history: entries.map(e => ({ url: e.data, title: e.title || null })),
        historyIndex: at === -1 ? entries.length - 1 : at,
    };
}

function titleOf(tabs, index, { view, url }) {
    // A page asked to close first is gone by now; its title was kept.
    if (view._closeTitle)
        return view._closeTitle;
    if (view.webContents?.isDestroyed?.())
        return view.lazyTitle || url || '';
    return tabs.computeDisplayTitleFor(index) || i18n.t('tab.untitled');
}

/** A copy of open tab `index`'s record to keep, or null when there is no such tab. */
function capture(tabs, index) {
    const record = tabs.tab(index);
    if (!record)
        return null;
    const { view, url, lastActive, reading, article, articleUrl, searchFrom, ...kept } = record;
    return {
        ...kept,
        url: url || 'newtab',
        title: titleOf(tabs, index, record),
        page: view.pageType || null,
        seen: tabs.tidier.seenAt(index),
        reloadEvery: tabs.autoReload?.get(index) || 0,
        ...historyOf(tabs, index),
    };
}

/** Tab `index` as the session file keeps it. */
function sessionRow(tabs, index, { keepHistory = true } = {}) {
    const { page, private: _private, reloadEvery, history, historyIndex, ...row } = capture(tabs, index);
    /* An Essential comes back at its OWN page, not three links deep into
       wherever it was left last night — a pin that reverts to the url it was
       pinned at. Its back/forward tree and reading position go with it, since
       they describe a session that has ended. */
    const home = tabs._essentialHomeOfTab(index);
    if (home)
        return { ...row, url: home, scroll: 0 };
    if (!keepHistory || history.length < 2)
        return row;
    // Capped: a very long history is not worth an unbounded state file.
    const start = Math.max(0, history.length - MAX_SAVED_HISTORY);
    return { ...row, history: history.slice(start), historyIndex: Math.max(0, historyIndex - start) };
}

function openView(tabs, r, { lazy, after, activate, livePage }) {
    if (livePage) {
        const index = tabs.adoptPage(livePage, r, after);
        restoreHistory(tabs, index, r);
        return index;
    }
    if (lazy)
        return tabs.createLazyTab(r.url, r.title, !!r.pinned, !!r.private, false, false, r.container || null, r.workspace || '1');
    const page = pageOf(r.url);
    // Settings and the other page tabs run on a preload fixed when the view is
    // made, and never show anything else — so no history goes with them.
    if (page && page.type !== 'home' && (r.page || !page.inPlace))
        return tabs.createTabWithPage(page.file, page.type, INTERNAL_PAGES[page.type].title,
            { section: page.section, insertAfter: after, background: !activate });
    const index = tabs.createTab(after, activate, !!r.private, r.container || null);
    restoreHistory(tabs, index, r);
    // A web page loads the ordinary way: the tree already stands on its
    // address, so nothing is added. An internal entry is a token, not a URL.
    if (page)
        tabs.loadEntry(index, r.url);
    else if (r.url && r.url !== 'newtab')
        tabs.loadUrl(index, r.url);
    return index;
}

function restoreHistory(tabs, index, r) {
    if (Array.isArray(r.history) && r.history.length)
        tabs.navigationHistory.restoreTab(index, r.history, r.historyIndex || 0);
}

/**
 * Open a tab from `record` in this window's current space (a restored one goes
 * to its own). Returns the new tab's index.
 *
 *   as        'move' | 'duplicate' | 'reopen' | 'restore'
 *   after     the tab it lands after, -1 for the front, null for the end
 *   activate  show it (a moved tab always is)
 *   livePage  a moved tab's page, from releasePage (./live-page.js)
 */
function open(tabs, record, { as, after = null, activate = true, livePage = null } = {}) {
    const carries = CARRIES[as];
    if (!carries)
        throw new Error(`tab record: unknown reason "${as}"`);
    if (!!carries.live !== !!livePage)
        throw new Error('tab record: a moved tab brings its page, and no other does');
    const lazy = !!carries.lazy;
    // An exact place, not "opened from" the neighbour: no opener run.
    const placed = after !== null && as !== 'duplicate';
    if (placed)
        tabs._openerChain = null;
    const index = openView(tabs, record, { lazy, after, activate, livePage });
    if (placed)
        tabs._openerChain = null;
    const tab = tabs.tab(index).view;
    if (lazy && record.history?.length > 1)
        restoreHistory(tabs, index, record);

    if (record.scroll > 0)
        tabs.updateTab(index, { scroll: record.scroll }); // applied once, on load
    if (lazy && record.seen > 0)
        tabs.tidier.seen.set(index, record.seen);

    if (carries.folder) {
        // Set or cleared: createTab put it in its neighbour's folder.
        const known = record.folder && tabs.folders.some(f => f.id === record.folder);
        tabs.updateTab(index, { folder: known ? record.folder : null });
    }
    if (carries.own) {
        tabs.updateTab(index, { label: record.label || null, icon: record.icon || null });
        if (record.pinned) {
            tabs.updateTab(index, { pinned: true, home: record.home || null });
            if (!carries.folder)
                tabs.updateTab(index, { folder: null }); // its new neighbour's
            tabs.mainWindow.webContents.send('pin-tab', { index });
        }
    }
    if (carries.live && record.reloadEvery)
        tabs.autoReload.set(index, record.reloadEvery);

    // The row was drawn before any of that was known: draw it again, with the
    // record's title until the page reports its own.
    if (!lazy && !livePage && record.title)
        tab.lazyTitle = record.title;
    if (!lazy || (carries.own && (record.label || record.icon)))
        tabs.sendTabUpdate(index, tab, record.url, record.title, tab._favicon);
    if (!lazy) {
        tabs.sendNavigationUpdate(index);
        setImmediate(() => tabs.broadcastFolders());
    }
    return index;
}

/** Drop every detail kept for tab `index`; its view is already gone. */
function forget(tabs, index) {
    const folder = tabs.tab(index)?.folder;
    tabs.records.delete(index);
    tabs.tidier.seen.delete(index);
    tabs.tabOrder = tabs.tabOrder.filter(i => i !== index);
    if (folder)
        tabs.broadcastFolders();
}

module.exports = { add, onTabs, capture, open, forget, sessionRow, MAX_SAVED_HISTORY };
