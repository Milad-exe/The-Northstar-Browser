// local rows show up on every key press and never wait for the network
// the search engine gets asked at most every 100 ms and its rows go below, so
// nothing moves under the cursor
(function (root, factory) {
    'use strict';
    const isNode = typeof module === 'object' && module.exports;
    const api = factory(isNode ? require('./util') : root.Northstar.util);
    if (isNode)
        module.exports = api;
    root.Northstar = root.Northstar || {};
    root.Northstar.addressSuggestions = api;
})(typeof window !== 'undefined' ? window : globalThis, function (util) {
    'use strict';
    // has to match MAX_HEIGHT in ipc/suggestions.js
    const MAX_ROWS = 8;
    const MAX_LINKS = 4;
    const MAX_SEARCHES = 4;
    // max past searches, when the engine adds rows too
    const MAX_PAST = 3;
    const MAX_PAST_BESIDE_ENGINE = 2;
    const ASK_EVERY_MS = 100;
    const STALE_AFTER_MS = 500;
    const MAX_CACHED = 120;
    // only services that publish an address for this, and only if it's the engine you picked
    // keep in sync with ipc/omnibox.js
    const SERVICES = {
        duckduckgo: q => `https://duckduckgo.com/ac/?q=${q}&type=list`,
    };
    // urls, e-mail addresses and pasted text never get sent
    const isTooPrivateToSend = text => text.length > 100 || /:\/\/|\S@\S/.test(text);

    // "you" -> "tube.com", or '' if nothing fits. sites are sorted by most used
    function completeSite(typed, sites) {
        if (!typed || /\s/.test(typed) || /^[a-z]+:/i.test(typed))
            return '';
        const t = typed.toLowerCase();
        for (const host of sites) {
            const bare = host.replace(/^www\./, '');
            const match = [bare, host].find(h => h.startsWith(t));
            if (match && match.length > t.length)
                return match.slice(t.length);
        }
        return '';
    }

    function arrangeRows({ top, links, past }, suggested) {
        const rows = [...top];
        const site = top[0].completion ? util.normalizeUrl('https://' + top[0].query) : null;
        rows.push(...links.filter(l => !site || util.normalizeUrl(l.url) !== site).slice(0, MAX_LINKS));
        const seen = new Set(top.map(r => r.query.toLowerCase()));
        let room = Math.min(MAX_SEARCHES, MAX_ROWS - rows.length);
        for (const s of [...past, ...suggested]) {
            const key = String(s.query || '').toLowerCase();
            if (!room || !key || seen.has(key))
                continue;
            seen.add(key);
            rows.push(s);
            room--;
        }
        return rows;
    }

    // fetch resolves to '' when there's no answer, mayAsk is false in private or
    // with suggestions turned off
    // onRows gets called again as more rows arrive
    function createSuggester({ rank, past, fetch, engine, mayAsk, onRows, log }) {
        let turn = 0;       // goes up with every key press, so late answers can be dropped
        let current = null; // null until the local rows are in
        let last = { text: '', rows: [] };
        let staleTimer = null;
        const cache = new Map(); // engine + text -> rows

        const cacheKey = text => engine() + '|' + text.toLowerCase();
        // reuse older results that still fit until the new ones arrive, otherwise the
        // list jumps on every key press
        function searchesFor(text) {
            if (!mayAsk())
                return [];
            if (last.text === text)
                return last.rows;
            const t = text.toLowerCase();
            return cache.get(cacheKey(text))
                || last.rows.filter(r => r.query.length > t.length && r.query.toLowerCase().startsWith(t));
        }
        const show = () => onRows(arrangeRows(current, searchesFor(current.text)));

        async function askEngine() {
            const service = SERVICES[engine()];
            if (!current || !service || !mayAsk() || isTooPrivateToSend(current.text))
                return;
            const { text } = current;
            const mine = turn, key = cacheKey(text), type = engine();
            let rows = cache.get(key);
            if (!rows) {
                try {
                    const answer = await fetch(service(encodeURIComponent(text)));
                    const words = answer ? JSON.parse(answer)[1] : [];
                    rows = (Array.isArray(words) ? words : []).slice(0, 6).map(w => ({ type, query: String(w) }));
                }
                catch (e) {
                    log('search suggestions: ' + e);
                    return;
                }
                if (rows.length)
                    cache.set(key, rows);
                if (cache.size > MAX_CACHED)
                    cache.delete(cache.keys().next().value);
                if (mine !== turn)
                    return;
            }
            last = { text, rows };
            show();
        }
        const askSoon = util.throttle(() => { askEngine(); }, ASK_EVERY_MS);

        // rest = the part that would complete it to a site
        async function ask(text, rest) {
            const mine = ++turn;
            const typed = { type: util.looksLikeUrl(text) ? 'navigate' : 'action', query: text };
            const top = rest ? [{ type: 'navigate', query: text + rest, completion: true }, typed] : [typed];
            current = null;
            clearTimeout(staleTimer);
            // the engine never answered, so drop the older rows
            staleTimer = setTimeout(() => {
                if (!last.rows.length || last.text === text)
                    return;
                last = { text: '', rows: [] };
                if (current)
                    show();
            }, STALE_AFTER_MS);
            onRows(top);
            const room = SERVICES[engine()] && mayAsk() ? MAX_PAST_BESIDE_ENGINE : MAX_PAST;
            const orEmptyList = (list, what) => list.then(l => l || [], (e) => { log(what + ': ' + e); return []; });
            const [links, searches] = await Promise.all([
                orEmptyList(rank(text), 'local suggestions'),
                orEmptyList(past(text, room), 'past searches'),
            ]);
            if (mine !== turn)
                return;
            current = { text, top, links, past: searches.map(query => ({ type: 'past-search', query })) };
            show();
            askSoon();
        }

        // it was just deleted, so don't show it again
        function forget(row) {
            if (!current)
                return;
            const isOtherRow = r => util.suggestionKey(r) !== util.suggestionKey(row);
            current.links = current.links.filter(isOtherRow);
            current.past = current.past.filter(isOtherRow);
        }

        // cancels the request and ignores late answers
        function stop() {
            turn++;
            askSoon.cancel();
            clearTimeout(staleTimer);
            current = null;
            last = { text: '', rows: [] };
        }
        return { ask, forget, stop };
    }

    return { createSuggester, completeSite };
});
