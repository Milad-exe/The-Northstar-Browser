'use strict';
/**
 * chrome.bookmarks. The API's tree is rooted at '0' with fixed folders beneath
 * it; ours is a flat top level. '1' is presented as the bar so extensions that
 * hardcode the well-known ids (most of them do) land somewhere sensible. The
 * tree itself is ext-events.js's, so its events and these agree.
 */
const { webContents } = require('electron');
const log = require('../../features/log');
const extEvents = require('../../features/ext-events');
const { broadcastBookmarksChanged } = require('../utils');
const { ROOT_ID, BAR_ID, flatten } = extEvents;

module.exports = ({ handle, needPerm: requirePermission, spaceIdOf, windowManager }) => {
    const bmStore = (e) => {
        requirePermission(e, 'bookmarks');
        return windowManager.bookmarksFor(spaceIdOf(e));
    };
    // Keep the bookmark bar / bookmarks page in sync when an extension writes.
    const broadcastBookmarks = () => {
        try { broadcastBookmarksChanged(webContents); }
        catch (e) { log.debug('extensions', 'broadcastBookmarks', e); }
    };
    const barNode = async (e) => extEvents.barNode(bmStore(e));
    const findNode = async (e, id) => {
        const bar = await barNode(e);
        return flatten(bar).find(n => n.id === String(id)) || null;
    };
    handle('ext:bookmarks.getTree', async (_e) => [{
            id: ROOT_ID, title: '', children: [await barNode(_e)],
        }]);
    handle('ext:bookmarks.getSubTree', async (_e, { id } = {}) => {
        if (String(id) === ROOT_ID)
            return [{ id: ROOT_ID, title: '', children: [await barNode(_e)] }];
        const n = await findNode(_e, id);
        return n ? [n] : [];
    });
    handle('ext:bookmarks.get', async (_e, { id } = {}) => {
        const ids = Array.isArray(id) ? id : [id];
        const all = flatten(await barNode(_e));
        return ids.map(i => all.find(n => n.id === String(i))).filter(Boolean);
    });
    handle('ext:bookmarks.getChildren', async (_e, { id } = {}) => {
        if (String(id) === ROOT_ID)
            return [await barNode(_e)];
        const n = await findNode(_e, id);
        return n?.children || [];
    });
    handle('ext:bookmarks.getRecent', async (_e, { count } = {}) => {
        return flatten(await barNode(_e)).filter(n => n.url)
            .sort((a, b) => (b.dateAdded || 0) - (a.dateAdded || 0))
            .slice(0, count || 10);
    });
    handle('ext:bookmarks.search', async (_e, { query } = {}) => {
        const q = (typeof query === 'string' ? query : query?.query || '').toLowerCase();
        return flatten(await barNode(_e)).filter(n => n.id !== BAR_ID && (
            (n.title || '').toLowerCase().includes(q) || (n.url || '').toLowerCase().includes(q)));
    });
    // Establish the diff baseline before mutating, or the first change would
    // only set the snapshot and its own event would be lost.
    const ensurePrimed = async (e) => {
        requirePermission(e, 'bookmarks');
        return extEvents.primeBookmarks(spaceIdOf(e));
    };
    handle('ext:bookmarks.create', async (_e, { bookmark } = {}) => {
        await ensurePrimed(_e);
        const store = bmStore(_e);
        const b = bookmark || {};
        const parent = b.parentId && String(b.parentId) !== BAR_ID && String(b.parentId) !== ROOT_ID
            ? String(b.parentId) : null;
        let id;
        if (b.url) {
            await store.add(b.url, b.title || b.url, null);
            const all = await store.getAll();
            id = all.find(x => x.url === b.url)?.id;
            if (parent && id)
                await store.moveIntoFolder(id, parent);
        }
        else {
            id = parent ? await store.addFolderInto(b.title, parent) : await store.addFolder(b.title);
        }
        const node = id ? await findNode(_e, id) : null;
        broadcastBookmarks();
        return node;
    });
    handle('ext:bookmarks.update', async (_e, { id, changes } = {}) => {
        await ensurePrimed(_e);
        await bmStore(_e).updateById(String(id), changes || {});
        const node = await findNode(_e, id);
        broadcastBookmarks();
        return node;
    });
    handle('ext:bookmarks.move', async (_e, { id, dest } = {}) => {
        await ensurePrimed(_e);
        const store = bmStore(_e);
        const target = dest?.parentId ? String(dest.parentId) : BAR_ID;
        if (target === BAR_ID || target === ROOT_ID)
            await store.moveOutOfFolder(String(id), null, null);
        else
            await store.moveIntoFolder(String(id), target);
        const node = await findNode(_e, id);
        broadcastBookmarks();
        return node;
    });
    handle('ext:bookmarks.remove', async (_e, { id } = {}) => {
        await ensurePrimed(_e);
        await bmStore(_e).removeById(String(id));
        broadcastBookmarks();
        return true;
    });
};
