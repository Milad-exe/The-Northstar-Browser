'use strict';
// everything we know about a tab, tabs.records has one per tab
// tabs.tab(index): undefined if it closed
// tabs.updateTab(index, changes): does nothing if it closed
// capture(tabs, index): a copy to keep
// open(tabs, record, { as }): makes a tab from one
// sessionRow(tabs, index): what goes in the session file
// a new field only has to be added in this file
const log = require('../log');
const i18n = require('../i18n');
const { INTERNAL_PAGES, internalHistoryEntry } = require('./internal-page');

// per tab, in the session file
const MAX_SAVED_HISTORY = 25;

// what comes along when a tab is moved, duplicated etc.
// the page, history, scroll position, privacy and logins always do
// own: pin, custom name and icon
// folder: if it still exists. not when moving, folders belong to a window
// live: the running page and its "reload every"
// lazy: loads when it's first shown
const CARRIES = {
    move: { own: true, live: true },
    duplicate: {},
    reopen: { own: true, folder: true },
    restore: { own: true, folder: true, lazy: true },
};

// sealed, so a typo in a field name throws
const BLANK = Object.freeze({
    view: null,
    url: 'newtab', // last url, or a token for our own pages
    workspace: '1', // space it was opened in
    container: null, // container id, can't change
    private: false, // can't change
    pinned: false,
    home: null, // url a pinned tab goes back to
    label: null, // set by the user, instead of the page title
    icon: null, // set by the user, instead of the favicon
    folder: null, // folder id
    scroll: 0, // scrollY
    lastActive: null, // when it was last the active tab
    reading: false,
    article: null, // can be the html of a whole article
    articleUrl: null, // url to go back to
    searchFrom: null, // for a tab search, the tab it was opened from
});

function add(tabs, index, view, details = {}) {
    const record = Object.assign(Object.seal({ ...BLANK, view }), details);
    tabs.records.set(index, record);
    return record;
}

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
    // the page is gone, but its title was kept
    if (view._closeTitle)
        return view._closeTitle;
    if (view.webContents?.isDestroyed?.())
        return view.lazyTitle || url || '';
    return tabs.computeDisplayTitleFor(index) || i18n.t('tab.untitled');
}

// null if there's no such tab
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

function sessionRow(tabs, index, { keepHistory = true } = {}) {
    const { page, private: _private, reloadEvery, history, historyIndex, ...row } = capture(tabs, index);
    // an Essential comes back at its own page, so its history and scroll position don't apply
    const home = tabs._essentialHomeOfTab(index);
    if (home)
        return { ...row, url: home, scroll: 0 };
    if (!keepHistory || history.length < 2)
        return row;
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
    // these can't show other pages, so there's no history to keep
    if (page && page.type !== 'home' && (r.page || !page.inPlace))
        return tabs.createTabWithPage(page.file, page.type, INTERNAL_PAGES[page.type].title,
            { section: page.section, insertAfter: after, background: !activate });
    const index = tabs.createTab(after, activate, !!r.private, r.container || null);
    restoreHistory(tabs, index, r);
    // our own pages are a token and not a url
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

// as: 'move' | 'duplicate' | 'reopen' | 'restore'
// after: tab index, -1 = front, null = end
// activate: show it, always true for a move
// livePage: the running page from releasePage
function open(tabs, record, { as, after = null, activate = true, livePage = null } = {}) {
    const carries = CARRIES[as];
    if (!carries)
        throw new Error(`tab record: unknown reason "${as}"`);
    if (!!carries.live !== !!livePage)
        throw new Error('tab record: a moved tab brings its page, and no other does');
    const lazy = !!carries.lazy;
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
        tabs.updateTab(index, { scroll: record.scroll }); // applied once when it loads
    if (lazy && record.seen > 0)
        tabs.tidier.seen.set(index, record.seen);

    if (carries.folder) {
        // createTab already put it in the folder of the tab next to it
        const known = record.folder && tabs.folders.some(f => f.id === record.folder);
        tabs.updateTab(index, { folder: known ? record.folder : null });
    }
    if (carries.own) {
        tabs.updateTab(index, { label: record.label || null, icon: record.icon || null });
        if (record.pinned) {
            tabs.updateTab(index, { pinned: true, home: record.home || null });
            if (!carries.folder)
                tabs.updateTab(index, { folder: null });
            tabs.mainWindow.webContents.send('pin-tab', { index });
        }
    }
    if (carries.live && record.reloadEvery)
        tabs.autoReload.set(index, record.reloadEvery);

    // the row was drawn before we had these, so send them again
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

// call it when the view is gone
function forget(tabs, index) {
    const folder = tabs.tab(index)?.folder;
    tabs.records.delete(index);
    tabs.tidier.seen.delete(index);
    tabs.tabOrder = tabs.tabOrder.filter(i => i !== index);
    if (folder)
        tabs.broadcastFolders();
}

module.exports = { add, onTabs, capture, open, forget, sessionRow, MAX_SAVED_HISTORY };
