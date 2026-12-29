'use strict';
/**
 * chrome.history. Our store keeps one entry per URL (most recent visit), so
 * visitCount and the per-visit list are single-visit approximations rather than
 * fabricated.
 */
const extEvents = require('../../features/ext-events');

module.exports = ({ handle, needPerm: requirePermission, spaceIdOf, windowManager }) => {
    const historyStore = (e) => {
        requirePermission(e, 'history');
        return windowManager.historyFor(spaceIdOf(e));
    };
    const toHistoryItem = (e) => ({
        id: e.url,
        url: e.url,
        title: e.title || '',
        lastVisitTime: Date.parse(e.timestamp || 0) || 0,
        visitCount: 1,
        typedCount: 0,
    });
    handle('ext:history.search', async (_e, { text, startTime, endTime, maxResults } = {}) => {
        const all = await historyStore(_e).loadHistory();
        const q = String(text || '').toLowerCase();
        const rows = all.filter((row) => {
            if (q && !(row.url || '').toLowerCase().includes(q) && !(row.title || '').toLowerCase().includes(q))
                return false;
            const t = Date.parse(row.timestamp || 0) || 0;
            if (startTime && t < startTime)
                return false;
            if (endTime && t > endTime)
                return false;
            return true;
        });
        return rows.slice(0, maxResults || 100).map(toHistoryItem);
    });
    handle('ext:history.getVisits', async (_e, { url } = {}) => {
        const all = await historyStore(_e).loadHistory();
        const hit = all.find(r => r.url === url);
        if (!hit)
            return [];
        return [{
                id: url,
                visitId: url,
                visitTime: Date.parse(hit.timestamp || 0) || 0,
                referringVisitId: '0',
                transition: 'link',
            }];
    });
    handle('ext:history.addUrl', async (_e, { url, title } = {}) => {
        if (!url)
            throw new Error('url is required');
        await historyStore(_e).addToHistory(url, title || url, null, null);
        extEvents.historyVisited(url, title, spaceIdOf(_e));
        return true;
    });
    handle('ext:history.deleteUrl', async (_e, { url } = {}) => {
        const store = historyStore(_e);
        const all = await store.loadHistory();
        for (const row of all.filter(x => x.url === url))
            await store.removeFromHistory(row.url, row.timestamp);
        extEvents.broadcast('ext:history.visitRemoved', { allHistory: false, urls: [url] }, spaceIdOf(_e), 'history');
        return true;
    });
    handle('ext:history.deleteRange', async (_e, { startTime, endTime } = {}) => {
        const store = historyStore(_e);
        const all = await store.loadHistory();
        const doomed = all.filter((row) => {
            const t = Date.parse(row.timestamp || 0) || 0;
            return t >= (startTime || 0) && t <= (endTime || Date.now());
        });
        for (const row of doomed)
            await store.removeFromHistory(row.url, row.timestamp);
        store.clearSearchesBetween(startTime || 0, endTime || Date.now());
        extEvents.broadcast('ext:history.visitRemoved', { allHistory: false, urls: doomed.map(r => r.url) }, spaceIdOf(_e), 'history');
        return true;
    });
    handle('ext:history.deleteAll', async (_e) => {
        await historyStore(_e).clearHistory();
        extEvents.broadcast('ext:history.visitRemoved', { allHistory: true, urls: [] }, spaceIdOf(_e), 'history');
        return true;
    });
};
