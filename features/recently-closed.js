'use strict';
/**
 * Recently closed — the tabs and windows you closed, newest first, so any of
 * them can be brought back (not just the last tab, which is all Ctrl+Shift+T
 * reaches).
 *
 * Tabs: each window already keeps its own stack (Tabs.closedTabHistory, last
 * 20, every entry stamped with closedAt). Windows: a window closed BY HAND
 * while others stay open is recorded here with its tabs, in order. Closing the
 * last window ends the session instead (session restore brings that back), and
 * private windows are never recorded — private means nothing to bring back.
 * Windows lost in a crash and not reopened land here too (session-recovery.js).
 * In memory only: this is "since you started the browser", like the native
 * browsers' list.
 */
const i18n = require('./i18n');
const commands = require('./commands');
const favicons = require('./favicon-store');
const log = require('./log');
const spaceLock = require('./space-lock');

const MAX_WINDOWS = 10;
const MAX_ROWS = 10;
const closedWindows = []; // oldest first: a window's saved state (Tabs.buildSerializableState) + closedAt

// A locked space keeps its tabs' names to itself until it is opened.
const isSpaceOpen = (space) => spaceLock.isOpen(space || '1');
const isWebUrl = (u) => typeof u === 'string' && /^https?:/i.test(u);
const translate = (key, fallback, vars) => {
    const v = i18n.t(key, vars);
    if (v && v !== key)
        return v;
    return vars ? String(fallback).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : fallback;
};
/** The cached favicon for a page's site ('' when none) — never a fetch. */
const iconFor = (url) => {
    try { return favicons.getForHost(new URL(url).host) || ''; } // host, as the store keys it
    catch (e) { return ''; }
};
/** A title short enough for a menu row. */
const truncate = (s, n = 48) => {
    const t = String(s || '').trim();
    return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t;
};

/** Remember a window being closed (call while its tabs still exist). */
function recordWindow(tabs) {
    if (!tabs || tabs.isPrivateWindow)
        return;
    // Its web tabs (never its private ones), with everything a restart keeps.
    try { addWindow(tabs.buildSerializableState({ all: true })); }
    catch (e) { log.warn('recently-closed', 'could not record a closed window', e); }
}

/** Add a window by its saved state ({ tabs, folders, activeIndex, … }). */
function addWindow(state) {
    const all = state?.tabs || [];
    const tabs = all.filter(t => isWebUrl(t?.url));
    if (!tabs.length)
        return;
    closedWindows.push({ ...state, tabs, activeIndex: Math.max(0, tabs.indexOf(all[state.activeIndex])), closedAt: Date.now() });
    while (closedWindows.length > MAX_WINDOWS)
        closedWindows.shift();
}

/** The tabs of a closed window that may be named right now. */
const nameableTabs = (w) => w.tabs.filter(t => isSpaceOpen(t.workspace));

/** Newest-first entries for `windowRecord`: its closed tabs and every closed window. */
function entries(windowRecord) {
    // A private window keeps nothing to bring back, and must not surface the
    // normal windows' history either.
    if (windowRecord?.tabs?.isPrivateWindow)
        return [];
    const out = [];
    for (const t of (windowRecord?.tabs?.closedTabHistory || []))
        if (t && isWebUrl(t.url) && isSpaceOpen(t.workspace))
            out.push({ kind: 'tab', item: t, at: t.closedAt || 0 });
    for (const w of closedWindows)
        if (isSpaceOpen(w.profile) && nameableTabs(w).length)
            out.push({ kind: 'window', item: w, at: w.closedAt || 0 });
    // Stable: equal timestamps keep their stack order (newest last → reversed).
    return out.map((e, i) => ({ ...e, i })).sort((a, b) => (b.at - a.at) || (b.i - a.i)).slice(0, MAX_ROWS);
}

function reopenTab(windowRecord, entry) {
    const stack = windowRecord?.tabs?.closedTabHistory;
    if (!stack)
        return;
    // Tabs.reopenClosedTab takes it off the stack and restores its history,
    // place and folder — not just its address.
    windowRecord.tabs.reopenClosedTab(entry);
}

function reopenWindow(windowManager, entry) {
    const at = closedWindows.indexOf(entry);
    if (at >= 0)
        closedWindows.splice(at, 1);
    const { closedAt, ...state } = entry;
    // Tabs of a space deleted since come back in the first one.
    const { getSpace } = require('./spaces');
    const spaceOrFirst = (space) => (getSpace(space || '1') ? String(space || '1') : '1');
    state.profile = state.activeWorkspace = spaceOrFirst(state.profile);
    state.tabs = state.tabs.map(t => ({ ...t, workspace: spaceOrFirst(t.workspace) }));
    try { windowManager.createWindow(1000, 700, { space: state.profile, restoreState: state }); }
    catch (e) { log.warn('recently-closed', 'could not reopen the window', e); }
}

/**
 * The menu template: "Reopen closed tab", then the list. Each row reopens that
 * one entry; a window row reopens the whole window.
 */
function template(windowRecord, windowManager) {
    const rows = entries(windowRecord);
    const out = [commands.menuItem('reopenClosedTab', { tabs: windowRecord?.tabs })];
    if (!rows.length) {
        out.push({ type: 'separator' }, { label: translate('closed.empty', 'Nothing closed yet'), enabled: false });
        return out;
    }
    out.push({ type: 'separator' });
    for (const e of rows) {
        if (e.kind === 'tab') {
            out.push({ label: truncate(e.item.title || e.item.url), iconUrl: iconFor(e.item.url), click: () => reopenTab(windowRecord, e.item) });
        }
        else {
            const named = nameableTabs(e.item), n = named.length;
            const label = n === 1
                ? translate('closed.window1', 'Window: {title}', { title: truncate(named[0].title, 44) })
                : translate('closed.windowN', 'Window: {title} and {more} more', { title: truncate(named[0].title, 36), more: n - 1 });
            out.push({ label, iconUrl: iconFor(named[0].url), click: () => reopenWindow(windowManager, e.item) });
        }
    }
    return out;
}

module.exports = { recordWindow, addWindow, entries, template, reopenTab, reopenWindow, _closedWindows: closedWindows };
