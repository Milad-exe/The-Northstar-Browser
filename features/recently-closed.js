'use strict';
// closed tabs and windows, newest first, only in memory
// tabs come from each window's own closedTabHistory
// windows are added when you close one while others stay open, or lose one in a crash
// private windows are never added
const i18n = require('./i18n');
const commands = require('./commands');
const favicons = require('./favicon-store');
const log = require('./log');
const spaceLock = require('./space-lock');

const MAX_WINDOWS = 10;
const MAX_ROWS = 10;
const closedWindows = []; // oldest first, saved window state + closedAt

// don't show tab names from a locked space
const isSpaceOpen = (space) => spaceLock.isOpen(space || '1');
const isWebUrl = (u) => typeof u === 'string' && /^https?:/i.test(u);
const translate = (key, fallback, vars) => {
    const v = i18n.t(key, vars);
    if (v && v !== key)
        return v;
    return vars ? String(fallback).replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : fallback;
};
// '' if we don't have it, never fetches
const iconFor = (url) => {
    try { return favicons.getForHost(new URL(url).host) || ''; }
    catch (e) { return ''; }
};
const truncate = (s, n = 48) => {
    const t = String(s || '').trim();
    return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t;
};

// call it while the tabs still exist
function recordWindow(tabs) {
    if (!tabs || tabs.isPrivateWindow)
        return;
    // leaves out private tabs
    try { addWindow(tabs.buildSerializableState({ all: true })); }
    catch (e) { log.warn('recently-closed', 'could not record a closed window', e); }
}

// { tabs, folders, activeIndex, ... }
function addWindow(state) {
    const all = state?.tabs || [];
    const tabs = all.filter(t => isWebUrl(t?.url));
    if (!tabs.length)
        return;
    closedWindows.push({ ...state, tabs, activeIndex: Math.max(0, tabs.indexOf(all[state.activeIndex])), closedAt: Date.now() });
    while (closedWindows.length > MAX_WINDOWS)
        closedWindows.shift();
}

const nameableTabs = (w) => w.tabs.filter(t => isSpaceOpen(t.workspace));

// newest first
function entries(windowRecord) {
    // private windows shouldn't show the other windows' tabs
    if (windowRecord?.tabs?.isPrivateWindow)
        return [];
    const out = [];
    for (const t of (windowRecord?.tabs?.closedTabHistory || []))
        if (t && isWebUrl(t.url) && isSpaceOpen(t.workspace))
            out.push({ kind: 'tab', item: t, at: t.closedAt || 0 });
    for (const w of closedWindows)
        if (isSpaceOpen(w.profile) && nameableTabs(w).length)
            out.push({ kind: 'window', item: w, at: w.closedAt || 0 });
    // same time = keep the stack order, newest last
    return out.map((e, i) => ({ ...e, i })).sort((a, b) => (b.at - a.at) || (b.i - a.i)).slice(0, MAX_ROWS);
}

function reopenTab(windowRecord, entry) {
    const stack = windowRecord?.tabs?.closedTabHistory;
    if (!stack)
        return;
    // also restores its history, place and folder
    windowRecord.tabs.reopenClosedTab(entry);
}

function reopenWindow(windowManager, entry) {
    const at = closedWindows.indexOf(entry);
    if (at >= 0)
        closedWindows.splice(at, 1);
    const { closedAt, ...state } = entry;
    // if the space was deleted, use the first one
    const { getSpace } = require('./spaces');
    const spaceOrFirst = (space) => (getSpace(space || '1') ? String(space || '1') : '1');
    state.profile = state.activeWorkspace = spaceOrFirst(state.profile);
    state.tabs = state.tabs.map(t => ({ ...t, workspace: spaceOrFirst(t.workspace) }));
    try { windowManager.createWindow(1000, 700, { space: state.profile, restoreState: state }); }
    catch (e) { log.warn('recently-closed', 'could not reopen the window', e); }
}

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
