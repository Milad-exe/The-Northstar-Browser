/**
 * What the address bar suggests for what is typed: the rows, their order, and
 * when they arrive. It knows nothing of the field or the dropdown.
 *
 * Local rows (history, bookmarks, open tabs, then your own past searches) come
 * from main on every keystroke and never wait for the network. The search
 * engine's own suggestions are asked for at most every 100 ms and go BELOW the
 * local rows, so nothing you are aiming at moves when they land.
 *
 * Same wrapper as util.js: the chrome reads window.Northstar, tests require it.
 */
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
    // The dropdown fits 8 rows without scrolling (MAX_HEIGHT, ipc/suggestions.js).
    const MAX_ROWS = 8;
    const MAX_LINKS = 4;
    const MAX_SEARCHES = 4;
    // Of those, your own: fewer when the engine can suggest some too.
    const MAX_PAST = 3;
    const MAX_PAST_BESIDE_ENGINE = 2;
    const ASK_EVERY_MS = 100;
    const STALE_AFTER_MS = 500;
    const MAX_CACHED = 120;
    // Only engines that publish a suggestions address for browsers (their own
    // OpenSearch file), and only when that is YOUR engine: with any other, what
    // you type is sent nowhere (ipc/omnibox.js allows no more, and says why).
    const SERVICES = {
        duckduckgo: q => `https://duckduckgo.com/ac/?q=${q}&type=list`,
    };
    /** Not a search in the making: an address, an e-mail, or pasted prose. */
    const isTooPrivateToSend = text => text.length > 100 || /:\/\/|\S@\S/.test(text);

    /** The rest of the site `typed` starts to spell ("you" → "tube.com"), or ''.
     *  `sites` is most used first, so the first match is the one you mean. */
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

    /** The list, in order: the completed site (if any), what was typed, places
     *  you know, then searches: your own, then the engine's. */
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

    /**
     * @param {object} ctx
     *   rank(text)     → promise of local rows, best first
     *   past(text, n)  → promise of your past searches that fit, best first
     *   fetch(url)     → promise of the engine's answer as text ('' if none)
     *   engine()       the id of the default search engine
     *   mayAsk()       false in private, or with search suggestions off
     *   onRows(rows)   the list to show now; called again as rows arrive
     *   log(message)
     */
    function createSuggester({ rank, past, fetch, engine, mayAsk, onRows, log }) {
        let turn = 0;       // one per keystroke; an answer to an older one is dropped
        let current = null; // { text, top, links, past } once the local rows are in
        let last = { text: '', rows: [] }; // the engine's latest answer
        let staleTimer = null;
        const cache = new Map(); // engine + text → its answer, newest last

        const cacheKey = text => engine() + '|' + text.toLowerCase();
        /** Search rows for `text` before its own answer is in: a cached one,
         *  else those of the last answer that still extend what is typed, so
         *  the list doesn't jump on every key. */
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
                    return; // keep what is shown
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

        /** Suggest for `text`. `rest` completes it to a site, when one is painted. */
        async function ask(text, rest) {
            const mine = ++turn;
            const typed = { type: util.looksLikeUrl(text) ? 'navigate' : 'action', query: text };
            const top = rest ? [{ type: 'navigate', query: text + rest, completion: true }, typed] : [typed];
            current = null;
            clearTimeout(staleTimer);
            // Typing has stopped and the engine never answered this text: rows
            // it gave for an earlier one don't linger.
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

        /** Drop a page or a search from the rows still to come (it was just
         *  forgotten). */
        function forget(row) {
            if (!current)
                return;
            const isOtherRow = r => util.suggestionKey(r) !== util.suggestionKey(row);
            current.links = current.links.filter(isOtherRow);
            current.past = current.past.filter(isOtherRow);
        }

        /** Nothing more is wanted: no request goes out and no row comes back. */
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
