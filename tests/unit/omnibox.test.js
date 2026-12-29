'use strict';
module.exports = ({ test, assert, root, path }) => {
    const chromeUtil = require(path.join(root, 'renderer/lib/util'));

    test('typed text is classified as a URL or a search', () => {
        for (const url of ['https://example.com', 'example.com', 'example.co.uk/path', 'localhost:3000', 'sub.domain.io'])
            assert.strictEqual(chromeUtil.looksLikeUrl(url), true, `${url} should look like a URL`);
        for (const query of ['how to tie a tie', 'electron', 'why is the sky blue', 'a.b c'])
            assert.strictEqual(chromeUtil.looksLikeUrl(query), false, `${query} should look like a search`);
    });

    test('dedup key ignores www, scheme and a trailing slash', () => {
        const a = chromeUtil.normalizeUrl('https://www.example.com/path/');
        assert.strictEqual(a, chromeUtil.normalizeUrl('http://example.com/path'));
    });

    test('weak matches on login redirects and giant URLs are dropped', () => {
        assert.strictEqual(chromeUtil.isLowValueMatch('https://accounts.example.com/signin?continue=x', 2), true);
        assert.strictEqual(chromeUtil.isLowValueMatch('https://example.com/' + 'a'.repeat(120), 2), true);
        assert.strictEqual(chromeUtil.isLowValueMatch('https://accounts.example.com/signin', 0), false, 'a strong host match is always kept');
    });

    test('resting URL display splits scheme, host and path', () => {
        assert.deepStrictEqual(chromeUtil.urlDisplayParts('https://example.com/a?b=1'), ['https://', 'example.com', '/a?b=1']);
        assert.strictEqual(chromeUtil.urlDisplayParts('file:///tmp/x'), null);
        assert.deepStrictEqual(chromeUtil.urlDisplayParts('https://user:pw@example.com/x'), ['https://user:pw@', 'example.com', '/x']);
    });

    test('a suggestion key is its url, else its type+query', () => {
        assert.strictEqual(chromeUtil.suggestionKey({ url: 'https://youtube.com/', type: 'history' }), 'https://youtube.com/');
        assert.strictEqual(chromeUtil.suggestionKey({ type: 'google', query: 'cats' }), 'google:cats');
        assert.strictEqual(chromeUtil.suggestionKey({ type: 'action', query: 'cats' }), 'action:cats');
    });

    test('the active row survives a re-render by identity, not index', () => {
        const prev = [
            { type: 'action', query: 'you' },   // base row
            { url: 'https://youtube.com/' },     // selected with the arrow keys
            { url: 'https://you.com/' },
        ];
        // same rows in a different order, the active one is now at 2
        const next = [
            { type: 'action', query: 'you' },
            { type: 'google', query: 'you tube' },
            { url: 'https://youtube.com/' },     // same row, new position
        ];
        assert.strictEqual(chromeUtil.reindexActive(prev, 1, next), 2, 'follows the url across a merge');
        // the active row is gone, so go back to the first one
        const gone = [{ type: 'action', query: 'you' }, { url: 'https://other.com/' }];
        assert.strictEqual(chromeUtil.reindexActive(prev, 1, gone), 0);
        // nothing was active
        assert.strictEqual(chromeUtil.reindexActive(prev, -1, next), 0);
        assert.strictEqual(chromeUtil.reindexActive(prev, 1, []), -1);
    });

    test('preconnect targets the right origin per row type', () => {
        const E = 'https://duckduckgo.com';
        assert.strictEqual(chromeUtil.preconnectOrigin({ url: 'https://youtube.com/watch?v=1' }, E), 'https://youtube.com');
        assert.strictEqual(chromeUtil.preconnectOrigin({ type: 'navigate', query: 'example.com/x' }, E), 'https://example.com');
        assert.strictEqual(chromeUtil.preconnectOrigin({ type: 'navigate', query: 'https://a.com/p' }, E), 'https://a.com');
        assert.strictEqual(chromeUtil.preconnectOrigin({ type: 'action', query: 'cats' }, E), E, 'a search action preconnects the engine');
        assert.strictEqual(chromeUtil.preconnectOrigin({ type: 'switch-tab', tabIndex: 2 }, E), null);
        assert.strictEqual(chromeUtil.preconnectOrigin({ url: 'https://x.com/', profile: 'work' }, E), null, 'a container row leaks no origin');
        assert.strictEqual(chromeUtil.preconnectOrigin({ url: 'about:blank' }, E), null, 'non-http never preconnects');
    });

    test('toNavigableUrl resolves typed text the same way the omnibox commits it', () => {
        const E = [{ id: 'google', url: 'https://www.google.com/search?q=%s' }];
        const nav = (t) => chromeUtil.toNavigableUrl(t, E, 'google');
        assert.strictEqual(nav('https://a.com/p'), 'https://a.com/p');
        assert.strictEqual(nav('example.com/x'), 'https://example.com/x');
        assert.strictEqual(nav('northstar://home'), 'northstar://home');
        assert.strictEqual(nav('file:///tmp/x'), 'file:///tmp/x');
        assert.strictEqual(nav('hello world'), 'https://www.google.com/search?q=hello%20world');
        assert.strictEqual(nav('   '), '', 'blank resolves to nothing');
        // a leading ? always searches
        assert.strictEqual(nav('?example.com'), 'https://www.google.com/search?q=example.com');
        assert.strictEqual(nav('? two words'), 'https://www.google.com/search?q=two%20words');
        assert.strictEqual(nav('?'), '', 'a bare ? is nothing to search');
    });

    test('ntpSuggestions ranks open tabs, then bookmarks, then history, deduped', () => {
        const sources = {
            tabs: [{ index: 4, url: 'https://github.com/x', title: 'GitHub repo' }],
            bookmarks: [{ url: 'https://github.com/x', title: 'dup of the tab' }, { url: 'https://git-scm.com', title: 'Git' }],
            history: [{ url: 'https://gitlab.com', title: 'GitLab' }, { url: 'https://git-scm.com', title: 'Git again' }, { url: 'https://news.com', title: 'News' }],
        };
        const rows = chromeUtil.ntpSuggestions('git', sources, 6);
        assert.deepStrictEqual(rows.map(r => [r.kind, r.url]), [
            ['tab', 'https://github.com/x'],
            ['bookmark', 'https://git-scm.com'],
            ['history', 'https://gitlab.com'],
        ]);
        assert.strictEqual(rows[0].index, 4, 'a tab row carries the tab to switch to');
        assert.deepStrictEqual(chromeUtil.ntpSuggestions('  ', sources, 6), [], 'blank query, no rows');
        assert.strictEqual(chromeUtil.ntpSuggestions('g', sources, 2).length, 2, 'limit holds');
    });

    test('tabSearchRows lists all tabs blank, filters typed, keeps duplicates', () => {
        const tabs = [
            { index: 1, url: 'https://a.com/', title: 'Alpha' },
            { index: 2, url: 'https://b.com/', title: 'Beta' },
            { index: 3, url: 'https://a.com/', title: 'Alpha' },
        ];
        assert.deepStrictEqual(chromeUtil.tabSearchRows('', tabs).map(r => r.index), [1, 2, 3]);
        assert.deepStrictEqual(chromeUtil.tabSearchRows('alp', tabs).map(r => r.index), [1, 3]);
        assert.deepStrictEqual(chromeUtil.tabSearchRows('b.com', tabs).map(r => r.index), [2]);
        assert.strictEqual(chromeUtil.tabSearchRows('', tabs, 2).length, 2, 'limit holds');
        assert.ok(chromeUtil.tabSearchRows('', tabs).every(r => r.kind === 'tab'));
    });

    test('ntpTiles orders custom, essentials, frequent; hidden only hides the rest', () => {
        const cfg = { tiles: [{ url: 'https://mine.com/', title: 'Mine' }, { url: 'https://hid.com/', title: 'Kept' }], hidden: ['https://hid.com/', 'https://e2.com/', 'https://f2.com/'] };
        const sources = {
            essentials: [{ url: 'https://e1.com/', title: 'E1' }, { url: 'https://e2.com/', title: 'E2' }, { url: 'https://mine.com/', title: 'dup' }],
            frequent: [{ url: 'https://f1.com/', title: 'F1' }, { url: 'https://f2.com/', title: 'F2' }, { url: 'https://f3.com/', title: 'F3' }],
        };
        const t = chromeUtil.ntpTiles(cfg, sources, 5);
        assert.deepStrictEqual(t.map(x => [x.source, x.url]), [
            ['custom', 'https://mine.com/'], ['custom', 'https://hid.com/'],
            ['essential', 'https://e1.com/'], ['frequent', 'https://f1.com/'], ['frequent', 'https://f3.com/'],
        ]);
        assert.deepStrictEqual(chromeUtil.ntpTiles({}, {}, 8), [], 'nothing to show, no tiles');
    });

    test('tileUrl accepts addresses, refuses searches and unsafe schemes', () => {
        assert.strictEqual(chromeUtil.tileUrl('example.com'), 'https://example.com/');
        assert.strictEqual(chromeUtil.tileUrl(' https://a.com/x?y=1 '), 'https://a.com/x?y=1');
        assert.strictEqual(chromeUtil.tileUrl('http://local.test:8080'), 'http://local.test:8080/');
        assert.strictEqual(chromeUtil.tileUrl('just words'), '');
        assert.strictEqual(chromeUtil.tileUrl('javascript:alert(1)'), '');
        assert.strictEqual(chromeUtil.tileUrl(''), '');
    });

    // a drag only sends the visible tabs, the others have to stay where they are
    test('mergeOrder reorders a subset in place, other tabs keep their slots', () => {
        assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1, 2, 3, 4], [4, 1, 3]), [0, 4, 2, 1, 3]);
        assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1, 2], [2, 1, 0]), [2, 1, 0], 'a full order is taken as-is');
        assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1, 2], [9, 2, 0]), [2, 1, 0], 'unknown indices ignored');
        assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1, 2], [2, 2, 0]), [2, 1, 0], 'duplicates ignored');
        assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1], []), [0, 1]);
    });

    test('errorCopy maps net error codes to plain-language copy', () => {
        const c = (code) => chromeUtil.errorCopy(code);
        for (const code of [-105, -3]) assert.strictEqual(c(code).title, 'This site can’t be found');
        for (const code of [-106, -2, -100]) assert.strictEqual(c(code).title, 'You’re offline');
        for (const code of [-7, -118]) assert.strictEqual(c(code).title, 'This site took too long to respond');
        for (const code of [-102, -101, -6]) assert.strictEqual(c(code).title, 'The connection was interrupted');
        assert.strictEqual(c(-310).title, 'This page keeps redirecting');
        assert.strictEqual(c(-310).detail, 'Clearing this site’s cookies sometimes fixes it.');
        assert.strictEqual(c(-999).title, 'This page couldn’t load', 'unknown → default');
        assert.strictEqual(c('-105').key, 'notFound', 'string codes from the query string work');
        assert.strictEqual(c(undefined).key, 'default');
        for (const code of [-105, -106, -7, -102, -310, -1]) assert.ok(!/404/.test(c(code).title + c(code).detail));
    });

    test('mostVisited counts visits per page, newest-first ties, skips searches', () => {
        const h = [
            { url: 'https://a.com/', title: 'A' }, { url: 'https://b.com/', title: 'B' },
            { url: 'https://a.com/', title: 'A' }, { url: 'https://c.com/', title: 'C' },
            { url: 'https://www.google.com/search?q=x', title: 'x - Search' },
            { url: 'https://b.com/', title: 'B' }, { url: 'https://a.com/', title: 'A' },
        ];
        assert.deepStrictEqual(chromeUtil.mostVisited(h, 3).map(r => r.url), ['https://a.com/', 'https://b.com/', 'https://c.com/']);
        assert.deepStrictEqual(chromeUtil.mostVisited(h, 2, new Set(['https://a.com/'])).map(r => r.url), ['https://b.com/', 'https://c.com/']);
    });

    test('omnibox and main process agree on keyword search', () => {
        const engines = [
            { id: 'google', keyword: 'g', url: 'https://www.google.com/search?q=%s' },
            { id: 'wiki', keyword: 'w', url: 'https://en.wikipedia.org/w/index.php?search=%s' },
        ];
        assert.strictEqual(chromeUtil.searchUrl('w electron', engines, 'google'), 'https://en.wikipedia.org/w/index.php?search=electron');
        assert.strictEqual(chromeUtil.searchUrl('electron', engines, 'google'), 'https://www.google.com/search?q=electron');
        assert.strictEqual(chromeUtil.keywordEngine('w', engines), null, 'a bare keyword is a search for that word');
    });

    test('throttle fires on the leading edge and suppresses the immediate follow-up', () => {
        // the first call runs right away, the others wait
        let calls = 0;
        const t = chromeUtil.throttle(() => calls++, 100);
        t('a'); // runs now
        t('b'); // has to wait
        t('c');
        assert.strictEqual(calls, 1, 'only the leading call runs synchronously');
        t.cancel(); // otherwise the timer keeps running after the test
        assert.strictEqual(calls, 1, 'cancel leaves the leading call as the only one');
    });

    const suggestions = require(path.join(root, 'ipc/suggestions'));

    test('the dropdown lands exactly on the address field', () => {
        // bounds is for the card, the view around it is bigger
        const field = { left: 256, top: 46, width: 1100 }; // .omnibox rect, +4px
        const v = suggestions.itemBounds(field, 4);
        const { PAD_X, PAD_BOTTOM } = suggestions;
        assert.strictEqual(v.x + PAD_X, field.left, 'card keeps the field\'s left edge');
        assert.strictEqual(v.y, field.top, 'no top pad: the view starts where the card does');
        assert.strictEqual(v.width - PAD_X * 2, field.width, 'card is exactly as wide as the field');
    });

    test('the dropdown view has room for its shadow on the sides and below', () => {
        // eight rows leave the least room
        const v = suggestions.itemBounds({ left: 256, top: 46, width: 400 }, 8);
        const { PAD_X, PAD_BOTTOM, ITEM_HEIGHT } = suggestions;
        const fullCardH = 8 * ITEM_HEIGHT + 8; // rows plus padding
        assert.strictEqual(v.height - fullCardH, PAD_BOTTOM, 'a full list still leaves the whole shadow');
        assert.ok(PAD_X >= 20 && PAD_BOTTOM >= 26,
            'sized from the measured reach of 0 6px 16px — shrinking these clips it');
    });

    test('the dropdown keeps the field\'s left edge even at the window edge', () => {
        // only the shadow can go past the window's edge
        const v = suggestions.itemBounds({ left: 4, top: 46, width: 300 }, 2);
        assert.strictEqual(v.x + suggestions.PAD_X, 4, 'card still starts on the field');
        assert.ok(v.x < 0, 'the view is allowed off-window; nobody can see shadow there');
    });

    test('a full dropdown fits without scrolling', () => {
        // renderer.js shows at most 8 rows
        const { ITEM_HEIGHT, LIST_CHROME, MAX_HEIGHT } = suggestions;
        assert.strictEqual(MAX_HEIGHT, 8 * ITEM_HEIGHT + LIST_CHROME);
        const v = suggestions.itemBounds({ left: 256, top: 46, width: 400 }, 8);
        assert.strictEqual(v.height, MAX_HEIGHT, 'eight rows are not trimmed');
    });

    test('the dropdown is the same height whatever it is showing', () => {
        // the size can't depend on the number of rows, it would jump while you type
        const at = (n) => suggestions.itemBounds({ left: 256, top: 46, width: 400 }, n).height;
        const heights = new Set([at(0), at(1), at(3), at(8), at(50)]);
        assert.strictEqual(heights.size, 1, 'the panel resized with its contents');
        assert.strictEqual(at(1), suggestions.MAX_HEIGHT, 'and it is the height that fits a full list');
    });

    {
        const sg = require(path.join(root, 'features/suggest'));
        const { SOURCE } = sg;
        const hist = (url, title, visits, typed, age) => sg.candidate(SOURCE.HISTORY, url, title, { visits, typed, ageDays: age });
        const urls = (r) => r.map(x => x.c.url);

        test('suggest: every word must match', () => {
            const c = [
                hist('https://github.com/rust-lang/rust', 'rust-lang/rust: Empowering everyone', 3, 0, 1),
                hist('https://www.rust-lang.org/', 'Rust Programming Language', 3, 0, 1),
            ];
            assert.deepStrictEqual(urls(sg.rank('git rust', c, 8)), ['https://github.com/rust-lang/rust']);
            assert.strictEqual(sg.rank('rust', c, 8).length, 2);
        });
        test('suggest: a site name beats a word in a title', () => {
            const c = [hist('https://example.org/reddit-tips', 'Tips for reddit', 1, 0, 1), hist('https://www.reddit.com/', 'reddit', 1, 0, 1)];
            assert.strictEqual(urls(sg.rank('red', c, 8))[0], 'https://www.reddit.com/');
        });
        test('suggest: frecency orders similar matches', () => {
            const c = [hist('https://news.example.com/', 'News', 1, 0, 60), hist('https://newsletter.example.net/', 'Letters', 20, 4, 0.5)];
            assert.strictEqual(urls(sg.rank('news', c, 8))[0], 'https://newsletter.example.net/');
            assert.ok(sg.frecency(5, 5, 1) > sg.frecency(5, 0, 1), 'typed visits weigh more than link visits');
            assert.ok(sg.frecency(5, 0, 1) > sg.frecency(5, 0, 60));
        });
        test('suggest: one letter does not match inside words', () => {
            const c = [hist('https://example.com/x', 'Banana', 1, 0, 1)];
            assert.strictEqual(sg.rank('a', c, 8).length, 0);
            assert.strictEqual(sg.rank('ban', c, 8).length, 1);
        });
        test('suggest: a tab wins its address and takes its history', () => {
            const t = sg.candidate(SOURCE.TAB, 'https://docs.rs/serde', 'serde - Docs.rs', { tab: 4 });
            const r = sg.rank('serde', [hist('https://docs.rs/serde', 'serde', 9, 2, 0.2), t], 8);
            assert.strictEqual(r.length, 1);
            assert.strictEqual(r[0].c.source, SOURCE.TAB);
            assert.strictEqual(r[0].c.tab, 4);
            assert.strictEqual(r[0].c.visits, 9);
            assert.deepStrictEqual(sg.row(r[0]), { type: 'switch-tab', tabIndex: 4, url: 'https://docs.rs/serde', title: 'serde - Docs.rs', hostMatch: false });
        });
        test('suggest: address words match the address', () => {
            const c = [hist('https://github.com/rust-lang/rust', 'Rust', 1, 0, 1), hist('https://github.com/tokio-rs/tokio', 'Tokio', 1, 0, 1)];
            assert.deepStrictEqual(urls(sg.rank('github.com/tok', c, 8)), ['https://github.com/tokio-rs/tokio']);
        });
        test('suggest: completes only sites you use', () => {
            const c = [
                hist('https://www.youtube.com/watch?v=1', 'A video', 1, 0, 1),
                hist('https://www.youtube.com/', 'YouTube', 1, 1, 1),
                hist('https://yodel.example/', 'Once', 1, 0, 1),
            ];
            const sites = sg.completionSites(c, 100);
            assert.strictEqual(sg.complete('yo', sites), 'youtube.com');
            assert.strictEqual(sg.complete('yod', sites), null, 'one visit by link is no reason to complete');
            assert.strictEqual(sg.complete('www.you', sites), 'youtube.com');
            assert.strictEqual(sg.complete('you tube', sites), null);
            assert.strictEqual(sg.complete('youtube.com', sites), null);
            const b = [sg.candidate(SOURCE.BOOKMARK, 'https://yodel.example/', 'Yodel')];
            assert.strictEqual(sg.complete('yod', sg.completionSites(b, 10)), 'yodel.example');
        });
        test('suggest: sign-in noise is dropped on weak matches', () => {
            const c = [hist('https://accounts.example.com/signin?continue=https://mail.example.com', 'Sign in', 1, 0, 1)];
            assert.strictEqual(sg.rank('mail', c, 8).length, 0);
        });
        test('suggest: rows carry the dropdown shape', () => {
            const r = sg.rank('exa', [sg.candidate(SOURCE.BOOKMARK, 'https://example.com/', '', { profile: 'work' })], 8);
            assert.deepStrictEqual(sg.row(r[0]), { type: 'bookmark', url: 'https://example.com/', title: 'https://example.com/', profile: 'work', hostMatch: true });
        });
        test('search-suggest asks only the suggestion services', () => {
            const { isSuggestUrl } = require(path.join(root, 'ipc/omnibox'));
            assert.ok(isSuggestUrl('https://duckduckgo.com/ac/?q=rust&type=list'));
            assert.ok(!isSuggestUrl('https://duckduckgo.com/html/?q=rust'));
            assert.ok(!isSuggestUrl('https://evil.example/complete/search?q=x'));
            assert.ok(!isSuggestUrl('http://duckduckgo.com/ac/?q=x'));
            // not a published address, so it isn't allowed
            assert.ok(!isSuggestUrl('https://suggestqueries.google.com/complete/search?q=x'));
            assert.ok(!isSuggestUrl('https://api.bing.com/osjson.aspx?query=x'));
        });
        test('history counts visits and typed visits', async () => {
            const History = require(path.join(root, 'features/history'));
            const h = new History('-unit-counts');
            h.cache = [];
            h._scheduleWrite = () => { };
            await h.addToHistory('https://a.example/', 'A');
            await h.addToHistory('https://a.example/', '');
            let e = h.cache[0];
            assert.deepStrictEqual([e.visitCount, e.typedCount || 0, e.title], [2, 0, 'A']);
            // the site redirects to www
            h.noteTyped('http://a.example/');
            await h.addToHistory('https://www.a.example/', 'A');
            assert.strictEqual(h.cache[0].typedCount, 1);
            // only counts once
            await h.addToHistory('https://www.a.example/', 'A');
            e = h.cache[0];
            assert.deepStrictEqual([e.visitCount, e.typedCount], [2, 1]);
            // old entries have no counts, so that's one visit
            h.cache = [{ url: 'https://b.example/', title: 'B', timestamp: new Date().toISOString() }];
            await h.addToHistory('https://b.example/', 'B');
            assert.strictEqual(h.cache[0].visitCount, 2);
        });
    }
};
