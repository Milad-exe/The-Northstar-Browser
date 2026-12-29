'use strict';
// The address bar, driven the way the chrome drives it: keys and text go in,
// and what counts is what the field shows, the rows, and where it goes.
module.exports = ({ test, assert, root, path }) => {
    const createAddressBar = require(path.join(root, 'renderer/lib/address-bar'));
    const { createSuggester, completeSite } = require(path.join(root, 'renderer/lib/address-suggestions'));
    const BUILT_INS = require(path.join(root, 'features/search-engines')).all();
    const pause = (ms = 5) => new Promise((r) => setTimeout(r, ms));

    /** As much of an element as the bar uses. */
    function element(doc, more = {}) {
        const on = {}, classes = new Set(), parts = {};
        const base = {
            on, dataset: {}, textContent: '',
            addEventListener: (type, fn) => (on[type] = on[type] || []).push(fn),
            setAttribute(name, v) { this[name] = v; },
            classList: { toggle: (c, v) => { v ? classes.add(c) : classes.delete(c); }, contains: (c) => classes.has(c) },
            querySelector: (sel) => (parts[sel] = parts[sel] || { textContent: '' }),
            getBoundingClientRect: () => ({ left: 10, top: 0, bottom: 40, width: 600 }),
            append(...bits) { this.textContent += bits.map((b) => b.textContent ?? b).join(''); },
        };
        return Object.defineProperties(base, Object.getOwnPropertyDescriptors(more));
    }

    /** A bar on tab 1 at https://a.example/, and everything it did, in order. */
    function bar(options = {}) {
        const did = [], heard = {}, doc = { activeElement: null, createElement: () => ({ textContent: '' }) };
        const listen = (name) => (fn) => { heard[name] = fn; };
        const say = (name) => (...a) => { did.push([name, ...a].join(' ')); };
        const state = { tab: 1, isPrivate: false, suggest: true, engine: 'duckduckgo', engines: BUILT_INS, links: [], past: [], answer: null, delay: 0, dropdown: null, ...options };
        const later = async (v) => { await pause(state.delay); return v; };
        const field = element(doc, {
            text: '', selectionStart: 0, selectionEnd: 0, scrollWidth: 1, clientWidth: 1, scrollLeft: 0,
            get value() { return this.text; },
            set value(v) { if (v !== this.text) this.selectionStart = this.selectionEnd = v.length; this.text = v; },
            select() { this.selectionStart = 0; this.selectionEnd = this.text.length; },
            setSelectionRange(a, b) { this.selectionStart = a; this.selectionEnd = b; },
            focus() { if (doc.activeElement !== this) { doc.activeElement = this; fire('focus'); } },
            blur() { if (doc.activeElement === this) { doc.activeElement = null; fire('blur'); } },
        });
        const fire = (type, e = {}) => { for (const fn of field.on[type] || []) fn(e); };
        const els = { field, box: element(doc), icon: element(doc), display: element(doc), ghost: element(doc), live: element(doc) };
        const drawn = (_bounds, rows, active, typed, engine) => { state.dropdown = { rows, active, typed, engine }; return Promise.resolve(); };
        const win = {
            document: doc, addEventListener() { },
            northstarLog: { debug: (_from, message) => did.push('log ' + message) },
            suggestions: {
                warm: async () => { }, sites: async () => ['youtube.com', 'news.example'], rank: () => later(state.links),
                remote: (url) => { did.push('ask ' + new URL(url).host); return later(state.answer && JSON.stringify(['', state.answer])); },
                open: drawn, update: drawn, close: () => { state.dropdown = null; }, typed: async (u) => did.push('typed ' + u), preconnect() { },
                onCreated: listen('created'), onSelected: listen('selected'), onPointerDown: listen('press'), onHover: listen('hover'),
            },
            tab: { loadUrl: say('load'), switch: say('switch'), openInContainer: say('container') },
            browserBookmarks: { openInNewTab: say('new tab'), openInNewWindow: say('new window') },
            browserHistory: {
                remove: async (url) => { did.push('forget ' + url); }, forgetSearch: async (text) => { did.push('forget search ' + text); },
                searches: (_text, most) => later(state.past.slice(0, most)),
            },
            siteInfo: { open: say('site info') },
        };
        const it = createAddressBar({
            els, win, activeTab: () => state.tab, isPrivate: () => state.isPrivate, openTabs: () => [], onUrl() { },
            engines: () => ({ list: state.engines, id: state.engine }), suggestSearches: () => state.suggest,
        });
        it.init();
        it.show({ tab: 1, url: 'https://a.example/', title: 'A' });
        return {
            it, els, field, did, heard, state,
            async type(text) {
                field.focus();
                await pause();
                field.value = '';
                for (const c of text) { field.value += c; fire('input', { inputType: 'insertText' }); }
                await pause(state.delay + 140); // past the 100 ms between requests, also on a busy machine
            },
            key(name, held = {}) { const e = { key: name, preventDefault() { e.taken = true; }, ...held }; fire('keydown', e); return !!e.taken; },
            erase() { field.value = field.value.slice(0, -1); fire('input', { inputType: 'deleteContentBackward' }); },
            rest: () => els.ghost.querySelector('.rest').textContent,
            rows: () => (state.dropdown?.rows || []).map((r) => r.url || r.query),
        };
    }
    const visited = (url, title = 'T') => ({ type: 'history', url, title });

    test('address bar: at rest it shows the site and the page name, focused the whole address', async () => {
        const b = bar();
        b.it.show({ tab: 1, url: 'https://www.a.example/x', title: 'Page' });
        assert.strictEqual(b.els.display.textContent, 'a.example / Page');
        assert.strictEqual(b.els.box.dataset.omni, 'secure');
        b.field.focus();
        assert.deepStrictEqual([b.field.value, b.field.selectionStart, b.field.selectionEnd], ['https://www.a.example/x', 0, 23]);
        const kinds = { 'http://b.example/': 'insecure', 'http://localhost:3000/': 'secure', 'settings/import': 'internal', 'file:///C:/a': 'internal', home: 'search', '': 'search' };
        b.field.blur();
        for (const [url, kind] of Object.entries(kinds)) {
            b.it.show({ tab: 1, url, title: '' });
            assert.strictEqual(b.els.box.dataset.omni, kind, url);
        }
    });

    test('address bar: a browser page keeps its address when you click in, and the new tab has none', () => {
        const b = bar();
        b.it.show({ tab: 1, url: 'settings/import', title: 'Settings' });
        b.field.focus();
        assert.strictEqual(b.field.value, 'northstar://settings/import');
        b.key('Enter');
        assert.deepStrictEqual(b.did, ['load 1 northstar://settings/import']);
        b.it.show({ tab: 1, url: 'home', title: 'New tab' });
        b.field.focus();
        b.key('Escape');
        assert.strictEqual(b.field.value, '');
    });

    test('address bar: Enter takes the completion, Shift+Enter searches the words, Alt+Enter follows Enter', async () => {
        const want = { plain: 'load 1 https://youtube.com', shiftKey: 'load 1 https://duckduckgo.com/?q=you', altKey: 'new tab https://youtube.com true true' };
        for (const [held, end] of Object.entries(want)) {
            const b = bar();
            await b.type('you');
            assert.strictEqual(b.rest(), 'tube.com');
            assert.deepStrictEqual(b.rows(), ['youtube.com', 'you']);
            b.key('Enter', { [held]: true });
            assert.strictEqual(b.did.filter((d) => /^(load|new)/.test(d)).join(), end);
            assert.strictEqual(b.did.some((d) => /^typed/.test(d)), held === 'plain', 'only an address counts as typed');
            assert.strictEqual(b.state.dropdown, null);
        }
    });

    test('address bar: Tab takes the completion, Shift+Tab gives it back, erasing drops it', async () => {
        const b = bar();
        await b.type('you');
        assert.ok(b.key('Tab'));
        assert.deepStrictEqual([b.field.value, b.rest()], ['youtube.com', '']);
        assert.ok(b.key('Tab', { shiftKey: true }));
        assert.deepStrictEqual([b.field.value, b.rest()], ['you', 'tube.com']);
        b.erase();
        assert.deepStrictEqual([b.field.value, b.rest()], ['yo', '']);
        assert.strictEqual(completeSite('news', ['www.newspaper.example', 'news.example']), 'paper.example', 'most used first');
        for (const typed of ['', 'you tube', 'https:you', 'youtube.com'])
            assert.strictEqual(completeSite(typed, ['youtube.com']), '', typed);
    });

    test('address bar: arrows show the row they are on, and Escape gives back your text, then the page', async () => {
        const b = bar({ links: [visited('https://z.example/1'), visited('https://z.example/2')] });
        await b.type('zeb');
        b.key('ArrowDown');
        assert.strictEqual(b.field.value, 'https://z.example/1');
        b.key('ArrowUp');
        b.key('ArrowUp');
        assert.strictEqual(b.field.value, 'https://z.example/2', 'round the ends');
        b.key('Escape');
        assert.deepStrictEqual([b.field.value, b.state.dropdown], ['zeb', null]);
        b.key('Escape');
        assert.strictEqual(b.field.value, 'https://a.example/');
        assert.strictEqual(b.key('Tab'), false, 'with nothing to act on, Tab is not the bar\'s');
    });

    test('address bar: the row you are on stays while the search engine answers, and after', async () => {
        const b = bar({ links: [visited('https://z.example/1')], answer: ['zebra one', 'zebra two'] });
        await b.type('zebra');
        await pause(20);
        b.key('ArrowDown');
        b.key('ArrowDown');
        assert.strictEqual(b.field.value, 'zebra one');
        await pause(620); // past the point where stale rows are dropped
        assert.deepStrictEqual(b.rows(), ['zebra', 'https://z.example/1', 'zebra one', 'zebra two']);
        assert.strictEqual(b.state.dropdown.active, 2);
    });

    test('address bar: a page you forget does not come back with the next rows', async () => {
        const b = bar({ links: [visited('https://z.example/1')], answer: ['zebra one'], delay: 30 });
        await b.type('zebra');
        b.key('ArrowDown');
        assert.ok(b.key('Delete', { shiftKey: true }));
        await pause(80);
        assert.ok(b.did.includes('forget https://z.example/1'));
        assert.deepStrictEqual(b.rows(), ['zebra', 'zebra one']);
    });

    test('address bar: the page never writes over your text, but another tab is another bar', async () => {
        const b = bar();
        await b.type('zebra');
        b.it.show({ tab: 1, url: 'https://a.example/next', title: 'Next' });
        assert.strictEqual(b.field.value, 'zebra');
        b.it.show({ tab: 2, url: 'https://b.example/', title: 'B' });
        assert.deepStrictEqual([b.field.value, b.state.dropdown], ['https://b.example/', null]);
        assert.deepStrictEqual([b.field.selectionStart, b.field.selectionEnd], [0, 18], 'selected, ready to replace');
        await b.type('kept');
        b.it.leave();
        b.it.show({ tab: 2, url: 'https://b.example/', title: 'New name' });
        assert.strictEqual(b.field.value, 'kept', 'text you left waits for you');
        b.it.show({ tab: 2, url: 'https://b.example/2', title: '' });
        assert.strictEqual(b.field.value, 'https://b.example/2', 'until the page goes somewhere');
        await b.type(' ');
        b.it.leave();
        assert.strictEqual(b.field.value, 'https://b.example/2', 'nothing typed is nothing to keep');
    });

    test('address bar: a row goes where it says', async () => {
        const b = bar();
        const pick = async (row) => { await b.type('q'); b.did.length = 0; b.heard.selected(row); return b.did.join(); };
        assert.strictEqual(await pick({ type: 'switch-tab', tabIndex: 4, url: 'https://t.example/' }), 'switch 4');
        assert.strictEqual(await pick({ ...visited('https://p.example/'), profile: 'work' }), 'container work https://p.example/');
        assert.strictEqual(await pick(visited('https://h.example/')), 'typed https://h.example/,load 1 https://h.example/');
        assert.strictEqual(await pick({ type: 'duckduckgo', query: 'zebra fish' }), 'load 1 https://duckduckgo.com/?q=zebra%20fish');
        await b.type('zebra');
        b.did.length = 0;
        b.key('Enter', { ctrlKey: true });
        assert.strictEqual(b.did.pop(), 'load 1 https://www.zebra.com');
        await b.type('zebra');
        assert.strictEqual(b.key('Enter', { isComposing: true }), false, 'Enter that ends a composition goes nowhere');
    });

    test('address bar: only your own engine is asked, and never from a private tab', async () => {
        const asked = async (options) => { const b = bar({ answer: ['zebra one'], ...options }); await b.type('zebra'); return [b.did.filter((d) => /^ask/.test(d)).join(), b.rows().length, b.state.dropdown.engine].join('|'); };
        assert.strictEqual(await asked({}), 'ask duckduckgo.com|2|DuckDuckGo');
        // Google and Bing offer other browsers none, and nobody is asked instead.
        assert.strictEqual(await asked({ engine: 'google' }), '|1|Google');
        assert.strictEqual(await asked({ engine: 'bing' }), '|1|Bing');
        const engines = [...BUILT_INS, { id: 'mine', name: 'Mine', keyword: 'mm', url: 'https://mine.example/?q=%s' }];
        assert.strictEqual(await asked({ engine: 'mine', engines }), '|1|Mine');
        assert.strictEqual(await asked({ isPrivate: true }), '|1|DuckDuckGo');
        assert.strictEqual(await asked({ suggest: false }), '|1|DuckDuckGo');
        const b = bar({ engines });
        await b.type('mm zebra');
        assert.strictEqual(b.state.dropdown.engine, 'Mine', 'a keyword names its engine');
    });

    test('address bar: an address, an e-mail or pasted prose is not sent to the search engine', async () => {
        const b = bar({ answer: ['zebra one'] });
        for (const text of ['me@mail.example', 'ftp://files.example/x', 'word '.repeat(25) + 'end']) {
            b.did.length = 0;
            b.field.focus();
            b.field.value = text;
            for (const fn of b.field.on.input) fn({ inputType: 'insertFromPaste' });
            await pause(130);
            assert.deepStrictEqual(b.did, [], text);
        }
    });

    test('address bar: with any engine you see your past searches, and choosing one searches for it', async () => {
        const b = bar({ engine: 'google', past: ['zebra crossing', 'd zebra', 'zebra.com', 'zebra four'] });
        await b.type('zebra');
        assert.deepStrictEqual(b.rows(), ['zebra', 'zebra crossing', 'd zebra', 'zebra.com'], 'three, below what you typed');
        const rows = b.state.dropdown.rows;
        const goes = async (row) => { await b.type('zebra'); b.did.length = 0; b.heard.selected(row); return b.did.join(); };
        assert.strictEqual(await goes(rows[1]), 'load 1 https://www.google.com/search?q=zebra%20crossing');
        assert.strictEqual(await goes(rows[2]), 'load 1 https://www.google.com/search?q=d%20zebra', 'its first word is not a keyword');
        assert.strictEqual(await goes(rows[3]), 'load 1 https://www.google.com/search?q=zebra.com', 'a search, not an address');
        await b.type('zebra');
        b.key('ArrowDown');
        b.did.length = 0;
        b.key('Enter', { altKey: true });
        assert.strictEqual(b.did.join(), 'new tab https://www.google.com/search?q=zebra%20crossing true true');
    });

    test('address bar: past searches sit above the engine\'s, which leaves room and repeats none', async () => {
        const b = bar({ past: ['zebra crossing', 'zebra b', 'zebra c'], answer: ['Zebra Crossing', 'zebra fish', 'zebra stripes', 'zebra pen'] });
        await b.type('zebra');
        await pause(60);
        assert.deepStrictEqual(b.rows(), ['zebra', 'zebra crossing', 'zebra b', 'zebra fish', 'zebra stripes']);
    });

    test('address bar: Shift+Delete forgets a past search for good', async () => {
        const b = bar({ engine: 'google', past: ['zebra crossing', 'zebra b'] });
        await b.type('zebra');
        b.key('ArrowDown');
        assert.ok(b.key('Delete', { shiftKey: true }));
        assert.ok(b.did.includes('forget search zebra crossing'));
        assert.deepStrictEqual(b.rows(), ['zebra', 'zebra b']);
        b.key('ArrowUp');
        assert.strictEqual(b.key('Delete', { shiftKey: true }), false, 'what you typed is not something to forget');
    });

    test('address suggestions: the order, the caps, and no row twice', async () => {
        const lists = [];
        const s = createSuggester({
            rank: async () => [visited('https://youtube.com/'), ...[1, 2, 3, 4, 5].map((n) => visited(`https://l.example/${n}`))],
            past: async () => [],
            fetch: async () => JSON.stringify(['', ['You', 'you a', 'you b', 'you c', 'you d']]),
            engine: () => 'duckduckgo', mayAsk: () => true, onRows: (rows) => lists.push(rows.map((r) => r.url || r.query)), log: assert.fail,
        });
        await s.ask('you', 'tube.com');
        await pause();
        s.stop();
        assert.deepStrictEqual(lists[0], ['youtube.com', 'you'], 'at once, before anything is looked up');
        assert.deepStrictEqual(lists.at(-1), ['youtube.com', 'you', 'https://l.example/1', 'https://l.example/2', 'https://l.example/3', 'https://l.example/4', 'you a', 'you b'], 'eight, all the dropdown can show');
    });

    test('address suggestions: an old answer never lands, and a stopped one asks nothing', async () => {
        const lists = [], asked = [];
        const s = createSuggester({
            rank: async (t) => { await pause(t === 'slow' ? 40 : 1); return [visited(`https://${t}.example/`)]; },
            past: async () => [],
            fetch: async (u) => { asked.push(new URL(u).searchParams.get('q')); return ''; },
            engine: () => 'duckduckgo', mayAsk: () => true, onRows: (rows) => lists.push(rows.at(-1).url || rows.at(-1).query), log: assert.fail,
        });
        s.ask('slow', '');
        s.ask('quick', '');
        await pause(70);
        assert.deepStrictEqual(lists.filter((l) => /slow\.example/.test(l)), []);
        assert.deepStrictEqual(asked, ['quick']);
        s.ask('gone', '');
        s.stop();
        await pause(20);
        assert.deepStrictEqual(asked, ['quick']);
    });

    test('address suggestions: when looking things up fails, what you typed is still there', async () => {
        const logged = [];
        let rows = null;
        const s = createSuggester({
            rank: async () => { throw new Error('no history'); }, past: async () => { throw new Error('no searches'); }, fetch: async () => 'not json',
            engine: () => 'duckduckgo', mayAsk: () => true, onRows: (r) => { rows = r; }, log: (m) => logged.push(m),
        });
        await s.ask('zebra', '');
        await pause();
        s.stop();
        assert.deepStrictEqual(rows, [{ type: 'action', query: 'zebra' }]);
        assert.strictEqual(logged.length, 3, 'and no failure is silent');
    });
};
