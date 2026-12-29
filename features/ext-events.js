// sends history and bookmark events to extensions, for the user's changes too
// lives here because features/ can't require ipc/
// bookmarks are diffed against a snapshot instead of hooking every place that edits them
'use strict';
const log = require('./log');
const { hasPermission } = require('./ext-permissions');

// worker -> space id, it only hears about its own space
const workers = new Map();
// kept here because the callers don't have it
let windowManager = null;
function setWindowManager(manager) { windowManager = manager; }

function addWorker(sw, spaceId) {
    workers.set(sw, String(spaceId || '1'));
}
// also spaces with just an extension page open, a popup can listen while its worker is asleep
function activeSpaceIds() {
    const out = new Set(workers.values());
    try {
        const { webContents } = require('electron');
        for (const wc of webContents.getAllWebContents()) {
            let url = '';
            try { url = wc.getURL() || ''; }
            catch { continue; }
            if (!url.startsWith('chrome-extension://'))
                continue;
            out.add(windowManager ? String(windowManager.spaceIdOf(wc)) : '1');
        }
    }
    catch (e) { log.debug('ext-events', 'activeSpaceIds', e); }
    return out;
}

// workers and open extension pages, a popup listens on the same channel
// `perm` skips extensions that didn't ask for that permission
function broadcast(channel, data, spaceId, perm) {
    const isAllowed = (extId, session) => !perm || hasPermission(extId, perm, session);
    for (const [sw, workerSpace] of [...workers]) {
        if (sw.isDestroyed()) {
            workers.delete(sw);
            continue;
        }
        if (spaceId != null && workerSpace !== String(spaceId))
            continue;
        let extId = null;
        try { extId = new URL(sw.scope).hostname; }
        catch { continue; }
        if (!isAllowed(extId, sw.session))
            continue;
        try { sw.send(channel, data); }
        catch { workers.delete(sw); }
    }
    try {
        const { webContents } = require('electron');
        for (const wc of webContents.getAllWebContents()) {
            let url = '';
            try { url = wc.getURL() || ''; }
            catch { continue; }
            if (!url.startsWith('chrome-extension://'))
                continue;
            if (spaceId != null && windowManager && String(windowManager.spaceIdOf(wc)) !== String(spaceId))
                continue;
            if (perm && !isAllowed(new URL(url).hostname, wc.session))
                continue;
            try { wc.send(channel, data); }
            catch (e) { log.debug('ext-events', 'send to an extension page', e); }
        }
    }
    catch (e) { log.debug('ext-events', 'broadcast', e); }
}

function toHistoryItem(entry) {
    return {
        id: entry.url,
        url: entry.url,
        title: entry.title || '',
        lastVisitTime: Date.parse(entry.timestamp || 0) || Date.now(),
        visitCount: 1,
        typedCount: 0,
    };
}
function historyVisited(url, title, spaceId) {
    if (!workers.size || !url)
        return;
    broadcast('ext:history.visited', toHistoryItem({ url, title, timestamp: new Date().toISOString() }), spaceId, 'history');
}
// { allHistory, urls }, same shape as chrome.history.onVisitRemoved
function historyRemoved(info, spaceId) {
    broadcast('ext:history.visitRemoved', info, spaceId, 'history');
}

const ROOT_ID = '0';
const BAR_ID = '1';

function toNode(item, parentId, index) {
    const node = {
        id: String(item.id),
        parentId,
        index,
        title: item.title || '',
        dateAdded: item.addedAt || 0,
    };
    if (item.type === 'folder') {
        node.children = (item.children || [])
            .filter(c => c.type !== 'divider')
            .map((c, i) => toNode(c, String(item.id), i));
        node.dateGroupModified = item.addedAt || 0;
    }
    else {
        node.url = item.url;
    }
    return node;
}

// extensions expect a tree rooted at '0', ours is a flat list
async function barNode(store) {
    const items = await store.getAll();
    return {
        id: BAR_ID,
        parentId: ROOT_ID,
        index: 0,
        title: 'Bookmarks Bar',
        children: items.filter(i => i.type !== 'divider').map((i, idx) => toNode(i, BAR_ID, idx)),
    };
}

function flatten(node, out = []) {
    out.push(node);
    for (const c of node.children || [])
        flatten(c, out);
    return out;
}

// space id -> Map(id -> snapshot)
const snapshots = new Map();

function snapshotOf(bar) {
    const m = new Map();
    for (const n of flatten(bar)) {
        if (n.id === BAR_ID)
            continue;
        m.set(n.id, { title: n.title, url: n.url, parentId: n.parentId, index: n.index, node: n });
    }
    return m;
}

// diffs against the last call and sends the events. call after any bookmark change
async function bookmarksChanged() {
    if (!windowManager)
        return;
    for (const spaceId of activeSpaceIds()) {
        let bar;
        try { bar = await barNode(windowManager.bookmarksFor(spaceId)); }
        catch { continue; }
        const next = snapshotOf(bar);
        const prev = snapshots.get(spaceId);
        snapshots.set(spaceId, next);
        if (!prev)
            continue; // first run, nothing to compare with
        for (const [id, cur] of next) {
            const old = prev.get(id);
            if (!old) {
                broadcast('ext:bookmarks.created', { id, node: cur.node }, spaceId, 'bookmarks');
                continue;
            }
            if (old.title !== cur.title || old.url !== cur.url)
                broadcast('ext:bookmarks.changed', { id, info: { title: cur.title, url: cur.url } }, spaceId, 'bookmarks');
            if (old.parentId !== cur.parentId || old.index !== cur.index) {
                broadcast('ext:bookmarks.moved', {
                    id,
                    info: { parentId: cur.parentId, index: cur.index, oldParentId: old.parentId, oldIndex: old.index },
                }, spaceId, 'bookmarks');
            }
        }
        for (const [id, old] of prev) {
            if (!next.has(id))
                broadcast('ext:bookmarks.removed', { id, info: { parentId: old.parentId, index: old.index, node: old.node } }, spaceId, 'bookmarks');
        }
    }
}

// otherwise the first edit looks like everything was just created
async function primeBookmarks(spaceId) {
    if (!windowManager || snapshots.has(String(spaceId)))
        return;
    try { snapshots.set(String(spaceId), snapshotOf(await barNode(windowManager.bookmarksFor(spaceId)))); }
    catch (e) { log.debug('ext-events', 'primeBookmarks', e); }
}

module.exports = {
    setWindowManager, addWorker, broadcast, activeSpaceIds,
    toHistoryItem, historyVisited, historyRemoved,
    toNode, barNode, flatten, bookmarksChanged, primeBookmarks,
    ROOT_ID, BAR_ID,
};
