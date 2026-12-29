const log = require('../features/log');
const lifecycle = require('../features/lifecycle');
const { isPlaceholderTitle, isSearchResultUrl } = require('../features/history');
const { addressParts } = require('../features/suggest');
function register(ipcMain, { windowManager }) {
    ipcMain.handle('history-get', async (_e) => {
        try {
            return await windowManager.historyFor(windowManager.spaceIdOf(_e.sender)).loadHistory();
        }
        catch (err) {
            log.warn('history', 'history-get', err);
            return [];
        }
    });
    // worked out here so the page doesn't get a copy of the whole history
    ipcMain.handle('history-top-sites', async (_e, n, exclude) => {
        try {
            return await windowManager.historyFor(windowManager.spaceIdOf(_e.sender)).topSites(n, Array.isArray(exclude) ? exclude : null);
        }
        catch (err) {
            log.warn('history', 'history-top-sites', err);
            return [];
        }
    });
    ipcMain.handle('history-search', async (_e, query, limit = 50) => {
        try {
            const items = await windowManager.historyFor(windowManager.spaceIdOf(_e.sender)).loadHistory();
            if (!query?.trim())
                return [];
            const q = query.trim().toLowerCase();
            // score each entry once and then sort, doing it in the comparator was slow
            const scored = [];
            for (const e of items) {
                const facts = addressFacts(e);
                if (facts.searchResult)
                    continue;
                if (!(e.title || '').toLowerCase().includes(q) && !facts.url.includes(q))
                    continue;
                scored.push([relevanceScore(e, q, facts), e]);
            }
            scored.sort((a, b) => b[0] - a[0]);
            // older entries have a url-like placeholder as their title, blank it so the row
            // doesn't show the url twice
            return scored.slice(0, limit).map(([, e]) => (
                isPlaceholderTitle(e.title, e.url) ? { ...e, title: '' } : e
            ));
        }
        catch (err) {
            console.error('history-search:', err);
            return [];
        }
    });
    ipcMain.handle('remove-history-entry', async (_e, url, timestamp) => {
        try {
            const spaceId = windowManager.spaceIdOf(_e.sender);
            const removed = await windowManager.historyFor(spaceId).removeFromHistory(url, timestamp);
            if (removed)
                lifecycle.emit('history-removed', { allHistory: false, urls: [url], spaceId });
            return removed;
        }
        catch (err) {
            log.warn('history', 'remove-history-entry', err);
            return false;
        }
    });
    ipcMain.handle('open-history-tab', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord?.tabs)
            require('../features/commands').run('history', { tabs: windowRecord.tabs });
    });
}
// parsed once per entry, an entry's url never changes
const addressMemo = new WeakMap();
function addressFacts(entry) {
    const raw = entry.url;
    let facts = addressMemo.get(entry);
    if (!facts || facts.raw !== raw) {
        const { host, path } = addressParts(raw || '');
        facts = { raw, url: (raw || '').toLowerCase(), searchResult: isSearchResultUrl(raw), host, path };
        if (typeof entry === 'object')
            addressMemo.set(entry, facts);
    }
    return facts;
}
// higher is better. a match on the host beats one in the path or title, and shorter paths beat deep
// links, so typing "youtube.com" gives you the site and not some video
// recency is only a small nudge
function relevanceScore(entry, q, { host, path: pathAndQuery }) {
    const t = (entry.title || '').toLowerCase();
    const bareQuery = q.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');

    let score = 0;
    if (host === bareQuery)
        score += 600;             // youtube.com for "youtube.com"
    else if (host.startsWith(bareQuery))
        score += 450;             // youtube.com for "you"
    else if (host.includes(bareQuery))
        score += 250;             // m.youtube.com for "youtube"
    if (t.startsWith(q))
        score += 120;
    else if (t.includes(q))
        score += 60;
    if (!score && pathAndQuery.includes(q))
        score += 30;              // only matched somewhere deep in the url

    // every path segment costs a bit, capped so deep links still show up
    const depth = pathAndQuery.split('/').filter(Boolean).length;
    score -= Math.min(depth, 6) * 25;
    if (pathAndQuery === '' || pathAndQuery === '/')
        score += 90;
    // usually session junk
    if (pathAndQuery.includes('?'))
        score -= 30;
    if (!entry.title)
        score -= 15;

    const ts = Date.parse(entry.timestamp || entry.date || 0);
    if (!isNaN(ts)) {
        const days = (Date.now() - ts) / (1000 * 60 * 60 * 24);
        if (days < 1)
            score += 12;
        else if (days < 7)
            score += 6;
    }
    return score;
}

module.exports = { register };