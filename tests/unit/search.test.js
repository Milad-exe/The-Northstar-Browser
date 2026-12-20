'use strict';
/**
 * Search and history data: the address bar's ranking (features/suggest.js via
 * ipc/omnibox.js), the History page's search (ipc/history.js), the new-tab
 * page's tiles and recent list, and how a visit is recorded
 * (features/history.js).
 *
 * The golden tests run each path over one fixed, seeded 2,000-entry history
 * and compare a hash of the whole output with the one the original code
 * produced, so a refactor that changes a single row, order or score fails.
 * To see what changed, run with SEARCH_GOLDEN=print: it prints every hash and
 * writes the outputs to the OS temp folder.
 */
const crypto = require('crypto');
const os = require('os');
const { pathToFileURL } = require('url');

module.exports = ({ test, assert, root, path, fs }) => {
    const History = require(path.join(root, 'features/history'));
    const suggest = require(path.join(root, 'features/suggest'));
    const util = require(path.join(root, 'renderer/lib/util'));
    const omnibox = require(path.join(root, 'ipc/omnibox'));
    const historyIpc = require(path.join(root, 'ipc/history'));

    const NOW = Date.UTC(2026, 10, 20, 12, 0, 0);
    const HOUR = 3600000;
    const PRINT = process.env.SEARCH_GOLDEN === 'print';

    // ── Fixture ──────────────────────────────────────────────────────────────
    // mulberry32: a tiny seeded PRNG, so the fixture is the same on every run.
    const rng = (seed) => () => {
        seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const SITES = [
        'github.com', 'www.youtube.com', 'm.youtube.com', 'news.ycombinator.com', 'www.reddit.com',
        'docs.rs', 'en.wikipedia.org', 'www.google.com', 'duckduckgo.com', 'www.bing.com',
        'accounts.example.com', 'mail.example.com', 'shop.example.net', 'rust-lang.org', 'www.rust-lang.org',
        'site1.example0.com', 'site2.example1.com', 'site3.example2.com', 'news.example.org', 'newsletter.example.net',
        'developer.mozilla.org', 'stackoverflow.com', 'www.amazon.com', 'gymshark.com', 'spotify.com',
        'xn--bcher-kva.example', 'tokio.rs', 'crates.io', 'blog.example.io', 'localhost:8080',
    ];
    const WORDS = ['rust', 'serde', 'tokio', 'news', 'article', 'video', 'how', 'to', 'build', 'a', 'browser',
        'search', 'café', 'Über', 'docs', 'guide', 'release', 'notes', 'login', 'path', 'git', 'shorts'];
    function makeHistory() {
        const r = rng(20261213);
        const pick = (a) => a[Math.floor(r() * a.length)];
        const out = [];
        for (let i = 0; i < 2000; i++) {
            const host = pick(SITES);
            const kind = r();
            let p;
            if (kind < 0.12) p = '/';
            else if (kind < 0.18) p = '';
            else if (kind < 0.26) p = '/search?q=' + pick(WORDS);
            else if (kind < 0.30) p = '/signin?continue=https%3A%2F%2F' + host;
            else if (kind < 0.33) p = '/' + 'long-'.repeat(20) + i;
            else if (kind < 0.40) p = '/watch?v=' + i.toString(36);
            else if (kind < 0.45) p = '/shorts/' + i.toString(36);
            else p = '/' + pick(WORDS) + '/' + pick(WORDS) + '-' + (i % 97);
            const scheme = r() < 0.08 ? 'http://' : 'https://';
            const url = r() < 0.01 ? 'file:///C:/notes/' + i + '.txt' : scheme + host + p;
            const tk = r();
            const title = tk < 0.1 ? '' : tk < 0.15 ? host + p : tk < 0.18 ? url
                : pick(WORDS) + ' ' + pick(WORDS) + ' ' + pick(WORDS) + ' · ' + host;
            const e = { url, title, timestamp: new Date(NOW - i * 61 * 60000 - Math.floor(r() * 60000)).toISOString() };
            const pk = r();
            if (pk < 0.1) { e.profile = 'work'; e.profileName = 'Work'; }
            else if (pk < 0.13) { e.profile = 'home'; e.profileName = null; }
            if (r() < 0.9) e.visitCount = 1 + Math.floor(r() * 12);
            if (r() < 0.15) e.typedCount = 1 + Math.floor(r() * 3);
            out.push(e);
        }
        // A few broken rows a real file can hold.
        out.splice(17, 0, { url: '', title: 'no url', timestamp: new Date(NOW - 17 * HOUR).toISOString() });
        out.splice(40, 0, { url: 'https://github.com/x', title: 'bad time', timestamp: 'not a date', visitCount: 3 });
        out.splice(41, 0, null);
        return out;
    }
    const BOOKMARKS = [
        { type: 'bookmark', url: 'https://github.com/', title: 'GitHub' },
        { type: 'bookmark', url: 'https://docs.rs/serde', title: 'serde - Docs.rs' },
        { type: 'bookmark', url: 'https://www.rust-lang.org/', title: 'Rust', profile: 'work' },
        { type: 'folder', title: 'Folder', url: '' },
        { type: 'folder', title: 'Folder with url', url: 'https://folder.example/' },
        { url: 'https://yodel.example/', title: 'Yodel' },
        { type: 'bookmark', url: 'https://news.ycombinator.com/', title: '' },
        { type: 'bookmark', url: 'https://developer.mozilla.org/en-US/docs/Web', title: 'MDN Web Docs' },
        null,
        { type: 'bookmark', url: 42, title: 'not a url' },
        { type: 'bookmark', url: 'https://tokio.rs/tokio/tutorial', title: 'Tutorial | Tokio' },
    ];
    const TABS = [
        { index: 0, url: 'https://docs.rs/serde', title: 'serde - Docs.rs' },
        { index: 1, url: 'https://www.youtube.com/', title: 'YouTube' },
        { index: 2, url: 'https://github.com/rust-lang/rust', title: 'rust-lang/rust' },
        { index: -1, url: 'https://bad.example/', title: 'negative index' },
        { url: 'https://noindex.example/', title: 'no index' },
        null,
    ];
    const QUERIES = ['s', 'si', 'site1', 'exa', 'git rust', 'news', 'www.site3', 'https://site2.example1',
        'github.com/', 'docs.rs/ser', 'article 12', 'zz-nomatch', 'a', 'path', 'login', 'café', 'ÜBER',
        'you', 'youtube.com', 'red', 'tokio', '  rust  ', 'http://', 'how to', 'shorts', 'localhost'];

    // ── Harness ──────────────────────────────────────────────────────────────
    const sha = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 16);
    // The tests here pin the clock, so they run one after another, never
    // interleaved with each other.
    let queue = Promise.resolve();
    const serial = (name, body) => test(name, () => {
        const run = queue.then(body);
        queue = run.catch(() => { });
        return run;
    });
    /** Run fn with the clock (Date.now() and new Date()) pinned to `at`. */
    async function atTime(at, fn) {
        const RealDate = Date;
        globalThis.Date = class extends RealDate {
            constructor(...a) { super(...(a.length ? a : [at])); }
            static now() { return at; }
        };
        try { return await fn(); }
        finally { globalThis.Date = RealDate; }
    }
    /** A History over `entries` that never touches the disk. */
    function memoryHistory(entries) {
        const h = new History('-unit-search');
        h.initialized = true;
        h.cache = entries;
        h._scheduleWrite = () => { };
        h._flush = async () => { };
        return h;
    }
    function fakeWm(history, bookmarks = BOOKMARKS) {
        return {
            historyFor: () => history,
            bookmarksFor: () => ({ getAll: async () => bookmarks }),
            profileOf: () => '1',
            getWindowByWebContents: () => ({ tabs: { privateTabs: new Set() } }),
        };
    }
    /** Register an ipc/* module against a fake ipcMain; returns channel → handler. */
    function handlersOf(mod, wm) {
        const h = {};
        mod.register({ handle: (ch, fn) => { h[ch] = fn; }, on: (ch, fn) => { h[ch] = fn; } }, { wm });
        return h;
    }
    const TRUSTED = { sender: { getURL: () => pathToFileURL(path.join(root, 'renderer/Browser/index.html')).href } };

    // The new-tab page's "recent" list selection (renderer/NewTab/newtab.js
    // loadRecent, as it was): the reference the moved code must agree with.
    function recentReference(history) {
        const seen = new Set();
        const perSite = new Map();
        const out = [];
        for (const h of history) {
            if (!h?.url || !/^https?:/i.test(h.url) || seen.has(h.url)) continue;
            if (util.isLowValueMatch(h.url, 2)) continue;
            let site = '';
            try { site = new URL(h.url).hostname.replace(/^www\./, ''); } catch { continue; }
            if ((perSite.get(site) || 0) >= 2) continue;
            perSite.set(site, (perSite.get(site) || 0) + 1);
            seen.add(h.url);
            out.push({ url: h.url, title: h.title });
            if (out.length >= 8) break;
        }
        return out;
    }

    // ── Outputs ──────────────────────────────────────────────────────────────
    async function omniboxRank(wm) {
        const ipc = handlersOf(omnibox, wm);
        const out = {};
        for (const q of QUERIES)
            out[q] = await ipc['omnibox-rank'](TRUSTED, q, TABS, 12);
        out['limit 3'] = await ipc['omnibox-rank'](TRUSTED, 'git', TABS, 3);
        out['limit bad'] = await ipc['omnibox-rank'](TRUSTED, 'git', TABS, -2);
        out['limit 99'] = await ipc['omnibox-rank'](TRUSTED, 'e', TABS, 99);
        out['no tabs'] = await ipc['omnibox-rank'](TRUSTED, 'serde', null, 12);
        return out;
    }
    async function rankScores(wm) {
        const cands = await omnibox.candidatesFor(wm, '1');
        const out = {};
        for (const q of QUERIES)
            out[q] = suggest.rank(q, cands, 50).map(r => [r.c.url, r.c.source, r.c.visits, r.c.typed, r.c.ageDays, r.score, r.hostMatch]);
        return out;
    }
    async function historySearch(wm) {
        const ipc = handlersOf(historyIpc, wm);
        const out = {};
        for (const q of [...QUERIES, 'GITHUB', 'example.com', '/'])
            out[q] = await ipc['history-search']({ sender: {} }, q, 50);
        out['limit 5'] = await ipc['history-search']({ sender: {} }, 'rust', 5);
        out['default limit'] = await ipc['history-search']({ sender: {} }, 'e');
        return out;
    }
    const GOLDEN = {
        omniboxRank: '6be2ee302f2503a5',
        rankScores: 'ead5902464f74581',
        omniboxSites: '123fc11b89c6339e',
        mostVisited: 'd288149416b548cf',
        recent: 'b9522556f79c7d64',
        historySearch: '9fa51f97395fe04d',
        addToHistory: 'd35c31d849842f57',
    };
    function check(name, value) {
        const got = sha(value);
        if (PRINT) {
            console.log(`  golden ${name}: '${got}'`);
            fs.writeFileSync(path.join(os.tmpdir(), `search-golden-${name}.json`), JSON.stringify(value, null, 1));
        }
        assert.strictEqual(got, GOLDEN[name], `${name} output changed (run with SEARCH_GOLDEN=print)`);
    }

    // ── A1: golden outputs ───────────────────────────────────────────────────
    serial('search golden: omnibox-rank rows', () => atTime(NOW, async () => {
        check('omniboxRank', await omniboxRank(fakeWm(memoryHistory(makeHistory()))));
    }));
    serial('search golden: suggest.rank scores', () => atTime(NOW, async () => {
        check('rankScores', await rankScores(fakeWm(memoryHistory(makeHistory()))));
    }));
    serial('search golden: omnibox-sites', () => atTime(NOW, async () => {
        const ipc = handlersOf(omnibox, fakeWm(memoryHistory(makeHistory())));
        check('omniboxSites', await ipc['omnibox-sites'](TRUSTED));
    }));
    serial('search golden: new-tab most visited', () => atTime(NOW, async () => {
        const h = makeHistory();
        check('mostVisited', [util.mostVisited(h, 16), util.mostVisited(h, 8, new Set(['https://github.com/', 'https://www.youtube.com/']))]);
    }));
    serial('search golden: new-tab recent pages', () => atTime(NOW, async () => {
        check('recent', recentReference(makeHistory()));
    }));
    serial('search golden: history-search ordering', () => atTime(NOW, async () => {
        // A null row makes the whole search come back empty, so it is left out here.
        check('historySearch', await historySearch(fakeWm(memoryHistory(makeHistory().filter(Boolean)))));
    }));
    serial('search golden: addToHistory dedup, visits and typed counts', async () => {
        const h = memoryHistory(makeHistory().filter(Boolean).slice(0, 300));
        const steps = [
            ['add', 'https://github.com/', 'GitHub', null],
            ['add', 'https://github.com/', 'github.com', null],              // placeholder keeps the old title
            ['add', 'https://github.com/', 'GitHub', 'work', 'Work'],       // another profile: its own entry
            ['typed', 'https://www.example.com/'],
            ['add', 'https://example.com/a', 'Example A', null],            // same site: typed
            ['typed', 'https://typed.example/'],
            ['add', 'https://other.example/', 'Other', null],               // different site: pending kept
            ['add', 'https://typed.example/', 'Typed', null],               // then counts
            ['add', 'https://www.google.com/search?q=x', 'x - Google', null], // never recorded
            ['title', 'https://example.com/a', 'Example A, retitled', null],
            ['title', 'https://github.com/', 'github.com', 'work'],         // placeholder: ignored
            ['add', 'https://new.example/', 'example.com', null],
            ['title', 'https://new.example/', 'New page', null],
            ['tick', 2 * 60000],
            ['title', 'https://new.example/', 'New page (1)', null],         // too old to re-title
            ['add', 'https://example.com/a', '', null],
            ['typed', 'https://late.example/'],
            ['tick', 31000],
            ['add', 'https://late.example/', 'Late', null],                 // typed window passed
        ];
        let t = NOW;
        const log = [];
        for (const [op, ...a] of steps) {
            if (op === 'tick') { t += a[0]; continue; }
            t += 1000;
            await atTime(t, async () => {
                if (op === 'add') log.push(await h.addToHistory(...a));
                else if (op === 'typed') log.push(h.noteTyped(a[0]));
                else log.push(await h.updateTitle(...a));
            });
        }
        check('addToHistory', { log, top: h.cache.slice(0, 12), length: h.cache.length });
    });
};
