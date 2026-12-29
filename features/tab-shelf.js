'use strict';
/**
 * The tab shelf: two lists of tabs that are no longer open but not lost.
 *
 *  - archive  — tabs auto-archived after sitting unused (features/tabs/archive.js),
 *               like Arc's archive. Newest first, the last MAX_ARCHIVE kept.
 *  - sessions — sets of tabs you saved to reopen later ("Save tabs as session"
 *               in tab search), like Vivaldi's saved sessions.
 *
 * Both are searched from tab search (Ctrl+Shift+A). Stored in
 * userData/tab-shelf.json, encrypted like the other stores that hold browsing
 * (features/json-store.js). Private tabs and windows never reach either list.
 */
const path = require('path');
const crypto = require('crypto');
const { app } = require('electron');
const { createJsonStore } = require('./json-store');

const MAX_ARCHIVE = 200;
const MAX_SESSIONS = 50;
const MAX_SESSION_TABS = 200;

let data = null; // { archive: [{ id, url, title, space, at }], sessions: [{ id, name, at, tabs:[{url,title}] }] }
const store = createJsonStore({
    name: 'tab-shelf',
    file: () => path.join(app.getPath('userData'), 'tab-shelf.json'),
    serialize: () => data,
    encrypted: true,
    mode: 0o600,
    delayMs: 300,
});

const isWebUrl = (u) => typeof u === 'string' && /^https?:/i.test(u);
const newId = () => crypto.randomBytes(6).toString('hex');
const toSavedTab = (t) => ({ url: String(t.url), title: String(t.title || '').slice(0, 300) });

function load() {
    if (data)
        return data;
    const v = store.load(null) || {};
    data = {
        archive: Array.isArray(v.archive) ? v.archive.filter(a => a && isWebUrl(a.url)) : [],
        sessions: Array.isArray(v.sessions) ? v.sessions.filter(s => s && Array.isArray(s.tabs)) : [],
    };
    return data;
}

/** Put a closed-by-archive tab on the shelf. Returns its entry. */
function archive({ url, title, space }, now = Date.now()) {
    if (!isWebUrl(url))
        return null;
    const d = load();
    // One row per page: archiving it again moves it to the top.
    d.archive = d.archive.filter(a => a.url !== url);
    const entry = { id: newId(), ...toSavedTab({ url, title }), space: space != null ? String(space) : null, at: now };
    d.archive.unshift(entry);
    d.archive.length = Math.min(d.archive.length, MAX_ARCHIVE);
    store.save();
    return entry;
}

/** Save a set of tabs; blank/non-web tabs are skipped. Null when none qualify. */
function saveSession(name, tabs, now = Date.now()) {
    const list = (tabs || []).filter(t => t && isWebUrl(t.url)).slice(0, MAX_SESSION_TABS).map(toSavedTab);
    if (!list.length)
        return null;
    const d = load();
    const entry = { id: newId(), name: String(name || '').trim().slice(0, 120) || 'Session', at: now, tabs: list };
    d.sessions.unshift(entry);
    d.sessions.length = Math.min(d.sessions.length, MAX_SESSIONS);
    store.save();
    return entry;
}

/** Take an entry off the shelf (either list). Returns it, or null. */
function take(id) {
    const d = load();
    for (const key of ['archive', 'sessions']) {
        const i = d[key].findIndex(e => e.id === id);
        if (i >= 0) {
            const [e] = d[key].splice(i, 1);
            store.save();
            return e;
        }
    }
    return null;
}

function find(id) {
    const d = load();
    return d.archive.find(e => e.id === id) || d.sessions.find(e => e.id === id) || null;
}

const list = () => {
    const d = load();
    return { archive: d.archive.slice(), sessions: d.sessions.map(s => ({ ...s, tabs: s.tabs.slice() })) };
};


// ── Window-side helpers (given a window's data; used by IPC and shortcuts) ──

/** The web tabs of a window's active space, in the order the sidebar draws them. */
function spaceTabs(windowRecord) {
    const tabs = windowRecord?.tabs;
    if (!tabs)
        return [];
    let idxs = null;
    try { idxs = windowRecord.shortcuts?._orderedTabIndexes?.(); }
    catch { idxs = null; }
    if (!Array.isArray(idxs))
        idxs = tabs.tabsInSpace ? tabs.tabsInSpace(tabs.spaceId) : [...tabs.records.keys()];
    const out = [];
    for (const i of idxs) {
        if (tabs.tab(i)?.private)
            continue;
        const url = String(tabs.tab(i)?.url || '');
        if (!isWebUrl(url))
            continue;
        const tab = tabs.tab(i)?.view;
        let title = tab?.lazyTitle || '';
        try { title = tab?.webContents?.getTitle?.() || title; }
        catch { /* keep the lazy title */ }
        out.push({ url, title });
    }
    return out;
}

/** "Save tabs as session": the active space's tabs, named for the space and
 *  the time. Null in a private window, or when there's nothing to save. */
function saveSpace(windowRecord, now = Date.now()) {
    if (!windowRecord?.tabs || windowRecord.tabs.isPrivateWindow)
        return null;
    let space = '';
    try { space = require('./spaces').getSpace(windowRecord.tabs.spaceId)?.name || ''; }
    catch { space = ''; }
    const when = new Date(now).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return saveSession(space ? `${space} · ${when}` : when, spaceTabs(windowRecord), now);
}

/** Open a shelf entry in the window: an archived tab comes off the shelf and
 *  opens; a saved session opens all its tabs and stays saved. The first tab
 *  is shown; the rest load when you visit them. */
function openEntry(windowRecord, id) {
    const tabs = windowRecord?.tabs;
    const entry = find(id);
    if (!tabs || !entry)
        return false;
    const savedTabs = entry.tabs || [entry];
    let first = null;
    for (const { url, title } of savedTabs) {
        if (!isWebUrl(url))
            continue;
        const idx = tabs.createLazyTab(url, title || url, false, false, false, true);
        if (first == null)
            first = idx;
    }
    if (!entry.tabs)
        take(id);
    if (first != null)
        tabs.showTab(first);
    return first != null;
}

/** Tests only: forget the in-memory copy. */
const _reset = (v = { archive: [], sessions: [] }) => { data = v; };

module.exports = { archive, saveSession, take, find, list, spaceTabs, saveSpace, openEntry, MAX_ARCHIVE, _reset };
