/**
 * Pure-logic unit tests — `npm run test:unit`. No Electron, no window: these
 * cover the parts that fail silently in a browser (a mis-parsed bookmark file,
 * a back/forward tree that loses an entry, a URL that should never have been
 * handed to the OS) and so are the parts worth pinning down.
 *
 * Modules that pull in `electron` are stubbed through require.cache, which is
 * why this file can run under plain node.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const Module = require('module');

// ── Stub `electron` before anything requires it ──────────────────────────────
const electronStub = {
    app: {
        getPath: () => require('os').tmpdir(),
        getAppPath: () => path.join(__dirname, '..'),
        getVersion: () => '1.0.0',
        setAsDefaultProtocolClient: () => true,
        isDefaultProtocolClient: () => false,
        on: () => { },
    },
    safeStorage: { isEncryptionAvailable: () => false },
    net: { request: () => { throw new Error('no network in unit tests'); } },
    shell: {},
    dialog: {},
};
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'electron')
        return 'electron-stub';
    return realResolve.call(this, request, ...rest);
};
require.cache['electron-stub'] = { id: 'electron-stub', filename: 'electron-stub', loaded: true, exports: electronStub };

const root = path.join(__dirname, '..');
const tabsWith = require('./unit/tabs-with');
const { add: addTab } = require(path.join(root, 'features/tabs/tab-record'));
const userData = require(path.join(root, 'features/user-data'));
const NavigationHistory = require(path.join(root, 'features/navigation-history'));
const { sanitizeUrl, isBlockedProtocol, isSafeExternal } = require(path.join(root, 'features/url-security'));
const updates = require(path.join(root, 'features/updates'));
const searchEngines = require(path.join(root, 'features/search-engines'));
const defaultBrowser = require(path.join(root, 'features/default-browser'));
const chromeUtil = require(path.join(root, 'renderer/lib/util'));
const chromeI18n = require(path.join(root, 'renderer/lib/i18n'));
const i18n = require(path.join(root, 'features/i18n'));

// ── Tiny harness ─────────────────────────────────────────────────────────────
let passed = 0;
const failures = [];
// An async test settles later; the report waits for every one of them.
const pending = [];
function test(name, fn) {
    try {
        const result = fn();
        if (result && typeof result.then === 'function') {
            pending.push(result.then(() => { passed++; }, (err) => { failures.push({ name, err }); }));
            return;
        }
        passed++;
    }
    catch (err) {
        failures.push({ name, err });
    }
}

// ── Bookmarks: Netscape HTML ─────────────────────────────────────────────────
const CHROME_EXPORT = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">
<TITLE>Bookmarks</TITLE>
<H1>Bookmarks</H1>
<DL><p>
    <DT><H3 ADD_DATE="1600000000" LAST_MODIFIED="1600000000" PERSONAL_TOOLBAR_FOLDER="true">Bookmarks bar</H3>
    <DL><p>
        <DT><A HREF="https://example.com/" ADD_DATE="1600000000">Example &amp; Co</A>
        <DT><H3>Work</H3>
        <DL><p>
            <DT><A HREF="https://jira.internal/browse/ABC-1">Ticket &lt;1&gt;</A>
        </DL><p>
        <DT><A HREF="javascript:void(0)">A bookmarklet</A>
    </DL><p>
    <DT><A HREF="https://news.example.org/">News</A>
</DL><p>`;

test('bookmark import reads a Chrome export', () => {
    const items = userData.parseBookmarksHtml(CHROME_EXPORT);
    const urls = items.map(i => i.url);
    assert.deepStrictEqual(urls, [
        'https://example.com/',
        'https://jira.internal/browse/ABC-1',
        'https://news.example.org/',
    ], 'javascript: bookmarklets must be skipped, real ones kept');
});

test('bookmark import unescapes entities in titles', () => {
    const items = userData.parseBookmarksHtml(CHROME_EXPORT);
    assert.strictEqual(items[0].title, 'Example & Co');
    assert.strictEqual(items[1].title, 'Ticket <1>');
});

test('bookmark import tracks the enclosing folder', () => {
    const items = userData.parseBookmarksHtml(CHROME_EXPORT);
    assert.strictEqual(items[0].folder, 'Bookmarks bar');
    assert.strictEqual(items[1].folder, 'Work');
    assert.strictEqual(items[2].folder, null, 'a top-level bookmark has no folder');
});

test('bookmark export round-trips through the importer', () => {
    const html = userData.bookmarksToHtml([
        { type: 'folder', title: 'Reading', children: [{ type: 'bookmark', url: 'https://a.example/x?y=1&z=2', title: 'A & B' }] },
        { type: 'bookmark', url: 'https://b.example/', title: 'B' },
    ]);
    const back = userData.parseBookmarksHtml(html);
    assert.strictEqual(back.length, 2);
    assert.strictEqual(back[0].url, 'https://a.example/x?y=1&z=2', 'ampersands survive the round trip');
    assert.strictEqual(back[0].title, 'A & B');
    assert.strictEqual(back[0].folder, 'Reading');
});

test('bookmark import survives a file with no bookmarks', () => {
    assert.deepStrictEqual(userData.parseBookmarksHtml('<html><body>nothing</body></html>'), []);
});

// ── Passwords: CSV ───────────────────────────────────────────────────────────
test('password import reads the Chrome column names', () => {
    const rows = userData.parsePasswordCsv('name,url,username,password\nExample,https://example.com/login,alice,hunter2\n');
    assert.deepStrictEqual(rows, [{ origin: 'https://example.com', username: 'alice', password: 'hunter2' }]);
});

test('password import reads Firefox/Bitwarden column names', () => {
    const rows = userData.parsePasswordCsv('login_uri,login_username,login_password\nexample.org,bob,s3cret\n');
    assert.deepStrictEqual(rows, [{ origin: 'https://example.org', username: 'bob', password: 's3cret' }]);
});

test('password import handles quoted fields, commas and doubled quotes', () => {
    const rows = userData.parsePasswordCsv('url,username,password\n"https://a.example","al,ice","pa""ss"\n');
    assert.strictEqual(rows[0].username, 'al,ice');
    assert.strictEqual(rows[0].password, 'pa"ss');
});

test('password import skips rows with no password', () => {
    const rows = userData.parsePasswordCsv('url,username,password\nhttps://a.example,alice,\nhttps://b.example,bob,x\n');
    assert.strictEqual(rows.length, 1);
    assert.strictEqual(rows[0].origin, 'https://b.example');
});

test('password import returns nothing when the columns are missing', () => {
    assert.deepStrictEqual(userData.parsePasswordCsv('foo,bar\n1,2\n'), []);
});

test('password export quotes what needs quoting', () => {
    const csv = userData.passwordsToCsv([{ origin: 'https://a.example', username: 'a,b', password: 'q"q' }]);
    assert.strictEqual(csv, 'url,username,password\nhttps://a.example,"a,b","q""q"\n');
});

test('CSV parser strips a BOM', () => {
    const rows = userData.parseCsv('﻿url,username,password\nhttps://a.example,a,b\n');
    assert.strictEqual(rows[0][0], 'url');
});

// ── Navigation history (back/forward tree) ───────────────────────────────────
test('restoring a tab rebuilds a walkable back/forward tree', () => {
    const nav = new NavigationHistory();
    nav.restoreTab(7, [
        { url: 'https://a.example', title: 'A' },
        { url: 'https://b.example', title: 'B' },
        { url: 'https://c.example', title: 'C' },
    ], 2);
    assert.strictEqual(nav.getCurrentUrl(7), 'https://c.example');
    assert.strictEqual(nav.canGoBack(7), true);
    assert.strictEqual(nav.canGoForward(7), false);
    assert.strictEqual(nav.goBack(7), 'https://b.example');
    assert.strictEqual(nav.goBack(7), 'https://a.example');
    assert.strictEqual(nav.goBack(7), null, 'the oldest entry has nothing behind it');
    assert.strictEqual(nav.goForward(7), 'https://b.example');
});

test('restore clamps an out-of-range current index', () => {
    const nav = new NavigationHistory();
    nav.restoreTab(1, ['https://a.example', 'https://b.example'], 99);
    assert.strictEqual(nav.getCurrentUrl(1), 'https://b.example');
});

test('restore keeps entry titles for the history dropdown', () => {
    const nav = new NavigationHistory();
    nav.restoreTab(2, [{ url: 'https://a.example', title: 'Alpha' }, { url: 'https://b.example', title: 'Beta' }], 1);
    const titles = nav.getHistory(2).entries.map(e => e.title);
    assert.deepStrictEqual(titles, ['Alpha', 'Beta']);
});

test('a new entry after going back truncates the forward branch', () => {
    const nav = new NavigationHistory();
    nav.restoreTab(3, ['https://a.example', 'https://b.example', 'https://c.example'], 2);
    nav.goBack(3);
    nav.addEntry(3, 'https://d.example');
    assert.strictEqual(nav.canGoForward(3), false);
    assert.strictEqual(nav.getCurrentUrl(3), 'https://d.example');
});

// ── URL safety ───────────────────────────────────────────────────────────────
test('sanitizeUrl refuses javascript: and data: urls', () => {
    assert.notStrictEqual(sanitizeUrl('javascript:alert(1)'), 'javascript:alert(1)');
    assert.notStrictEqual(sanitizeUrl('data:text/html,<script>x</script>'), 'data:text/html,<script>x</script>');
});

test('isBlockedProtocol knows the addresses that run code, and nothing else', () => {
    for (const url of ['javascript:alert(1)', 'JavaScript:x', ' data:text/html,x', 'vbscript:x'])
        assert.strictEqual(isBlockedProtocol(url), true, url);
    for (const url of ['https://example.com', 'file:///x', 'about:blank', 'mailto:a@b.example', 'data', 'plain text', '', null, undefined])
        assert.strictEqual(isBlockedProtocol(url), false, String(url));
});

test('sanitizeUrl keeps ordinary web urls intact', () => {
    assert.strictEqual(sanitizeUrl('https://example.com/a?b=1#c'), 'https://example.com/a?b=1#c');
});

test('only http(s) may be handed to the OS', () => {
    assert.strictEqual(isSafeExternal('https://example.com'), true);
    assert.strictEqual(isSafeExternal('file:///etc/passwd'), false);
    assert.strictEqual(isSafeExternal('javascript:alert(1)'), false);
});

// ── IPC sender trust (privileged handlers) ────────────────────────────────────
const { isTrustedInternalUrl } = require(path.join(root, 'features/ipc-guard'));
const { pathToFileURL } = require('url');
test('a file:// page inside the app root is a trusted internal sender', () => {
    const url = pathToFileURL(path.join(root, 'renderer/Settings/index.html')).href;
    assert.strictEqual(isTrustedInternalUrl(url), true);
    const chrome = pathToFileURL(path.join(root, 'renderer/Browser/index.html')).href;
    assert.strictEqual(isTrustedInternalUrl(chrome), true);
});
test('web content is never a trusted internal sender', () => {
    assert.strictEqual(isTrustedInternalUrl('https://evil.com/Settings/x'), false);
    assert.strictEqual(isTrustedInternalUrl('http://localhost/Settings/'), false);
    assert.strictEqual(isTrustedInternalUrl('chrome-extension://abc/page.html'), false);
});
test('a local file outside the app root is not a trusted internal sender', () => {
    const outside = pathToFileURL(path.join(require('os').tmpdir(), 'evil', 'renderer', 'Settings', 'index.html')).href;
    assert.strictEqual(isTrustedInternalUrl(outside), false);
});

// ── Preload selection (privileged Settings preload) ──────────────────────────
const preloadForPage = require(path.join(root, 'features/tabs/preload-for-page'));
test('only the internal Settings page gets the privileged preload', () => {
    assert.ok(preloadForPage('settings').endsWith('settings-preload.js'));
    const settingsFile = pathToFileURL(path.join(root, 'renderer/Settings/index.html')).href;
    assert.ok(preloadForPage(settingsFile).endsWith('settings-preload.js'));
});
test('a remote /Settings/ url never gets the privileged preload', () => {
    assert.ok(preloadForPage('https://evil.com/Settings/').endsWith('preload.js'));
    assert.ok(!preloadForPage('https://evil.com/Settings/').endsWith('settings-preload.js'));
    assert.ok(preloadForPage('https://example.com/').endsWith('preload.js'));
    assert.ok(preloadForPage('newtab').endsWith('preload.js'));
});

// ── Back/forward: native bfcache fast-path vs loadURL fallback ────────────────
const navMixin = require(path.join(root, 'features/tabs/navigation'));
function navStub(nativeEntries, nativeActive) {
    // A tab whose webContents records whether native history or loadURL was used.
    const calls = { loadURL: null, nativeBack: 0, nativeForward: 0 };
    let active = nativeActive;
    const nav = {
        getActiveIndex: () => active,
        length: () => nativeEntries.length,
        getEntryAtIndex: (i) => nativeEntries[i] ? { url: nativeEntries[i] } : undefined,
        canGoBack: () => active > 0,
        canGoForward: () => active < nativeEntries.length - 1,
        goBack: () => { calls.nativeBack++; active--; },
        goForward: () => { calls.nativeForward++; active++; },
    };
    const tab = {
        setNavigatingProgrammatically: () => { },
        webContents: { navigationHistory: nav, loadURL: (u) => { calls.loadURL = u; } },
    };
    const history = new NavigationHistory();
    history.initializeTab(1, 'https://a.example/');
    history.addEntry(1, 'https://b.example/');
    history.addEntry(1, 'https://c.example/'); // tree now at C
    const tabs = tabsWith({ 1: { view: tab } }, {
        navigationHistory: history,
        _loadBlank: () => { },
        sendNavigationUpdate: () => { },
    });
    return { tabs, tab, calls };
}
test('back restores from the native cache when histories agree', () => {
    // Native history mirrors the tree [A,B,C], active at C.
    const { tabs, calls } = navStub(['https://a.example/', 'https://b.example/', 'https://c.example/'], 2);
    navMixin.goBack.call(tabs, 1);
    assert.strictEqual(calls.nativeBack, 1, 'used native goBack');
    assert.strictEqual(calls.loadURL, null, 'did not reload');
    assert.strictEqual(tabs.tab(1).url, 'https://b.example/', 'landed on the right url');
});
test('back falls back to loadURL when native history diverges', () => {
    // Restored-tab shape: native history holds only the current entry.
    const { tabs, calls } = navStub(['https://c.example/'], 0);
    navMixin.goBack.call(tabs, 1);
    assert.strictEqual(calls.nativeBack, 0, 'did not use native goBack');
    assert.strictEqual(calls.loadURL, 'https://b.example/', 'reloaded the correct url');
    assert.strictEqual(tabs.tab(1).url, 'https://b.example/', 'landed on the right url');
});
test('forward restores from the native cache when histories agree', () => {
    const { tabs, calls } = navStub(['https://a.example/', 'https://b.example/', 'https://c.example/'], 2);
    navMixin.goBack.call(tabs, 1); // → B (native)
    navMixin.goForward.call(tabs, 1); // → C (native)
    assert.strictEqual(calls.nativeForward, 1, 'used native goForward');
    assert.strictEqual(tabs.tab(1).url, 'https://c.example/', 'landed on the right url');
});

// ── Update version comparison ────────────────────────────────────────────────
test('version comparison orders releases correctly', () => {
    assert.strictEqual(updates.compareVersions('1.2.3', '1.2.2'), 1);
    assert.strictEqual(updates.compareVersions('1.2.3', '1.3.0'), -1);
    assert.strictEqual(updates.compareVersions('2.0.0', '1.99.99'), 1);
    assert.strictEqual(updates.compareVersions('1.0.0', '1.0.0'), 0);
});

test('version comparison tolerates tags and pre-release suffixes', () => {
    assert.strictEqual(updates.compareVersions('v1.4.0', '1.3.9'), 1);
    assert.strictEqual(updates.compareVersions('1.4.0-beta.2', '1.4.0'), 0);
    assert.strictEqual(updates.compareVersions('garbage', '1.0.0'), 0, 'unparseable means "do not claim an update"');
});

// ── Search engines ───────────────────────────────────────────────────────────
const fakePersistence = (initial = []) => {
    let stored = initial;
    return { get: () => stored, set: (_k, v) => { stored = v; } };
};

test('a bare query goes to the default engine', () => {
    searchEngines.init(fakePersistence());
    const r = searchEngines.resolve('electron docs', 'duckduckgo');
    assert.strictEqual(r.url, 'https://duckduckgo.com/?q=electron%20docs');
    assert.strictEqual(r.viaKeyword, false);
});

test('a keyword prefix routes to that engine for one search', () => {
    searchEngines.init(fakePersistence());
    const r = searchEngines.resolve('b electron docs', 'google');
    assert.strictEqual(r.engine.id, 'bing');
    assert.strictEqual(r.query, 'electron docs');
    assert.strictEqual(r.viaKeyword, true);
});

test('a bare keyword with no query is just a search for that word', () => {
    searchEngines.init(fakePersistence());
    const r = searchEngines.resolve('b', 'google');
    assert.strictEqual(r.engine.id, 'google');
    assert.strictEqual(r.query, 'b');
});

test('custom engines can be added, used by keyword, and removed', () => {
    const store = fakePersistence();
    searchEngines.init(store);
    const saved = searchEngines.upsert({ name: 'Wiki', keyword: 'w', url: 'https://en.wikipedia.org/w/index.php?search=%s' });
    assert.ok(searchEngines.all().some(e => e.id === saved.id));
    const r = searchEngines.resolve('w electron', 'google');
    assert.strictEqual(r.engine.name, 'Wiki');
    assert.strictEqual(r.url, 'https://en.wikipedia.org/w/index.php?search=electron');
    assert.strictEqual(searchEngines.remove(saved.id), true);
    assert.strictEqual(searchEngines.all().some(e => e.id === saved.id), false);
});

test('an engine without %s is rejected', () => {
    searchEngines.init(fakePersistence());
    assert.throws(() => searchEngines.upsert({ name: 'Bad', url: 'https://example.com/search' }));
});

test('a custom engine cannot hijack a built-in id', () => {
    searchEngines.init(fakePersistence());
    const saved = searchEngines.upsert({ id: 'google', name: 'Not Google', url: 'https://evil.example/?q=%s' });
    assert.notStrictEqual(saved.id, 'google');
    assert.strictEqual(searchEngines.byId('google').name, 'Google');
});

test('query encoding survives characters that would break a URL', () => {
    searchEngines.init(fakePersistence());
    const r = searchEngines.resolve('a&b=c #d', 'google');
    assert.strictEqual(r.url, 'https://www.google.com/search?q=a%26b%3Dc%20%23d');
});

// ── Default browser: incoming link argv ──────────────────────────────────────
test('an incoming link is picked out of argv', () => {
    assert.strictEqual(defaultBrowser.firstUrlIn(['/path/app', '--flag', 'https://example.com/x']), 'https://example.com/x');
    assert.strictEqual(defaultBrowser.firstUrlIn(['/path/app', '--flag']), null);
    assert.strictEqual(defaultBrowser.firstUrlIn([]), null);
});

// ── Omnibox helpers (renderer/lib/util.js) ───────────────────────────────────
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
        { type: 'action', query: 'you' },   // base row (index 0)
        { url: 'https://youtube.com/' },     // index 1 — the row the user arrowed to
        { url: 'https://you.com/' },
    ];
    // A later merge reorders the list; the active url is now at index 2.
    const next = [
        { type: 'action', query: 'you' },
        { type: 'google', query: 'you tube' },
        { url: 'https://youtube.com/' },     // same identity, moved
    ];
    assert.strictEqual(chromeUtil.reindexActive(prev, 1, next), 2, 'follows the url across a merge');
    // The active row is gone from the next list → fall back to the base row.
    const gone = [{ type: 'action', query: 'you' }, { url: 'https://other.com/' }];
    assert.strictEqual(chromeUtil.reindexActive(prev, 1, gone), 0);
    // Nothing was active → base row.
    assert.strictEqual(chromeUtil.reindexActive(prev, -1, next), 0);
    // Empty next list → no selection.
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
    // One rule, so the new-tab page and the omnibox can't drift. Real URLs pass through; a bare domain gets https; a northstar:// or
    // file:// scheme passes; anything else becomes a search.
    const E = [{ id: 'google', url: 'https://www.google.com/search?q=%s' }];
    const nav = (t) => chromeUtil.toNavigableUrl(t, E, 'google');
    assert.strictEqual(nav('https://a.com/p'), 'https://a.com/p');
    assert.strictEqual(nav('example.com/x'), 'https://example.com/x');
    assert.strictEqual(nav('northstar://home'), 'northstar://home');
    assert.strictEqual(nav('file:///tmp/x'), 'file:///tmp/x');
    assert.strictEqual(nav('hello world'), 'https://www.google.com/search?q=hello%20world');
    assert.strictEqual(nav('   '), '', 'blank resolves to nothing');
    // A leading ? forces a search (Ctrl+E), even for something address-shaped.
    assert.strictEqual(nav('?example.com'), 'https://www.google.com/search?q=example.com');
    assert.strictEqual(nav('? two words'), 'https://www.google.com/search?q=two%20words');
    assert.strictEqual(nav('?'), '', 'a bare ? is nothing to search');
});

// New-tab page: suggestions under the field and the most-visited tiles. Local
// only (no network), open tabs first so tab search lives in the NTP field.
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

// Ctrl+Shift+A: the NTP's tab-search mode lists every open tab before you type
// (Chrome's tab search does), filters as you do, and keeps two tabs on the same
// page apart — each row is its own tab.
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

// NTP shortcut tiles (Phase 4): your own tiles first and always shown, then the
// space's Essentials, then most-visited to fill — minus any you hid.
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

// Drag-reorder sends only the tabs the sidebar draws (this space, no
// Essentials). reorderTabs demanded EVERY tab, so with two spaces a drag was
// silently dropped. mergeOrder lays the drawn tabs into their own slots and
// leaves every other tab where it was.
test('mergeOrder reorders a subset in place, other tabs keep their slots', () => {
    assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1, 2, 3, 4], [4, 1, 3]), [0, 4, 2, 1, 3]);
    assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1, 2], [2, 1, 0]), [2, 1, 0], 'a full order is taken as-is');
    assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1, 2], [9, 2, 0]), [2, 1, 0], 'unknown indices ignored');
    assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1, 2], [2, 2, 0]), [2, 1, 0], 'duplicates ignored');
    assert.deepStrictEqual(chromeUtil.mergeOrder([0, 1], []), [0, 1]);
});

// Error page copy (ui-polish U0-2): plain language, then what to do. Codes
// are Chromium net errors (did-fail-load errorCode). No bare "404" here — a
// network failure is not an HTTP status.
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
    // The omnibox remote pass (P0-2) must hit the network on the first keystroke
    // (leading edge), then NOT again for a burst of fast keystrokes inside the
    // window. Synchronously observable: the first call runs now, the rest don't.
    let calls = 0;
    const t = chromeUtil.throttle(() => calls++, 100);
    t('a'); // leading edge → runs immediately
    t('b'); // within the window → deferred, not run now
    t('c');
    assert.strictEqual(calls, 1, 'only the leading call runs synchronously');
    t.cancel(); // drop the pending trailing call so no timer outlives the test
    assert.strictEqual(calls, 1, 'cancel leaves the leading call as the only one');
});

// ── Localisation ─────────────────────────────────────────────────────────────
test('every English string has a Spanish counterpart', () => {
    const en = require(path.join(root, 'locales/en.json')).strings;
    const es = require(path.join(root, 'locales/es.json')).strings;
    const missing = Object.keys(en).filter(k => !(k in es));
    assert.deepStrictEqual(missing, [], 'untranslated keys fall back to English, but the shipped locale should be complete');
    const extra = Object.keys(es).filter(k => !(k in en));
    assert.deepStrictEqual(extra, [], 'a Spanish key with no English source is a typo');
});

test('placeholders survive translation', () => {
    const en = require(path.join(root, 'locales/en.json')).strings;
    const es = require(path.join(root, 'locales/es.json')).strings;
    for (const [key, value] of Object.entries(en)) {
        const holes = (value.match(/\{\w+\}/g) || []).sort();
        const theirs = ((es[key] || '').match(/\{\w+\}/g) || []).sort();
        assert.deepStrictEqual(theirs, holes, `${key} must keep the same placeholders`);
    }
});

test('a missing key renders as the key, never as blank', () => {
    chromeI18n.init({ catalogue: { 'a.b': 'Hello' }, locale: 'en' });
    assert.strictEqual(chromeI18n.t('a.b'), 'Hello');
    assert.strictEqual(chromeI18n.t('nope.missing'), 'nope.missing');
});

test('translation fills placeholders', () => {
    chromeI18n.init({ catalogue: { 'greet': 'Continue to {host} anyway' }, locale: 'en' });
    assert.strictEqual(chromeI18n.t('greet', { host: 'example.com' }), 'Continue to example.com anyway');
});

test('the clock follows the locale rather than a fixed 24-hour format', () => {
    const at = new Date('2026-08-17T15:04:00');
    chromeI18n.init({ catalogue: {}, locale: 'en-US' });
    const us = chromeI18n.time(at);
    chromeI18n.init({ catalogue: {}, locale: 'de-DE' });
    const de = chromeI18n.time(at);
    assert.ok(/PM/i.test(us), `expected a 12-hour clock in en-US, got ${us}`);
    assert.ok(!/PM/i.test(de) && de.includes('15'), `expected a 24-hour clock in de-DE, got ${de}`);
});

test('file sizes use the locale decimal separator', () => {
    chromeI18n.init({ catalogue: {}, locale: 'en-US' });
    assert.strictEqual(chromeI18n.bytes(1536000), '1.5 MB');
    chromeI18n.init({ catalogue: {}, locale: 'es-ES' });
    assert.strictEqual(chromeI18n.bytes(1536000), '1,5 MB');
    chromeI18n.init({ catalogue: {}, locale: 'en-US' });
    assert.strictEqual(chromeI18n.bytes(512), '512 B', 'bytes stay whole');
});

test('locale resolution falls back from a region to its language, then English', () => {
    assert.strictEqual(i18n.resolve('es-419'), 'es');
    assert.strictEqual(i18n.resolve('es'), 'es');
    assert.strictEqual(i18n.resolve('sv-SE'), 'en', 'no catalogue → English, not a blank UI');
});

// ── Overlay placement ────────────────────────────────────────────────────────
// Panels used to invent their own geometry (six widths, four gaps, two
// hardcoded y values). These pin the one rule they all follow now.
const { panelBounds, CARD_TOP, SHELL_PAD, SHELL_TOP, BAR_H } = require(path.join(root, 'features/overlay-bounds'));
const fakeWin = (width = 1440, height = 900) => ({ getContentBounds: () => ({ x: 0, y: 0, width, height }) });
/* A control sitting in the toolbar, derived from the bar rather than written
   out: these fixtures were literal pixels for a 40px bar, so shortening the bar
   made them stop describing a toolbar button at all — and the tests failed for
   the fixture's reason, not the code's. */
const CTRL = 32;
const toolbarAnchor = (right, w = 30) => ({
    left: right - w, right,
    top: SHELL_TOP + Math.round((BAR_H - CTRL) / 2),
    bottom: SHELL_TOP + Math.round((BAR_H - CTRL) / 2) + CTRL,
});

test('a panel from the toolbar opens in the page card\'s top-right corner', () => {
    const b = panelBounds(fakeWin(), { anchor: toolbarAnchor(1304), width: 320, height: 177 });
    assert.strictEqual(b.y, CARD_TOP, 'level with the top of the page card');
    assert.strictEqual(b.x + b.width, 1440 - SHELL_PAD, 'flush with the shell gutter');
});

test('toolbar panels share an edge whichever icon opened them', () => {
    const mk = (right) => panelBounds(fakeWin(), { anchor: toolbarAnchor(right), width: 320, height: 177 });
    assert.strictEqual(mk(1304).x, mk(1432).x, 'the icons are one cluster, not three anchors');
});

test('the theme panel opens beside the sidebar, level with the click', () => {
    // Right-clicking a space is about that space, so its panel hangs off the
    // rail at the point you clicked — not in the toolbar's shared corner, which
    // is where an anchor-less panel goes.
    const RAIL = 256, CLICK_Y = 300;
    const b = panelBounds(fakeWin(), {
        anchor: { left: RAIL, right: RAIL, top: CLICK_Y, bottom: CLICK_Y },
        width: 340, height: 500, align: 'left',
    });
    assert.strictEqual(b.x, RAIL, 'card starts on the rail edge');
    assert.strictEqual(b.y, CLICK_Y + SHELL_PAD, 'card sits just under the click');
    // …and a click low enough that the panel would not fit flips it upward
    // rather than squashing it.
    const low = panelBounds(fakeWin(), {
        anchor: { left: RAIL, right: RAIL, top: 860, bottom: 880 },
        width: 340, height: 500, align: 'left',
    });
    assert.strictEqual(low.height, 500, 'keeps its full height');
    assert.ok(low.y + 500 <= 880, 'opens above the click');
});

test('a tall panel slides to fit rather than being squashed', () => {
    // The default window is 800x600. A 500px panel triggered from the middle of
    // the sidebar fits neither below the click nor entirely above it, and the
    // old behaviour — trim to whatever is left — left every control in the
    // theme panel scrolled out of view.
    const small = { getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) };
    const b = panelBounds(small, {
        anchor: { left: 256, right: 256, top: 300, bottom: 300 },
        width: 340, height: 500, align: 'left',
    });
    assert.strictEqual(b.height, 500, 'keeps its full height');
    assert.ok(b.y >= CARD_TOP, 'never tucks under the toolbar');
    assert.ok(b.y + b.height <= 600 - SHELL_PAD, 'stays inside the window');
});


test('a panel triggered low in the window opens upwards instead of being squashed', () => {
    const b = panelBounds(fakeWin(), { anchor: { left: 9, right: 39, top: 862, bottom: 892 }, width: 320, height: 177 });
    assert.strictEqual(b.height, 177, 'keeps its full height');
    assert.ok(b.y + b.height <= 892, 'sits above the trigger');
});

test('a panel anchored to the address field hangs from it, not from the corner', () => {
    const b = panelBounds(fakeWin(), { anchor: { ...toolbarAnchor(557, 22), left: 535 }, align: 'left', width: 320, height: 300 });
    assert.strictEqual(b.x, 535);
    assert.strictEqual(b.y, CARD_TOP);
});

test('with tabs on top, toolbar panels open below the strip AND the toolbar', () => {
    const { setTabsOnTop, TABSTRIP_H } = require(path.join(root, 'features/overlay-bounds'));
    const a = toolbarAnchor(1304);
    setTabsOnTop(true);
    try {
        const b = panelBounds(fakeWin(), { anchor: { ...a, top: a.top + TABSTRIP_H, bottom: a.bottom + TABSTRIP_H }, width: 320, height: 177 });
        assert.strictEqual(b.y, CARD_TOP + TABSTRIP_H);
        assert.strictEqual(b.x + b.width, 1440 - SHELL_PAD, 'still the shared toolbar corner');
    }
    finally { setTabsOnTop(false); }
});

test('the tab strip is one height in the CSS, the page geometry and the panels', () => {
    const { TABSTRIP_H } = require(path.join(root, 'features/overlay-bounds'));
    const tabsSrc = fs.readFileSync(path.join(root, 'features/tabs.js'), 'utf8');
    const num = (re, s) => Number(re.exec(s)?.[1]);
    assert.strictEqual(num(/static TAB_BAR_H = (\d+)/, tabsSrc), TABSTRIP_H);
    for (const f of ['themes.css', 'ui.css']) {
        const css = fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8');
        assert.strictEqual(num(/--tabstrip-h:\s*(\d+)px/, css), TABSTRIP_H, f);
        assert.strictEqual(num(/--frame-pad:\s*(\d+)px/, css), num(/static FRAME_PAD = (\d+)/, tabsSrc), f);
        assert.strictEqual(num(/--frame-radius:\s*(\d+)px/, css), num(/static FRAME_RADIUS = (\d+)/, tabsSrc), f);
    }
});

test('a panel taller than the window stops at the bottom gutter', () => {
    const b = panelBounds(fakeWin(), { anchor: toolbarAnchor(1304), width: 320, height: 1200 });
    assert.strictEqual(b.y + b.height, 900 - SHELL_PAD);
});

// ── Panel shadows ────────────────────────────────────────────────────────────
// A view clips at its bounds, so a panel's view is grown by the shadow's reach
// and its page padded back in by the same numbers. If the two part, the card
// moves off its anchor or the shadow ends in a hard band.
const { withShadow, cardRect, inShadow, SHADOW_GUTTER } = require(path.join(root, 'features/overlay-bounds'));

test('a panel view leaves the shadow its room and the card its place', () => {
    const card = panelBounds(fakeWin(), { anchor: toolbarAnchor(1304), width: 320, height: 177 });
    const v = withShadow(card);
    assert.deepStrictEqual(cardRect(v), card, 'the card does not move');
    assert.ok(v.y >= SHELL_TOP + BAR_H, 'the margin never lies over the toolbar');
    const css = fs.readFileSync(path.join(root, 'renderer/styles/surface.css'), 'utf8');
    const pad = /html\.casts-shadow > body \{[^}]*padding: calc\((\d+)px[^)]*\)\) calc\((\d+)px[^)]*\)\) calc\((\d+)px/.exec(css);
    assert.ok(pad, 'the page pads itself back in');
    assert.deepStrictEqual(pad.slice(1).map(Number), [SHADOW_GUTTER.top, SHADOW_GUTTER.x, SHADOW_GUTTER.bottom]);
});

test('a press on a panel\'s shadow is outside the panel', () => {
    const v = withShadow({ x: 100, y: 54, width: 320, height: 177 });
    assert.strictEqual(inShadow(v, SHADOW_GUTTER.x, SHADOW_GUTTER.top), false, 'the card\'s first pixel');
    assert.strictEqual(inShadow(v, SHADOW_GUTTER.x + 319, SHADOW_GUTTER.top + 176), false, 'and its last');
    assert.strictEqual(inShadow(v, SHADOW_GUTTER.x - 1, 60), true);
    assert.strictEqual(inShadow(v, 60, SHADOW_GUTTER.top + 177), true);
});

test('every view that casts a shadow loads a page that pads for it', () => {
    const files = [...fs.readdirSync(path.join(root, 'ipc')).map(f => 'ipc/' + f), 'features/permission-ui.js'].filter(f => f.endsWith('.js'));
    const pages = files.flatMap(f => {
        const src = fs.readFileSync(path.join(root, f), 'utf8');
        return /shadow: true|definePanel\(/.test(src) ? [...new Set(src.match(/renderer\/(?!Browser)\w+\/index\.html/g))] : [];
    });
    assert.ok(pages.length >= 10, pages.join());
    for (const p of pages)
        assert.ok(/<html[^>]*casts-shadow/.test(fs.readFileSync(path.join(root, p), 'utf8')), p);
});

// ── A page view's ground ─────────────────────────────────────────────────────
// White before the first paint is a white flash on a dark theme.
const pageGround = require(path.join(root, 'features/tabs/page-ground'));
function groundTab() {
    const wc = new (require('events'))();
    wc.ipc = new (require('events'))();
    wc.isDestroyed = () => false;
    wc.isLoading = () => false;
    return { webContents: wc, color: null, getVisible: () => true, setBackgroundColor(c) { this.color = c; } };
}

test('a web page gets its white ground at its first paint, not before', () => {
    const t = groundTab();
    pageGround.apply(t, false);
    assert.strictEqual(t.color, pageGround.CLEAR, 'nothing painted yet');
    pageGround.apply(t, false); // did-navigate: committed, still unpainted
    assert.strictEqual(t.color, pageGround.CLEAR);
    t.webContents.ipc.emit('page:painted');
    assert.strictEqual(t.color, pageGround.WHITE);
    pageGround.apply(t, false);
    assert.strictEqual(t.color, pageGround.WHITE, 'a later navigation keeps it');
    pageGround.reset(t);
    assert.strictEqual(t.color, pageGround.CLEAR, 'a discarded renderer starts over');
    t.webContents.ipc.emit('page:painted');
    assert.strictEqual(t.color, pageGround.WHITE);
});

test('an internal page stays clear whatever paints', () => {
    const t = groundTab();
    pageGround.apply(t, false);
    pageGround.apply(t, true);
    t.webContents.ipc.emit('page:painted');
    assert.strictEqual(t.color, pageGround.CLEAR);
});

// ── The arrow cursor ─────────────────────────────────────────────────────────
// The hand means "a link". The browser's own controls keep the arrow, as native
// ones do; only the rows that ARE links (history, new-tab page) take the hand.
test('browser controls keep the arrow cursor', () => {
    const dirs = fs.readdirSync(path.join(root, 'renderer'), { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== 'NewTab');
    const files = dirs.flatMap(d => fs.readdirSync(path.join(root, 'renderer', d.name)).filter(f => f.endsWith('.css')).map(f => `renderer/${d.name}/${f}`));
    const LINKS = { 'renderer/styles/page.css': 1, 'renderer/styles/ui.css': 1 }; // .list-row; the .cursor-pointer utility
    for (const f of files) {
        const css = fs.readFileSync(path.join(root, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        const n = (css.match(/cursor:\s*pointer/g) || []).length;
        assert.ok(n <= (LINKS[f] || 0), `${f}: ${n} hand cursors — use cursor: default`);
    }
});

// ── The omnibox dropdown ─────────────────────────────────────────────────────
// The one overlay that still casts a shadow, so the one whose view has to make
// room for it. The three numbers below live in ipc/suggestions.js and again as
// the body padding in renderer/Suggestions/styles.css — they have drifted apart
// twice, and each time the shadow came back as a hard band at the view's edge.
const suggestions = require(path.join(root, 'ipc/suggestions'));

test('the dropdown lands exactly on the address field', () => {
    // `bounds` is where the CARD goes; the view grows around it and must never
    // move it. The card used to sit 4px low, because the page padded the top
    // for a shadow gutter that main had not accounted for — so the gap under
    // the field was drawn twice.
    const field = { left: 256, top: 46, width: 1100 }; // .omnibox rect, +4px
    const v = suggestions.itemBounds(field, 4);
    const { PAD_X, PAD_BOTTOM } = suggestions;
    assert.strictEqual(v.x + PAD_X, field.left, 'card keeps the field\'s left edge');
    assert.strictEqual(v.y, field.top, 'no top pad: the view starts where the card does');
    assert.strictEqual(v.width - PAD_X * 2, field.width, 'card is exactly as wide as the field');
});

test('the dropdown view has room for its shadow on the sides and below', () => {
    /* The view is a constant height now, so the gutter is whatever is left
       under the card — and the case that has to still fit is the FULLEST one,
       eight rows, where there is least room to spare. */
    const v = suggestions.itemBounds({ left: 256, top: 46, width: 400 }, 8);
    const { PAD_X, PAD_BOTTOM, ITEM_HEIGHT } = suggestions;
    const fullCardH = 8 * ITEM_HEIGHT + 8; // rows + the card's own padding
    assert.strictEqual(v.height - fullCardH, PAD_BOTTOM, 'a full list still leaves the whole shadow');
    assert.ok(PAD_X >= 20 && PAD_BOTTOM >= 26,
        'sized from the measured reach of 0 6px 16px — shrinking these clips it');
});

test('the dropdown keeps the field\'s left edge even at the window edge', () => {
    // Clamping x to 0 for a field near the left edge shifted the card right of
    // the field instead. The part that hangs off the window is only shadow.
    const v = suggestions.itemBounds({ left: 4, top: 46, width: 300 }, 2);
    assert.strictEqual(v.x + suggestions.PAD_X, 4, 'card still starts on the field');
    assert.ok(v.x < 0, 'the view is allowed off-window; nobody can see shadow there');
});

test('a full dropdown fits without scrolling', () => {
    // The list is capped at 8 rows in renderer.js; the panel has to leave room
    // for all of them plus the gutter, or the last row scrolls.
    const { ITEM_HEIGHT, LIST_CHROME, MAX_HEIGHT } = suggestions;
    assert.strictEqual(MAX_HEIGHT, 8 * ITEM_HEIGHT + LIST_CHROME);
    const v = suggestions.itemBounds({ left: 256, top: 46, width: 400 }, 8);
    assert.strictEqual(v.height, MAX_HEIGHT, 'eight rows are not trimmed');
});

test('the dropdown is the same height whatever it is showing', () => {
    /* It used to be sized to the result count, so the box resized on every
       keystroke and its edge moved under the cursor while you typed. One
       result or eight, the surface holds still. */
    const at = (n) => suggestions.itemBounds({ left: 256, top: 46, width: 400 }, n).height;
    const heights = new Set([at(0), at(1), at(3), at(8), at(50)]);
    assert.strictEqual(heights.size, 1, 'the panel resized with its contents');
    assert.strictEqual(at(1), suggestions.MAX_HEIGHT, 'and it is the height that fits a full list');
});


// ── Sidebar clamp ────────────────────────────────────────────────────────────
// The drag in the chrome and the main process (which takes over once the
// pointer is over the page view) MUST agree, or the sidebar keeps shrinking on
// screen after the page has stopped moving.
test('the sidebar clamp stops at its minimum however far you drag', () => {
    assert.strictEqual(chromeUtil.clampSidebarWidth(40, 1440), 178);
    assert.strictEqual(chromeUtil.clampSidebarWidth(-500, 1440), 178);
    assert.strictEqual(chromeUtil.clampSidebarWidth(0, 1440), 178);
});

test('…and at its maximum', () => {
    assert.strictEqual(chromeUtil.clampSidebarWidth(5000, 1440), 426);
});

test('the limits scale with the window but keep absolute floors', () => {
    const wide = chromeUtil.sidebarLimits(2560);
    assert.ok(wide.min > 178 && wide.max > 426, 'a wide window gets a wider band');
    const tiny = chromeUtil.sidebarLimits(600);
    assert.strictEqual(tiny.min, 178, 'never narrower than usable');
    assert.strictEqual(tiny.max, 178, 'a narrow window caps the sidebar at its floor');
    assert.strictEqual(chromeUtil.sidebarLimits(800).max, 200, 'a quarter of a narrow window');
    assert.strictEqual(chromeUtil.sidebarLimits(1100).max, 326, 'the full band from 1100 up');
});

test('a width inside the band is left alone', () => {
    assert.strictEqual(chromeUtil.clampSidebarWidth(256, 1440), 256);
});

// ── Shortcut hint format (ui-polish U1-1) ────────────────────────────────────
// One format for every menu: Ctrl+Shift+N on Windows/Linux, ⇧⌘N on macOS,
// built from an Electron accelerator string in one place.
test('formatAccelerator renders one hint format per platform', () => {
    const { formatAccelerator: f } = require(path.join(root, 'renderer/lib/keys'));
    assert.strictEqual(f('CmdOrCtrl+Shift+N', 'win32'), 'Ctrl+Shift+N');
    assert.strictEqual(f('CmdOrCtrl+Shift+N', 'darwin'), '⇧⌘N');
    assert.strictEqual(f('CmdOrCtrl+Alt+T', 'linux'), 'Ctrl+Alt+T');
    assert.strictEqual(f('CmdOrCtrl+Alt+T', 'darwin'), '⌥⌘T');
    assert.strictEqual(f('Shift+CmdOrCtrl+t', 'win32'), 'Ctrl+Shift+T', 'modifier order normalised, key upper-cased');
    assert.strictEqual(f('Ctrl+Tab', 'darwin'), '⌃Tab');
    assert.strictEqual(f('Alt+Left', 'win32'), 'Alt+←');
    assert.strictEqual(f('CmdOrCtrl+Plus', 'win32'), 'Ctrl++');
    assert.strictEqual(f('CmdOrCtrl+,', 'win32'), 'Ctrl+,');
    assert.strictEqual(f('F11', 'win32'), 'F11');
    assert.strictEqual(f('', 'win32'), '');
    assert.strictEqual(f(null, 'win32'), '');
    // Electron templates carry their accelerator into the overlay's rows.
    const { toRows } = require(path.join(root, 'features/overlay-menu'));
    const rows = toRows([{ label: 'Reload', accelerator: 'CmdOrCtrl+R' }, { label: 'Plain' }, { type: 'separator' }]);
    assert.strictEqual(rows[0].accelerator, 'CmdOrCtrl+R');
    assert.ok(!('accelerator' in rows[1]));
});

// ── Permission chip wording (chrome-ux P2-2) ─────────────────────────────────
test('permission chip names what was decided', () => {
    const { chipText } = require(path.join(root, 'renderer/lib/permission-icons'));
    assert.strictEqual(chipText('camera', true), 'Camera allowed');
    assert.strictEqual(chipText('microphone', false), 'Microphone blocked');
    assert.strictEqual(chipText('location', true), 'Location allowed');
    assert.strictEqual(chipText('notifications', false), 'Notifications blocked');
    assert.strictEqual(chipText('nonsense', true), 'Permission allowed');
});

test('brandColor finds an icon\u2019s hue and leaves grey icons alone', () => {
    const icon = (...runs) => runs.flatMap(([n, ...rgba]) => Array(n).fill(rgba).flat());
    assert.strictEqual(chromeUtil.brandColor(icon([200, 255, 102, 0, 255], [56, 255, 255, 255, 255])), 'rgb(255, 102, 0)');
    assert.strictEqual(chromeUtil.brandColor(icon([100, 20, 20, 20, 255], [156, 240, 240, 240, 255])), null, 'black and white');
    assert.strictEqual(chromeUtil.brandColor(icon([250, 255, 0, 0, 0], [6, 10, 10, 10, 255])), null, 'transparent pixels do not count');
    assert.strictEqual(chromeUtil.brandColor([]), null);
});

// ── Hover label placement (ui-polish U1-7) ───────────────────────────────────
// The chrome's own hover label replaces OS tooltips. The page is a native view
// stacked OVER the chrome, so a label must never land on the page card — it
// would be hidden. Try below, above, left, right; first that fits wins.
test('placeHoverLabel keeps the label in the chrome, off the page card', () => {
    const { placeHoverLabel: place } = require(path.join(root, 'renderer/lib/hover-label'));
    const vp = { width: 1200, height: 800 };
    const card = { left: 260, top: 48, right: 1192, bottom: 792 };     // side mode: page right of a 256px sidebar
    const size = { width: 120, height: 24 };
    // A sidebar button: below is free chrome.
    let r = place({ left: 20, top: 100, right: 52, bottom: 132 }, size, vp, card, 6);
    assert.strictEqual(r.side, 'below'); assert.strictEqual(r.y, 138);
    // A toolbar button over the card's top edge: below/above blocked → beside it.
    r = place({ left: 900, top: 10, right: 932, bottom: 42 }, size, vp, card, 6);
    assert.strictEqual(r.side, 'left', 'falls back to the side, inside the bar');
    assert.ok(r.x + size.width <= 900 - 6 + 0.01 && r.y + size.height <= 48, 'stays above the card');
    // Near the viewport edge: x is clamped inside it.
    r = place({ left: 0, top: 100, right: 20, bottom: 120 }, { width: 200, height: 24 }, vp, null, 6);
    assert.ok(r.x >= 4, 'clamped to the left edge');
    // Nowhere fits → null (the caller shows nothing rather than a hidden label).
    assert.strictEqual(place({ left: 600, top: 400, right: 640, bottom: 440 }, size, vp, { left: 0, top: 0, right: 1200, bottom: 800 }, 6), null);
});

// ── displayUrl (ui-polish U1-5) ──────────────────────────────────────────────
// Show meaning, not data: host + the first path segment, no scheme, www. or
// query. One helper for the new-tab page, History and the address-bar dropdown.
// ── One icon set (premium finish) ────────────────────────────────────────────
// Every icon is an Iconaut two-tone icon (Keyline, its twin, for the few it
// lacks): a 24 grid, a 1.75 stroke with round ends, which ui.css draws at
// --icon-stroke whatever the size, over a soft tint. Another set pasted in
// shows as a different grid, a filled drawing or a different stroke.
test('every icon is drawn from one set, as a line', () => {
    const files = [];
    (function walk(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) { if (!/node_modules|vendor|fonts|StyleGuide/.test(p)) walk(p); }
            else if (/\.(html|js|css|svg)$/.test(e.name) && e.name !== 'logo.svg') files.push(p);
        }
    })(path.join(root, 'renderer'));
    const odd = []; let seen = 0;
    for (const f of files) {
        const src = fs.readFileSync(f, 'utf8'); const rel = path.relative(root, f).split(path.sep).join('/');
        if (src.includes('0 0 256 256')) odd.push(`${rel}: an icon on another set's 256 grid`);
        for (const [tag] of src.matchAll(/<svg\b[^>]*0 0 24 24[^>]*>|%3Csvg(?:(?!%3E).)*0 0 24 24(?:(?!%3E).)*%3E/g)) {
            seen++;
            for (const want of [/fill=\\?["']none/, /stroke-width=\\?["']1\.75\\?["']/, /stroke-linecap=\\?["']round/])
                if (!want.test(tag)) { odd.push(`${rel}: ${tag.slice(0, 90)}`); break; }
        }
    }
    assert.ok(seen > 100, `the pattern still finds the icons (${seen})`);
    assert.deepStrictEqual(odd, []);
    for (const f of ['themes.css', 'ui.css'])
        assert.match(fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8'), /--icon-stroke:\s*1\.3px[\s\S]*--icon-tint:\s*\.22;[\s\S]*--icon-tint-on:\s*\.55;[\s\S]*\.i-tint \{ fill-opacity: var\(--icon-tint\); \}/, f);
});

// The interface face is a file: if it is missing or undeclared every page
// quietly falls back to the platform's face.
test('the bundled fonts are declared and present', () => {
    for (const f of ['fonts.css', 'ui.css']) {
        const css = fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8');
        const urls = [...css.matchAll(/url\('(\.\.\/assets\/fonts\/[^']+)'\)/g)].map(m => m[1]);
        assert.deepStrictEqual(urls.map(u => path.basename(u)).sort(), ['geist-latin-ext.woff2', 'geist-latin.woff2', 'geist-mono-latin-ext.woff2', 'geist-mono-latin.woff2'], f);
        for (const u of urls) assert.ok(fs.existsSync(path.join(root, 'renderer/styles', u)), u);
    }
    for (const f of ['themes.css', 'ui.css'])
        for (const t of ['font', 'mono', 'font-display'])
            assert.match(fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8'), new RegExp(`--${t}:\\s*'Geist',`), `${f} --${t}`);
});

// Spaces are drawn as line icons, not colour emoji (premium finish).
test('spaceGlyphs maps space emoji to line icons, ignoring variation selectors', () => {
    const g = require(path.join(root, 'renderer/lib/space-glyphs'));
    const profiles = require(path.join(root, 'features/profiles'));
    for (const e of profiles.EMOJIS)
        assert.ok(g.pathFor(e), `default space emoji ${e} has a drawn glyph`);
    assert.ok(g.pathFor('✈️') && g.pathFor('✈'), 'with and without U+FE0F');
    assert.strictEqual(g.pathFor('🦊'), null, 'unmapped emoji fall back to text');
    assert.strictEqual(g.pathFor(''), null);
    // The pickers offer drawn icons only, once each, and never these two.
    const keys = g.CHOICES.map(([e]) => e.replace(/️/g, ''));
    assert.ok(keys.every(k => g.pathFor(k)), 'every choice is drawn');
    assert.strictEqual(new Set(keys).size, keys.length, 'no duplicate choices');
    for (const banned of ['🐢', '🛰'])
        assert.ok(!keys.includes(banned), `${banned} is not offered`);
    assert.strictEqual(g.labelFor('💼'), 'Work');
    for (const [line, tint] of Object.values(g.PATHS))
        assert.ok(/^M[\d.][^<>"]*$/.test(line) && /^(M[\d.][^<>"]*)?$/.test(tint), 'paths, never markup');
});

test('displayUrl shows host + first path segment', () => {
    const { displayUrl } = require(path.join(root, 'renderer/lib/display-url'));
    assert.strictEqual(displayUrl('https://www.youtube.com/watch?v=abc123&t=9'), 'youtube.com/watch');
    assert.strictEqual(displayUrl('https://github.com/anthropics/claude/pull/12'), 'github.com/anthropics');
    assert.strictEqual(displayUrl('http://example.com/'), 'example.com');
    assert.strictEqual(displayUrl('https://example.com'), 'example.com');
    assert.strictEqual(displayUrl('https://en.wikipedia.org/wiki/Web_browser#History'), 'en.wikipedia.org/wiki');
    assert.strictEqual(displayUrl('https://www.example.com/%E2%9C%93/x'), 'example.com/✓', 'segments are decoded');
    assert.strictEqual(displayUrl('https://WWW.Example.COM/A'), 'example.com/A', 'host lowercased, path kept');
    assert.strictEqual(displayUrl('http://localhost:3000/app'), 'localhost:3000/app', 'port kept');
    assert.strictEqual(displayUrl('northstar://settings'), 'northstar://settings', 'non-web left alone');
    assert.strictEqual(displayUrl('not a url'), 'not a url');
    assert.strictEqual(displayUrl(''), '');
    assert.strictEqual(displayUrl(null), '');
    // A row's two lines: title + displayUrl; no title → host as the title and
    // the path as the secondary line (never the URL twice, never as a title).
    const { rowText } = require(path.join(root, 'renderer/lib/display-url'));
    assert.deepStrictEqual(rowText('Web browser', 'https://en.wikipedia.org/wiki/Web_browser?x=1'), { primary: 'Web browser', secondary: 'en.wikipedia.org/wiki' });
    assert.deepStrictEqual(rowText('', 'https://www.youtube.com/watch?v=1'), { primary: 'youtube.com', secondary: '/watch' });
    assert.deepStrictEqual(rowText('', 'https://example.com/'), { primary: 'example.com', secondary: '' });
    assert.deepStrictEqual(rowText('https://example.com/a', 'https://example.com/a'), { primary: 'example.com', secondary: '/a' }, 'a URL-shaped title is not a title');
    assert.deepStrictEqual(rowText('Settings', 'settings'), { primary: 'Settings', secondary: 'settings' });
});

// Emphasis: one rule for the address-bar dropdown and the new-tab page.
test('emphasis bolds the typed match on page rows, the completion on search rows', () => {
    const { emphasis } = require(path.join(root, 'renderer/lib/display-url'));
    const bold = (segs) => segs.filter(x => x.strong).map(x => x.text).join('|');
    assert.strictEqual(bold(emphasis('Web browser - Wikipedia', 'wiki', 'match')), 'Wiki');
    assert.strictEqual(bold(emphasis('wikipedia', 'wiki', 'completion')), 'pedia');
    assert.strictEqual(bold(emphasis('Example', 'zzz', 'match')), '', 'no match → nothing bold on a page row');
    assert.strictEqual(bold(emphasis('weather', 'zzz', 'completion')), 'weather', 'no match → all of a search row is new');
    assert.strictEqual(emphasis('ABC', 'b', 'match').map(x => x.text).join(''), 'ABC', 'text is kept whole, case and all');
    assert.deepStrictEqual(emphasis('', 'a', 'match'), []);
    assert.strictEqual(bold(emphasis('Hello', '', 'completion')), '', 'empty query → nothing bold');
});

// Recently closed: tabs and hand-closed windows, newest first, each reopenable.
test('recently closed lists tabs and windows newest first, and skips private', () => {
    const rc = require(path.join(root, 'features/recently-closed'));
    rc._closedWindows.length = 0;
    const wd = { tabs: { closedTabHistory: [
        { url: 'https://a.com/', title: 'A', closedAt: 100 },
        { url: 'https://b.com/', title: 'B', closedAt: 300 },
    ] } };
    // A window's saved state never holds its private tabs (tab-record.test.js).
    const fakeTabs = (rows, opts = {}) => ({
        isPrivateWindow: !!opts.privateWindow,
        buildSerializableState: () => ({ tabs: rows, activeIndex: rows.length - 1, profile: opts.space || '1', folders: [] }),
    });
    const realNow = Date.now;
    try {
        Date.now = () => 200;
        rc.recordWindow(fakeTabs([{ url: 'https://w1.com/', title: 'W1' }, { url: 'northstar://home', title: 'Home' }, { url: 'https://w2.com/', title: 'W2' }]));
        rc.recordWindow(fakeTabs([{ url: 'https://p.com/', title: 'P' }], { privateWindow: true }));
        rc.recordWindow(fakeTabs([{ url: 'northstar://home', title: 'Home' }]));
    } finally { Date.now = realNow; }
    const e = rc.entries(wd);
    assert.deepStrictEqual(e.map(x => x.kind === 'tab' ? x.item.title : 'window:' + x.item.tabs.map(t => t.title).join('+')),
        ['B', 'window:W1+W2', 'A'], 'newest first; internal pages and private windows are left out');
    assert.strictEqual(e[1].item.activeIndex, 1, 'the tab you were on, among those kept');
    const tpl = rc.template(wd, null);
    assert.strictEqual(tpl[0].accelerator, 'CmdOrCtrl+Shift+T');
    assert.ok(/W1 and 1 more/.test(tpl[3].label), tpl[3].label);
    rc._closedWindows.length = 0;
});

// ── Three icon sizes ─────────────────────────────────────────────────────────
// 18 for a control's glyph, 14 for a small mark, 12 for an arrow or a close
// (--icon, --icon-sm, --icon-xs). Eleven sizes had crept in, one paste at a time.
// 28 and 40 are the system pages' illustrations.
test('icons are drawn at one of three sizes', () => {
    const files = [];
    (function walk(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
            const p = path.join(d, e.name);
            if (e.isDirectory()) { if (!/StyleGuide|assets/.test(p)) walk(p); }
            else if (/\.(html|js|css)$/.test(e.name)) files.push(p);
        }
    })(path.join(root, 'renderer'));
    const odd = [];
    for (const f of files) {
        const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''), rel = path.relative(root, f).split(path.sep).join('/');
        for (const [tag] of src.matchAll(/<svg\b[^>]*viewBox="0 0 24 24"[^>]*>/g)) {
            const w = /\bwidth="(\d+)"/.exec(tag)?.[1];
            if (w && !['12', '14', '18', '28', '40'].includes(w)) odd.push(`${rel}: ${w}px svg`);
        }
        // Allowed raw: the Windows caption glyphs (10px, as the OS draws them)
        // and other browsers' own logos in the import list.
        if (f.endsWith('.css'))
            for (const [, sel, w] of src.matchAll(/([^{}]*\bsvg[^{}]*)\{[^}]*\bwidth:\s*(\d+px)/g))
                if (!/\.wc-btn|\.imp-icon/.test(sel)) odd.push(`${rel}: ${sel.trim()} ${w}`);
    }
    assert.deepStrictEqual(odd, [], 'use --icon, --icon-sm or --icon-xs');
    for (const f of ['themes.css', 'ui.css']) {
        const css = fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8');
        assert.deepStrictEqual(['icon', 'icon-sm', 'icon-xs'].map(n => new RegExp(`--${n}:\\s*(\\d+)px`).exec(css)?.[1]), ['18', '14', '12'], f);
    }
});

// ── CSS drift guard (ui-polish U1-8) ─────────────────────────────────────────
// Raw values in component CSS bypass the token system (and reduced motion, for
// durations). Durations must be tokens, full stop. Font sizes and radii are a
// RATCHET: each file may hold at most the count it had when the guard landed —
// fixing some lowers the number (then lower the baseline here); adding one
// fails. Comments are stripped first; radius 0 / 50% are allowed.
test('no new raw font sizes, radii or durations in component CSS', () => {
    const BASELINE = { // file: [max raw font-size, max raw border-radius]
        'renderer/Browser/styles.css': [0, 22],
        'renderer/Menu/styles.css': [0, 0],
        'renderer/CtxMenu/styles.css': [0, 0],
        'renderer/NewTab/styles.css': [0, 0], // U1-4: all tokens now
        'renderer/Settings/styles.css': [1, 0], // the icon-only rail's font-size: 0
        'renderer/styles/surface.css': [0, 0],
    };
    // The focus-timer ring's dashoffset moves once per second: a clock, not motion.
    const DURATION_ALLOW = [/stroke-dashoffset 1s linear/];
    for (const [file, [maxFont, maxRadius]] of Object.entries(BASELINE)) {
        const css = fs.readFileSync(path.join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
        const fonts = (css.match(/font-size:\s*\d/g) || []).length;
        const radii = (css.match(/border-radius:\s*(?!0[\s;]|0px|50%)\d/g) || []).length;
        assert.ok(fonts <= maxFont, `${file}: ${fonts} raw font-size values (max ${maxFont}) — use --fs-*`);
        assert.ok(radii <= maxRadius, `${file}: ${radii} raw border-radius values (max ${maxRadius}) — use --r-*`);
        const decls = css.match(/(?:transition|animation)(?:-duration|-delay)?\s*:[^;}]*/g) || [];
        const raw = decls.filter(d => /(^|[\s,(:])\d*\.?\d+m?s\b/.test(d) && !DURATION_ALLOW.some(re => re.test(d)));
        assert.deepStrictEqual(raw, [], `${file}: raw durations — use --dur-* (${raw.join(' | ')})`);
        const bez = css.match(/cubic-bezier\(/g) || [];
        assert.strictEqual(bez.length, 0, `${file}: raw cubic-bezier — use --ease*`);
    }
});

// ── color-scheme per theme (ui-polish U0-1) ──────────────────────────────────
// Native controls (radios, scrollbars, pickers) follow `color-scheme`, not our
// tokens. Without it a light theme kept dark-scheme natives and vice versa —
// the "unchecked radio looks checked" white disc (S1). Every derived theme's
// sheet carries its own mode; the CSS-backed default declares dark on :root.
test('each theme sheet declares its color-scheme', () => {
    for (const f of ['renderer/styles/themes.css', 'renderer/styles/ui.css']) {
        const css = fs.readFileSync(path.join(root, f), 'utf8');
        assert.ok(/:root\s*\{[^}]*color-scheme:\s*dark/.test(css), `${f} :root defaults to color-scheme: dark`);
        assert.ok(/\.radio\s*\{[^}]*appearance:\s*none/.test(css), `${f} has the shared .radio control`);
    }
});

// ── Palette contrast ─────────────────────────────────────────────────────────
// A re-tone is easy to do by eye and easy to get wrong: the light themes had a
// tertiary ink and an accent that fell under 3:1 on their own shell. These read
// the shipped tokens out of ui.css (the file pages actually link) and hold every
// theme to a floor.
const uiCss = fs.readFileSync(path.join(root, 'renderer/styles/ui.css'), 'utf8');

function paletteOf(selector) {
    // ui.css has several blocks per selector (`:root` carries the metrics as
    // well as the palette) — take the one that defines --shell.
    const re = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^{]*\\{([\\s\\S]*?)\\n\\}', 'g');
    for (const m of uiCss.matchAll(re)) {
        if (!m[1].includes('--shell:'))
            continue;
        const out = {};
        for (const [, k, v] of m[1].matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g))
            out[k] = v;
        return out;
    }
    throw new Error('palette not found: ' + selector);
}
const srgb = (c) => { const x = c / 255; return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
function luminance(hex) {
    const h = hex.slice(1);
    const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
    return 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
}
function contrast(a, b) {
    const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
    return (x + 0.05) / (y + 0.05);
}

/* Only two palettes are still written out in CSS: Slate (the default, at
   :root) and private mode. Every other theme is derived at runtime, so the
   same floors are checked against the registry further down instead of
   against a stylesheet block. */
const THEMES = {
    slate: ':root',
    private: 'html[data-private-window="true"]',
};
// [ink, ground, floor] — 4.5 for anything you read, 3 for marks and captions.
const PAIRS = [
    ['text', 'page', 4.5], ['text', 'surface', 4.5],
    ['text-2', 'shell', 4.5], ['text-2', 'surface', 4.5],
    ['text-3', 'shell', 3], ['text-3', 'surface', 3],
    ['accent', 'shell', 3], ['accent', 'page', 3],
    ['danger', 'surface', 3],
];
for (const [name, selector] of Object.entries(THEMES)) {
    test(`${name} palette clears its contrast floors`, () => {
        const p = paletteOf(selector);
        for (const [ink, ground, floor] of PAIRS) {
            const r = contrast(p[ink], p[ground]);
            assert.ok(r >= floor,
                `--${ink} on --${ground} is ${r.toFixed(2)}:1, needs ${floor}:1`);
        }
    });
}

// ── The look (Halo) ──────────────────────────────────────────────────────────
// features/theme-derive.js began as a port of the Rust build's ns-theme crate
// (retired with the CEF build). HALO_SHA256 pins its output for the grid below
// (every curated accent and a set of wheel colours × both modes × every glow ×
// every tint, choose() and nearestAccent() over a 512-colour cube, migrate()
// and appearance round-trips), so any drift in the tables, the OKLCH maths or
// the string formatting is caught. A deliberate palette change updates it
// (last: the toggle knob, --accent-knob).
const halo = require(path.join(root, 'features/theme-derive'));
const HALO_SHA256 = '61b66cf12e1308ec98195cc624c4ba26c2917bdde00a685c9188b02e69156859';

function haloDump() {
    const out = [];
    const ins = ['#ff8800', '#FF8800', 'fff', '#000', '#123', ' #1a62d6 ', '#e5484d', '#46a758', '#8e4ec6', '#777777', '#12a594', '#f2cd37', '#0091ff', '#ffd400', '#0000ff', '#00ff00', '#ff0000', '#ffffff', '#808080', '#zz0000', '', 'magenta', 'teal', 'graphite', 'nope', '#12345', '##abc'];
    const steps = [0, 37, 74, 111, 148, 185, 222, 255];
    const h2 = n => n.toString(16).padStart(2, '0');
    for (const r of steps) for (const g of steps) for (const b of steps) ins.push('#' + h2(r) + h2(g) + h2(b));
    for (const i of ins) {
        const c = halo.choose(i);
        out.push(c ? `choose\t${i}\t${c.id}\t${c.name}\t${c.dark.accent},${c.dark.accent2},${c.dark.on}\t${c.light.accent},${c.light.accent2},${c.light.on}` : `choose\t${i}\tnone`);
        out.push(`near\t${i}\t${halo.nearestAccent(i).id}`);
    }
    const accs = halo.ACCENTS.map(a => halo.choose(a.id));
    for (const i of ['#ff8800', '#123', '#0000ff', '#808080', '#12a594']) accs.push(halo.choose(i));
    for (const mode of ['dark', 'light']) for (const a of accs) for (const glow of ['off', 'subtle', 'full']) for (const t of halo.TINTS)
        out.push(`css\t${mode}\t${a.id}\t${glow}\t${t.id}\t${halo.css(mode, a, glow, t)}`);
    const customs = [
        { id: 'custom:a', seed: { mode: 'light', base: '#eeeeee', accent: '#12a594' } },
        { id: 'custom:b', seed: { mode: 'dark', colors: ['#202020', '#f2cd37'] } },
        { id: 'custom:c', seed: { colors: ['#3a6ea5', '#3a6ea5'] } },
        { id: 'custom:d', seed: { mode: 'light', colors: [] } },
        { id: 'custom:e', seed: { mode: 'light', accent: 5, colors: ['#8e4ec6', 3, '#777777'] } },
        { id: 'custom:f' }];
    for (const id of ['', 'default', 'halo', 'halo-light', 'fog', 'clay', 'harbour', 'dusk', 'blocks', 'aurora', 'sunset', 'ember', 'meadow', 'orchid', 'bare', 'gauge', 'bare-paper', 'gauge-light', 'custom:a', 'custom:b', 'custom:c', 'custom:d', 'custom:e', 'custom:f', 'custom:gone', 'nonsense']) {
        const m = halo.migrate(id, customs);
        out.push(`migrate\t${id}\t${m ? m.join(',') : 'none'}`);
    }
    // serde_json's Display: compact, keys sorted.
    const json = o => (o && typeof o === 'object' && !Array.isArray(o)
        ? '{' + Object.keys(o).sort().map(k => JSON.stringify(k) + ':' + json(o[k])).join(',') + '}' : JSON.stringify(o));
    for (const v of [{}, null, { mode: 'purple', accent: 4, glow: null }, { mode: 'system', accent: 'teal', glow: 'full', tint: 'warm' }, { mode: 'light', accent: '#FF8800', glow: 'off', tint: 'cool' }, { accent: ' blue ', tint: 'Warm' }])
        out.push(`appearance\t${json(v)}\t${json(halo.appearanceToJson(halo.appearanceFromJson(v)))}`);
    return out.join('\n') + '\n';
}

test('Halo tokens match their pinned snapshot', () => {
    const sha = require('crypto').createHash('sha256').update(haloDump()).digest('hex');
    assert.strictEqual(sha, HALO_SHA256, 'theme-derive.js output changed');
});

test('a switched-on toggle\'s knob stands out on every accent', () => {
    for (const a of [...halo.ACCENTS.map(x => halo.choose(x.id)), halo.choose('#ffffff'), halo.choose('#ffff00')]) {
        for (const mode of ['dark', 'light']) {
            const t = Object.fromEntries(halo.tokens(mode, a, 'off', halo.TINTS[0]));
            const r = contrast(t['--accent-knob'], t['--accent']);
            assert.ok(r >= 1.6, `${a.id} ${mode}: the knob is ${r.toFixed(2)}:1 on its track`);
        }
    }
});

test('the default look is exactly the stylesheet\'s own Halo', () => {
    const a = halo.defaultAppearance();
    // Blue, and nothing glows unless asked to.
    assert.deepStrictEqual(halo.appearanceToJson(a), { mode: 'dark', accent: 'blue', glow: 'off', tint: 'neutral' });
    const s = halo.css('dark', a.accent, a.glow, a.tint);
    assert.ok(s.startsWith(halo.SELECTOR + '{'));
    assert.ok(s.includes('--accent:#4c8df6;'));
    assert.ok(s.includes('--glow:rgba(76,141,246,0);'));
    assert.ok(s.includes('--glow-wash:rgba(76,141,246,0);'));
    assert.ok(s.includes('--shell:#0e0e10;'));
    assert.ok(halo.css('dark', a.accent, 'subtle', a.tint).includes('--glow:rgba(76,141,246,0.6);'));
    assert.ok(halo.css('light', a.accent, 'off', a.tint).includes('--glow:rgba(31,104,224,0);'));
    // The stylesheet blocks carry the same defaults the rule writes over them.
    for (const f of ['renderer/styles/themes.css', 'renderer/styles/ui.css']) {
        const css = fs.readFileSync(path.join(root, f), 'utf8');
        for (const [mode, sel] of [['dark', 'html[data-theme="halo"]:not('], ['light', 'html[data-theme="halo-light"]:not(']]) {
            const at = css.indexOf(sel);
            assert.ok(at >= 0, `${f} has the ${mode} Halo block`);
            const block = css.slice(at, css.indexOf('\n}', at));
            const want = Object.fromEntries(halo.tokens(mode, a.accent, a.glow, a.tint));
            assert.ok(block.includes(`color-scheme: ${mode}`), `${f} ${mode} block sets color-scheme`);
            for (const k of ['--shell', '--page', '--accent'])
                assert.ok(block.includes(`${k}: ${want[k]};`), `${f} ${mode} ${k} is ${want[k]}`);
        }
    }
});

test('a wheel colour becomes an accent both modes can wear', () => {
    const c = halo.choose('#FF8800');
    assert.strictEqual(c.id, '#ff8800');
    assert.ok(halo.isCustomChoice(c));
    assert.deepStrictEqual(halo.tones(c), { id: '#ff8800', name: 'Custom', dark: '#fd8700', light: '#a25400', custom: true });
    // Light mode's accent holds white text; dark mode's glows.
    assert.ok(contrast(c.light.accent, '#ffffff') >= 4, c.light.accent);
    assert.ok(luminance(c.dark.accent) > 0.3, c.dark.accent);
    assert.strictEqual(halo.choose('#zz0000'), null);
    assert.strictEqual(halo.choose('blue').id, 'blue');
});

test('old themes move to the nearest Halo look', () => {
    assert.strictEqual(halo.nearestAccent('#1a62d6').id, 'blue');
    assert.strictEqual(halo.nearestAccent('#e5484d').id, 'coral');
    assert.strictEqual(halo.nearestAccent('#777777').id, 'graphite');
    const customs = [{ id: 'custom:a', seed: { mode: 'light', accent: '#12a594' } }];
    assert.strictEqual(halo.migrate('default', customs), null);
    assert.deepStrictEqual(halo.migrate('fog', customs), ['light', 'blue']);
    assert.deepStrictEqual(halo.migrate('custom:a', customs), ['light', 'teal']);
    assert.strictEqual(halo.migrate('custom:gone', customs), null);
});

{
    const themeRuntime = require(path.join(root, 'features/theme-runtime'));
    const fakeStore = (init) => {
        const s = { ...init };
        return { _loadFailed: false, get: k => (k in s ? s[k] : { theme: 'default', appearance: null, customThemes: [] }[k]), set: (k, v) => { s[k] = v; }, s };
    };
    const fakeSpaces = (list) => ({
        list: () => list.map(p => ({ ...p })),
        meta: id => list.find(p => p.id === String(id)) || null,
        update: (id, patch) => { const p = list.find(x => x.id === String(id)); if (!p) return null; Object.assign(p, patch); return p; },
    });

    test('first run with Halo migrates the old theme, globally and per space', () => {
        const store = fakeStore({
            theme: 'custom:x',
            customThemes: [{ id: 'custom:x', seed: { mode: 'light', colors: ['#202020', '#1a62d6'] } }],
        });
        const spaces = [{ id: '1', theme: null }, { id: '2', theme: 'ember' }, { id: '3', theme: 'custom:x' }, { id: '4', theme: 'teal' }];
        const wm = { persistence: store, getAllWindows: () => [], getWindowByWebContents: () => null };
        themeRuntime.bind({ wm, profiles: fakeSpaces(spaces) });
        assert.deepStrictEqual(store.s.appearance, { mode: 'light', accent: 'blue', glow: 'off', tint: 'neutral' });
        assert.strictEqual(store.s.theme, 'halo-light');
        assert.deepStrictEqual(store.s.customThemes, []);
        assert.strictEqual(spaces[1].theme, 'coral', 'ember keeps its own accent');
        assert.strictEqual(spaces[2].theme, null, 'the same accent as the global one is not pinned');
        assert.strictEqual(spaces[3].theme, 'teal', 'a Halo accent is left alone');
        // …and it runs once.
        store.s.theme = 'fog';
        themeRuntime.migrate();
        assert.strictEqual(store.s.appearance.accent, 'blue');
    });

    test('a window wears Settings\' look with its space\'s own laid over it', () => {
        const store = fakeStore({ appearance: { mode: 'dark', accent: 'green', glow: 'off', tint: 'warm' } });
        const spaces = [{ id: '1', theme: null }, { id: '2', theme: '#ff8800', look: { mode: 'light', glow: 'full' } }];
        const wm = { persistence: store, getAllWindows: () => [], getWindowByWebContents: () => null };
        themeRuntime.bind({ wm, profiles: fakeSpaces(spaces) });
        const g = themeRuntime.lookFor({ profileId: '1' });
        assert.strictEqual(g.id, 'halo');
        assert.strictEqual(g.css, halo.css('dark', halo.choose('green'), 'off', halo.tintById('warm')));
        assert.strictEqual(g.shell, '#100f0d');
        const s = themeRuntime.lookFor({ profileId: '2' });
        assert.strictEqual(s.id, 'halo-light');
        assert.strictEqual(s.page, '#fffdf9');
        assert.strictEqual(s.css, halo.css('light', halo.choose('#ff8800'), 'full', halo.tintById('warm')));
        const o = themeRuntime.options();
        assert.deepStrictEqual(o.appearance, { mode: 'dark', accent: 'green', glow: 'off', tint: 'warm' });
        assert.deepStrictEqual(o.current, { id: 'green', name: 'Green', dark: '#4cc493', light: '#11865a', custom: false });
        assert.strictEqual(o.mode, 'dark');
        assert.strictEqual(o.accents.length, 8);
        assert.deepStrictEqual(o.tints[1], { id: 'warm', name: 'Warm', dark: '#100f0d', light: '#eeebe6', darkPage: '#171513', lightPage: '#fffdf9' });
        assert.deepStrictEqual(themeRuntime.accentTones('#FF8800'), { id: '#ff8800', name: 'Custom', dark: '#fd8700', light: '#a25400', custom: true });
        assert.strictEqual(themeRuntime.accentTones('#zz'), null);
    });

    test('a space\'s own look keeps only what it knows', () => {
        assert.strictEqual(themeRuntime.lookPatch({}), undefined);
        assert.strictEqual(themeRuntime.lookPatch({ look: null }), null);
        assert.strictEqual(themeRuntime.lookPatch({ look: { mode: 'purple', x: 'y' } }), null);
        assert.deepStrictEqual(themeRuntime.lookPatch({ look: { mode: 'light', glow: 'full', tint: 'neutral', mood: 'sad' } }),
            { mode: 'light', glow: 'full', tint: 'neutral' });
    });

    test('the system mode is read from the registry value', () => {
        assert.strictEqual(themeRuntime._parseRegLight('    AppsUseLightTheme    REG_DWORD    0x1\r\n'), true);
        assert.strictEqual(themeRuntime._parseRegLight('    AppsUseLightTheme    REG_DWORD    0x0\r\n'), false);
        assert.strictEqual(themeRuntime._parseRegLight(''), false);
    });
}

test('every theme defines the whole palette', () => {
    const base = Object.keys(paletteOf(':root')).filter(k => !['radius', 'radius-lg', 'radius-pill'].includes(k));
    for (const [name, selector] of Object.entries(THEMES)) {
        if (selector === ':root') continue;
        const p = paletteOf(selector);
        const missing = base.filter(k => !(k in p) && !k.startsWith('shadow') && !k.startsWith('ring'));
        assert.deepStrictEqual(missing, [], `${name} is missing: ${missing.join(', ')}`);
    }
});

// ── Essentials ───────────────────────────────────────────────────────────────
// An Essential IS a tab: the tile is the tab's only representation, so every
// one of these is a way the tile and the tab can come apart. The methods take
// no Electron (they are a mixin over the Tabs instance), so a hand-made `this`
// is enough to pin what clicking a tile does.
const essentialRules = require(path.join(root, 'features/tabs/essential-rules'));
const essentialsMixin = require(path.join(root, 'features/tabs/essentials'));
// The stored Essentials are read lazily through features/profiles; stub it so
// these never touch (or invent) a profiles.json on disk.
let STORED_ESSENTIALS = [];
{
    const id = require.resolve(path.join(root, 'features/profiles'));
    require.cache[id] = {
        id, filename: id, loaded: true,
        exports: { essentials: () => STORED_ESSENTIALS.map(e => ({ ...e, home: e.home || e.url })) },
    };
}
function fakeTabs(profileId = '1') {
    const t = tabsWith({}, {
        profileId,
        activeTabIndex: -1,
        _next: 1,
        tabOrder: [],
        loads: [],
        shown: [],
        sent: [],
        mainWindow: { webContents: { send: (ch, payload) => t.sent.push({ ch, payload }) } },
        createTab() {
            const i = t._next++;
            addTab(t, i, {}, { workspace: t.profileId });   // createTab opens a BLANK tab
            t.tabOrder.push(i);
            t.activeTabIndex = i;
            return i;
        },
        openInContainer(url, container) {
            const i = t.createTab();
            t.container = container;
            t.loadUrl(i, url);
            return i;
        },
        loadUrl(i, url) { t.loads.push([i, url]); t.updateTab(i, { url }); },
        showTab(i) { t.shown.push(i); t.activeTabIndex = i; },
        // A tab that already exists — a restored one, or one the user opened.
        seed(url, space = profileId) {
            const i = t.createTab();
            t.updateTab(i, { workspace: space, url });
            t.loads.length = 0;
            return i;
        },
    });
    return Object.assign(t, essentialsMixin);
}
const KEY = 'https://mail.example.com/inbox|';
const HOME = 'https://mail.example.com/inbox';

test('clicking an Essential with no tab opens its page, not a blank tab', () => {
    const t = fakeTabs();
    const idx = t.openEssential(KEY, HOME);
    assert.strictEqual(typeof idx, 'number', 'it lands in a tab');
    assert.deepStrictEqual(t.loads, [[idx, HOME]], 'the new tab is taken to the Essential\'s page');
    assert.strictEqual(t.essentialTabIndex(KEY), idx, 'the tile owns it');
});

test('clicking the Essential you are already in takes it back to its page', () => {
    const t = fakeTabs();
    const idx = t.openEssential(KEY, HOME);
    t.updateTab(idx, { url: 'https://mail.example.com/message/9' });
    t.loads.length = 0;
    t.openEssential(KEY, HOME);
    assert.deepStrictEqual(t.loads, [[idx, HOME]], 'the second click is "take me back"');
});

test('clicking an Essential you are not in lands you in it, wherever it got to', () => {
    const t = fakeTabs();
    const idx = t.openEssential(KEY, HOME);
    t.updateTab(idx, { url: 'https://mail.example.com/message/9' });
    const other = t.createTab();
    t.loads.length = 0;
    assert.strictEqual(t.openEssential(KEY, HOME), idx);
    assert.deepStrictEqual(t.loads, [], 'it keeps the page you had browsed to');
    assert.strictEqual(t.activeTabIndex, idx);
    assert.notStrictEqual(other, idx);
});

test('an Essential adopts the tab already on its page instead of opening a second copy', () => {
    const t = fakeTabs();
    const open = t.seed(HOME);
    assert.strictEqual(t.openEssential(KEY, HOME), open);
    assert.strictEqual(t.records.size, 1, 'no second copy of a page that was already there');
});

test('an Essential bound to a container opens ITS page in THAT container', () => {
    const t = fakeTabs();
    const idx = t.openEssential(`${HOME}|work`, HOME, 'work');
    assert.deepStrictEqual(t.loads, [[idx, HOME]], 'the url is the url, not the container id');
    assert.strictEqual(t.container, 'work');
});

test('an Essential owns one tab PER SPACE — the tile is global, its tab is not', () => {
    const t = fakeTabs('1');
    const first = t.openEssential(KEY, HOME);
    t.profileId = '2';
    const second = t.openEssential(KEY, HOME);
    assert.notStrictEqual(second, first, 'space 2 gets its own tab');
    t.profileId = '1';
    assert.strictEqual(t.essentialTabIndex(KEY), first, 'and space 1 still has its own');
});

test('an Essential never adopts a tab from another space, or a private one', () => {
    const t = fakeTabs('1');
    t.seed(HOME, '2');
    const priv = t.seed(HOME, '1');
    t.updateTab(priv, { private: true });
    const idx = t.openEssential(KEY, HOME);
    assert.strictEqual(t.loads.length, 1, 'it opened its own tab');
    assert.strictEqual(idx, t.essentialTabIndex(KEY));
});

test('closing an Essential\'s tab hands the tile back its "no tab" state', () => {
    const t = fakeTabs();
    const idx = t.openEssential(KEY, HOME);
    t.records.delete(idx);
    t._forgetEssentialTab(idx);
    assert.strictEqual(t.essentialTabIndex(KEY), null);
});

test('removing an Essential gives its tab back to the strip', () => {
    const t = fakeTabs();
    const idx = t.openEssential(KEY, HOME);
    assert.strictEqual(t.unbindEssential(KEY), true);
    assert.strictEqual(t.essentialTabIndex(KEY), null, 'nothing claims the tab');
    assert.ok(t.records.has(idx), 'and the tab itself is left open');
});

test('a restored tab finds its tile again rather than being left orphaned', () => {
    STORED_ESSENTIALS = [{ url: HOME, title: 'Mail', profile: null }];
    try {
        const t = fakeTabs();
        const restored = t.seed(HOME);
        t._rebindRestoredEssentials();
        assert.strictEqual(t.essentialTabIndex(KEY), restored);
        const live = t.sent.filter(m => m.ch === 'essential-tabs').pop();
        assert.deepStrictEqual(live.payload, [{ key: KEY, index: restored, active: true }]);
    }
    finally { STORED_ESSENTIALS = []; }
});

test('an Essential\'s tab is written to the session at its own page', () => {
    STORED_ESSENTIALS = [{ url: HOME, title: 'Mail', profile: null, home: 'https://mail.example.com/' }];
    try {
        const t = fakeTabs();
        const idx = t.openEssential(KEY, 'https://mail.example.com/');
        t.updateTab(idx, { url: 'https://mail.example.com/message/9' });
        // What buildSerializableState() writes instead of the live url.
        assert.strictEqual(t._essentialHomeOfTab(idx), 'https://mail.example.com/');
    }
    finally { STORED_ESSENTIALS = []; }
});

test('an Essential stays on its site: off-site links peek, its own do not', () => {
    const R = essentialRules;
    assert.strictEqual(R.shouldPeek(HOME, HOME, 'https://mail.example.com/message/9'), false);
    assert.strictEqual(R.shouldPeek(HOME, HOME, 'https://m.example.com/x'), false, 'subdomains are the same place');
    assert.strictEqual(R.shouldPeek(HOME, HOME, 'https://news.example.org/story'), true);
    assert.strictEqual(R.shouldPeek(HOME, HOME, 'mailto:someone@example.org'), false, 'only http(s) is peekable');
    assert.strictEqual(R.shouldPeek(HOME, 'https://news.example.org/story', 'https://other.example.net/'),
        false, 'a tab sent elsewhere deliberately is left alone');
    assert.strictEqual(R.shouldPeek(HOME, HOME, 'https://accounts.google.com/o/oauth2/auth?client_id=1'),
        false, 'a sign-in hand-off has to be allowed to leave and come back');
});

test('an Essential\'s binding key survives a url with a pipe in it', () => {
    const R = essentialRules;
    const key = R.identity('https://e.example/a|b', null);
    assert.strictEqual(R.urlOfIdentity(key), 'https://e.example/a|b');
    assert.strictEqual(R.keyOfBinding(R.bindingKey('3', key)), key);
});

// ── Captive portal ───────────────────────────────────────────────────────────
// The branches that matter are the ones you cannot reproduce at a desk: a
// portal that redirects, and a portal that answers 200 with its own page.
const captive = require('../features/captive-portal');

test('a redirect means a portal, and its target is the sign-in page', () => {
    const r = captive.classify(302, '', 'http://wifi.hotel.example/login');
    assert.strictEqual(r.portal, true);
    assert.strictEqual(r.online, false);
    assert.strictEqual(r.portalUrl, 'http://wifi.hotel.example/login');
});

test('a redirect with a duplicated Location header takes the first', () => {
    const r = captive.classify(307, '', ['http://a.example/login', 'http://b.example/login']);
    assert.strictEqual(r.portalUrl, 'http://a.example/login');
});

test('the expected body means genuinely online', () => {
    const r = captive.classify(200, 'success', undefined);
    assert.deepStrictEqual(r, { online: true, portal: false, portalUrl: null });
});

test('trailing whitespace in the probe body is still online', () => {
    // Some middleboxes append a newline; that is not a portal.
    assert.strictEqual(captive.classify(200, 'success\n').online, true);
});

test('200 with someone else\'s page is a portal serving its own login', () => {
    const r = captive.classify(200, '<html>Sign in to WiFi</html>', undefined);
    assert.strictEqual(r.portal, true);
    assert.strictEqual(r.portalUrl, null, 'no Location header — the caller falls back');
});

test('a server error is a portal too, not silently online', () => {
    assert.strictEqual(captive.classify(503, '').online, false);
});

// ── Tab sleeping (the collaborator, in isolation) ────────────────────────────
// The point of making TabSleeper a collaborator rather than a mixin: it can be
// exercised against a stub Tabs, with no Electron and no real window. These pin
// the scan's "never sleep" rules.
const { TabSleeper } = require('../features/tabs/sleep');

function stubTabs(overrides = {}) {
    const now = Date.now();
    const tab = (props) => ({
        slept: false, lazyLoaded: true, hasPlayingMedia: false,
        webContents: {
            isDestroyed: () => false, isCrashed: () => false,
            isCurrentlyAudible: () => false, isDevToolsOpened: () => false,
            forcefullyCrashRenderer() { this._crashed = true; },
        },
        ...props,
    });
    const tabs = tabsWith({}, {
        mainWindow: { isDestroyed: () => false },
        persistence: { get: (k) => (k === 'tabSleepMinutes' ? 30 : undefined) },
        activeTabIndex: 0,
        ...overrides,
    });
    tabs._mk = tab;
    return tabs;
}

test('the sleeper discards an idle background web tab', () => {
    const t = stubTabs();
    const tab = t._mk({});
    addTab(t, 1, tab, { url: 'https://example.com', lastActive: Date.now() - 60 * 60_000 }); // an hour ago
    new TabSleeper(t).scan();
    assert.strictEqual(tab.slept, true, 'a stale background tab is slept');
});

test('the sleeper never sleeps the active tab', () => {
    const t = stubTabs({ activeTabIndex: 1 });
    const tab = t._mk({});
    addTab(t, 1, tab, { url: 'https://example.com', lastActive: Date.now() - 60 * 60_000 });
    new TabSleeper(t).scan();
    assert.strictEqual(tab.slept, false);
});

test('the sleeper never sleeps a pinned, audible, or recently-active tab', () => {
    for (const setup of [
        (t, tab) => t.updateTab(1, { pinned: true }),
        (t, tab) => { tab.webContents.isCurrentlyAudible = () => true; },
        (t, tab) => t.updateTab(1, { lastActive: Date.now() }), // just now
        (t, tab) => t.updateTab(1, { url: 'northstar://settings' }), // not a web page
    ]) {
        const t = stubTabs();
        const tab = t._mk({});
        addTab(t, 1, tab, { url: 'https://example.com', lastActive: Date.now() - 60 * 60_000 });
        setup(t, tab);
        new TabSleeper(t).scan();
        assert.strictEqual(tab.slept, false, 'protected tab was slept anyway');
    }
});

test('sleeping is skippable by setting, and stops when the window is gone', () => {
    const off = stubTabs({ persistence: { get: (k) => (k === 'tabSleepEnabled' ? false : 30) } });
    const tab = off._mk({});
    addTab(off, 1, tab, { url: 'https://e.example', lastActive: 0 });
    new TabSleeper(off).scan();
    assert.strictEqual(tab.slept, false, 'the setting turns sleeping off');

    const gone = stubTabs({ mainWindow: { isDestroyed: () => true } });
    const s = new TabSleeper(gone); s.start();
    s.scan();
    assert.strictEqual(s.timer, null, 'a destroyed window stops the scan');
});

// The Chrome-parity protections (P0-5): each is a flag or a synchronous lookup,
// and each must fail SAFE (keep the tab awake). One idle background web tab,
// stale for an hour, that would otherwise be slept — made ineligible one reason
// at a time.
function staleTab(overrides = {}) {
    const t = stubTabs(overrides);
    const tab = t._mk(overrides.tabProps || {});
    addTab(t, 1, tab, { url: overrides.url || 'https://example.com', lastActive: Date.now() - 60 * 60_000 });
    return { t, tab };
}

test('a tab with half-typed form text is never slept', () => {
    const { t, tab } = staleTab({ tabProps: { dirty: true } });
    new TabSleeper(t).scan();
    assert.strictEqual(tab.slept, false, 'kUserEdits: a dirty page keeps its process');
});

test('a tab capturing camera/mic/screen is never slept', () => {
    const { t, tab } = staleTab({ tabProps: { capturing: new Set(['video']) } });
    new TabSleeper(t).scan();
    assert.strictEqual(tab.slept, false, 'kCapturing*: a live capture keeps the tab awake');
});

test('a tab in Picture-in-Picture is never slept', () => {
    const { t, tab } = staleTab({ tabProps: { inPiP: true } });
    new TabSleeper(t).scan();
    assert.strictEqual(tab.slept, false, 'kPictureInPicture');
});

test('recently-audible is a 60 s window, not forever', () => {
    const recent = staleTab({ tabProps: { lastAudibleAt: Date.now() - 30_000 } });
    new TabSleeper(recent.t).scan();
    assert.strictEqual(recent.tab.slept, false, 'stopped 30 s ago → still protected');

    const old = staleTab({ tabProps: { lastAudibleAt: Date.now() - 90_000 } });
    new TabSleeper(old.t).scan();
    assert.strictEqual(old.tab.slept, true, 'stopped 90 s ago → eligible again');
});

test('a tab whose origin may show notifications is never slept', () => {
    const { t, tab } = staleTab({
        url: 'https://chat.example.com/room',
        sitePermissions: {
            originOf: (u) => { try { return new URL(u).origin; } catch { return null; } },
            state: (origin, name) => (name === 'notifications' && origin === 'https://chat.example.com' ? 'allow' : 'ask'),
        },
    });
    new TabSleeper(t).scan();
    assert.strictEqual(tab.slept, false, 'kNotificationsEnabled: a granted origin keeps running');
});

// ── New-tab page routing (P2 pivot) ──────────────────────────────────────────
// northstar://home must resolve to the NewTab page, and the 'home' token must
// round-trip — without disturbing the 'newtab' blank-tab sentinel.
const internalPage = require('../features/tabs/internal-page');
test('northstar://home routes to the new-tab page; the newtab sentinel is untouched', () => {
    assert.deepStrictEqual(internalPage.parseNorthstarUrl('northstar://home'), { type: 'home', section: null });
    assert.deepStrictEqual(internalPage.parseInternalToken('home'), { type: 'home', section: null });
    assert.ok(internalPage.INTERNAL_PAGES.home.file.includes('NewTab'), 'home maps to renderer/NewTab');
    assert.strictEqual(internalPage.parseInternalToken('newtab'), null, 'the blank-tab sentinel is not a page');
    assert.strictEqual(internalPage.internalTokenFor('file:///x/renderer/NewTab/index.html'), 'home');
});

// Back/forward onto an internal page: the history tree stores the bare token
// ('home'), and handing that to loadURL gave ERR_INVALID_URL — Back from a
// site you typed on the new-tab page landed on an error page. Pages on the
// general preload load in place; Settings (privileged preload) can't.
test('history entries that are internal pages resolve to their file', () => {
    const h = internalPage.internalHistoryEntry('home');
    assert.strictEqual(h.type, 'home');
    assert.ok(h.file.includes('NewTab/index.html'));
    assert.strictEqual(h.inPlace, true);
    assert.strictEqual(internalPage.internalHistoryEntry('history').inPlace, true);
    const s = internalPage.internalHistoryEntry('settings/privacy');
    assert.strictEqual(s.inPlace, false);
    assert.strictEqual(s.section, 'privacy');
    assert.strictEqual(internalPage.internalHistoryEntry('northstar://home').type, 'home');
    assert.strictEqual(internalPage.internalHistoryEntry('https://example.com'), null);
    assert.strictEqual(internalPage.internalHistoryEntry('newtab'), null);
});

// ── Overlay enter/exit motion (P1-6) ─────────────────────────────────────────
// The class-sequencing is pure; the fade itself is CSS. Pin that a card reaches
// the shown state, and that exit always calls back (so a panel never hangs).
const surfaceAnim = require('../renderer/lib/surface-anim');
function fakeCard() {
    const set = new Set();
    return {
        classList: {
            add: (...c) => c.forEach(x => set.add(x)),
            remove: (...c) => c.forEach(x => set.delete(x)),
            contains: (c) => set.has(c),
        },
        addEventListener() { }, removeEventListener() { },
        _has: (c) => set.has(c),
    };
}
test('enterCard brings a card to its shown state', () => {
    const el = fakeCard();
    surfaceAnim.enterCard(el); // no requestAnimationFrame in node → runs synchronously
    assert.ok(el._has('surface-in'), 'transitions toward resting');
    assert.ok(!el._has('surface-enter'), 'start state is cleared');
});
test('exitCard calls back immediately under reduced motion', () => {
    const saved = global.matchMedia;
    global.matchMedia = () => ({ matches: true });
    try {
        let called = false;
        surfaceAnim.exitCard(fakeCard(), () => { called = true; });
        assert.ok(called, 'reduced motion → hide now, no waiting on a transition');
    }
    finally { if (saved) global.matchMedia = saved; else delete global.matchMedia; }
});
test('exitCard hides at once, as the native build (no close fade)', () => {
    const el = fakeCard();
    el.classList.add('surface-in');
    let n = 0;
    surfaceAnim.exitCard(el, () => { n++; });
    assert.strictEqual(n, 1, 'calls back right away');
    assert.ok(!el._has('surface-out') && !el._has('surface-in'), 'no fade classes left');
});

// ── Shortcut rebinds (P1-7) ──────────────────────────────────────────────────
// Compact moves off Ctrl+Shift+C (Chrome's inspect-element) to Ctrl+\. The
// produced-character matcher keys off input.key, so pin the new combo and that
// the old one no longer fires it.
test('compact mode binds to Ctrl+\\, not Ctrl+Shift+C', () => {
    const Shortcuts = require(path.join(root, 'features/shortcuts'));
    const match = (input, accel) => Shortcuts.prototype.matchesAccelerator.call({}, input, accel);
    const base = { meta: false, control: true, shift: false, alt: false };
    assert.ok(match({ ...base, key: '\\' }, 'CmdOrCtrl+\\'), 'Ctrl+\\ triggers compact');
    assert.ok(!match({ ...base, shift: true, key: 'C' }, 'CmdOrCtrl+\\'), 'Ctrl+Shift+C no longer does');
    assert.ok(!match({ ...base, key: '\\' }, 'CmdOrCtrl+Shift+C'), 'the old binding is gone');
});

// ── Downloads: dangerous-file confirm (P1-5) ─────────────────────────────────
// shell.openPath must never run for an executable/script unless the user has
// explicitly confirmed a second time.
const downloadManager = require('../features/download-manager');

test('the dangerous-file list catches executables and scripts, spares documents', () => {
    for (const n of ['setup.exe', 'a.msi', 'x.bat', 'y.cmd', 'z.com', 's.ps1', 'p.scr',
                     'v.vbs', 'app.js', 'tool.jar', 'disk.dmg', 'pkg.pkg', 'run.sh',
                     'Foo.AppImage', 'lib.deb', 'pkg.rpm'])
        assert.ok(downloadManager.isDangerousFile(n), `${n} should be flagged dangerous`);
    for (const n of ['report.pdf', 'photo.png', 'notes.txt', 'sheet.xlsx', 'archive.zip', 'song.mp3'])
        assert.ok(!downloadManager.isDangerousFile(n), `${n} should be safe`);
    assert.ok(downloadManager.isDangerousFile('SETUP.EXE'), 'extension match is case-insensitive');
    assert.ok(!downloadManager.isDangerousFile(''), 'no name → not dangerous');
});

test('openFile refuses a dangerous file until it is confirmed', () => {
    const dm = downloadManager;
    const opened = [];
    electronStub.shell.openPath = (p) => { opened.push(p); return Promise.resolve(''); };
    dm.items.set(901, { id: 901, state: 'completed', savePath: 'C:/dl/evil.exe', filename: 'evil.exe', dangerous: true });
    dm.openFile(901);        // no confirm → refused
    assert.deepStrictEqual(opened, [], 'shell.openPath is never reached for a dangerous file');
    dm.openFile(901, true);  // confirmed → opens
    assert.deepStrictEqual(opened, ['C:/dl/evil.exe'], 'a confirmed dangerous file opens');
    dm.items.set(902, { id: 902, state: 'completed', savePath: 'C:/dl/report.pdf', filename: 'report.pdf', dangerous: false });
    dm.openFile(902);        // safe → opens on the first call
    assert.deepStrictEqual(opened, ['C:/dl/evil.exe', 'C:/dl/report.pdf'], 'a safe file needs no confirm');
    dm.items.delete(901); dm.items.delete(902);
});

// Private means silent (chrome-ux rule 8): a private download is listed only in
// a window that has something private, and is forgotten once nothing private
// is left open.
test('private downloads stay out of normal windows and are forgotten', () => {
    const dm = downloadManager;
    dm.items.set(911, { id: 911, state: 'completed', filename: 'a.pdf', startTime: 2, private: false });
    dm.items.set(912, { id: 912, state: 'completed', filename: 'secret.pdf', startTime: 3, private: true });
    assert.deepStrictEqual(dm.getAll().map(r => r.id).filter(i => i > 900), [911], 'a normal window does not list private downloads');
    assert.deepStrictEqual(dm.getAll({ includePrivate: true }).map(r => r.id).filter(i => i > 900), [912, 911]);
    dm.forgetPrivate();
    assert.ok(!dm.items.has(912), 'forgotten once nothing private is open');
    assert.ok(dm.items.has(911), 'normal downloads stay');
    dm.items.delete(911);
});

// ── Tab cycling stays within the active space ────────────────────────────────
// The window keeps every space's tabs alive in one set of records; cycling (Ctrl+Tab,
// Ctrl+1–9) must never walk into another space's tabs — doing so switched the
// whole window's context to a space you were not in.
test('tab cycling never leaves the current space', () => {
    const Shortcuts = require(path.join(root, 'features/shortcuts'));
    // A fake tab manager with two spaces sharing one window, exposing the SAME
    // surface both the correct (tabsInWorkspace) and the old buggy
    // (tabOrder only) code read — so a regression to the unscoped filter fails
    // this test rather than passing silently.
    const shown = [];
    const tm = tabsWith({ 0: { workspace: '1' }, 1: { workspace: '1' }, 2: { workspace: '2' }, 3: { workspace: '2' } }, {
        profileId: '1',
        activeTabIndex: 0,
        tabOrder: [0, 1, 2, 3],
        tabsInWorkspace(id) {
            const key = String(id);
            return this.tabOrder.filter(i => this.tab(i)?.workspace === key);
        },
        showTab(i) { shown.push(i); this.activeTabIndex = i; },
    });
    const sut = Object.create(Shortcuts.prototype);
    sut.tabManager = tm;

    assert.deepStrictEqual(sut._orderedTabIndexes(), [0, 1], 'only space 1 tabs cycle');

    sut.switchToNextTab();                       // 0 -> 1
    assert.strictEqual(tm.activeTabIndex, 1);
    sut.switchToNextTab();                        // 1 -> wraps to 0, NOT into space 2
    assert.strictEqual(tm.activeTabIndex, 0);
    sut.switchToPreviousTab();                    // 0 -> wraps to 1
    assert.strictEqual(tm.activeTabIndex, 1);

    sut.switchToTabByNumber(3);                   // space 1 has 2 tabs → no-op
    assert.ok(!shown.includes(2) && !shown.includes(3), 'never activates another space’s tab');
});

// ── Ctrl+1–9 / Ctrl+Tab follow the order the sidebar DRAWS ──────────────────
// Pinned tabs and folders are drawn first, which main's tabOrder doesn't know.
// The renderer reports its drawn order (tabs.visualOrder); cycling must follow
// it, still scoped to the space, with any unreported tab falling in after.
test('tab shortcuts follow the drawn (visual) order', () => {
    const Shortcuts = require(path.join(root, 'features/shortcuts'));
    const shown = [];
    const tm = tabsWith({ 0: { workspace: '1' }, 1: { workspace: '1' }, 2: { workspace: '1' }, 3: { workspace: '2' }, 4: { workspace: '1' } }, {
        profileId: '1',
        activeTabIndex: 0,
        tabOrder: [0, 1, 2, 3, 4],
        visualOrder: [2, 3, 1, 0, 99],   // 3 is another space's, 99 is gone, 4 unreported
        tabsInWorkspace(id) {
            const key = String(id);
            return this.tabOrder.filter(i => this.tab(i)?.workspace === key);
        },
        showTab(i) { shown.push(i); this.activeTabIndex = i; },
    });
    const sut = Object.create(Shortcuts.prototype);
    sut.tabManager = tm;
    assert.deepStrictEqual(sut._orderedTabIndexes(), [2, 1, 0, 4]);
    sut.switchToTabByNumber(1);
    assert.strictEqual(tm.activeTabIndex, 2, 'Ctrl+1 is the top drawn tab');
    sut.switchToNextTab();
    assert.strictEqual(tm.activeTabIndex, 1, 'Ctrl+Tab walks down the drawn list');
});

// ── Extension permissions: the APIs we add are gated on the manifest ─────────
const extPerms = require(path.join(root, 'features/ext-permissions'));

test('manifestHasPermission reads required permissions only', () => {
    const m = { permissions: ['history', 'storage'], optional_permissions: ['bookmarks'] };
    assert.strictEqual(extPerms.manifestHasPermission(m, 'history'), true);
    assert.strictEqual(extPerms.manifestHasPermission(m, 'bookmarks'), false, 'optional is not granted');
    assert.strictEqual(extPerms.manifestHasPermission(m, 'proxy'), false);
    assert.strictEqual(extPerms.manifestHasPermission(null, 'history'), false);
    assert.strictEqual(extPerms.manifestHasPermission({ permissions: 'history' }, 'history'), false, 'malformed list');
});

test('declarativeNetRequestWithHostAccess implies plain DNR, not feedback', () => {
    const m = { permissions: ['declarativeNetRequestWithHostAccess'] };
    assert.strictEqual(extPerms.manifestHasPermission(m, 'declarativeNetRequest'), true);
    assert.strictEqual(extPerms.manifestHasPermission(m, 'declarativeNetRequestFeedback'), false);
});

test('hasPermission / requirePermission check the caller\'s loaded manifest', () => {
    const theme = 'a'.repeat(32);
    const reader = 'b'.repeat(32);
    const exts = {
        [theme]: { id: theme, manifest: { theme: {} } },
        [reader]: { id: reader, manifest: { permissions: ['history'] } },
    };
    const session = { extensions: { getExtension: (id) => exts[id] || null } };
    assert.strictEqual(extPerms.hasPermission(reader, 'history', session), true);
    assert.strictEqual(extPerms.hasPermission(theme, 'history', session), false, 'a theme reads no history');
    assert.strictEqual(extPerms.hasPermission('c'.repeat(32), 'history', session), false, 'unknown extension');
    assert.throws(() => extPerms.requirePermission(theme, 'proxy', session), /'proxy' permission is required/);
    assert.doesNotThrow(() => extPerms.requirePermission(reader, 'history', session));
});

test('action-click grants are per extension and per tab', () => {
    const { EventEmitter } = require('events');
    const tab = Object.assign(new EventEmitter(), { id: 41, isDestroyed: () => false });
    const ext = 'd'.repeat(32);
    assert.strictEqual(extPerms.hasActionGrant(ext, 41), false);
    extPerms.grantActionClick(ext, tab);
    assert.strictEqual(extPerms.hasActionGrant(ext, 41), true);
    assert.strictEqual(extPerms.hasActionGrant(ext, 42), false, 'other tab');
    assert.strictEqual(extPerms.hasActionGrant('e'.repeat(32), 41), false, 'other extension');
    tab.emit('did-navigate');
    assert.strictEqual(extPerms.hasActionGrant(ext, 41), false, 'navigating away ends the grant');
});

// ── declarativeNetRequest: permission + redirect scheme guard ────────────────
const dnr = require(path.join(root, 'features/dnr'));

test('DNR redirects only to the web or the rule\'s own extension', () => {
    const id = 'f'.repeat(32);
    assert.strictEqual(dnr.isSafeRedirect('https://example.com/x', id), true);
    assert.strictEqual(dnr.isSafeRedirect('http://example.com/', id), true);
    assert.strictEqual(dnr.isSafeRedirect(`chrome-extension://${id}/blocked.html`, id), true);
    assert.strictEqual(dnr.isSafeRedirect(`chrome-extension://${'g'.repeat(32)}/x.html`, id), false, 'another extension');
    assert.strictEqual(dnr.isSafeRedirect('javascript:alert(1)', id), false);
    assert.strictEqual(dnr.isSafeRedirect('file:///C:/Windows/win.ini', id), false);
    assert.strictEqual(dnr.isSafeRedirect('data:text/html,<script>1</script>', id), false);
    assert.strictEqual(dnr.isSafeRedirect('not a url', id), false);
});

test('a DNR redirect rule to javascript: is refused at request time', () => {
    const id = 'h'.repeat(32);
    dnr.registerExtension({ id, name: 'redirector', path: require('os').tmpdir(),
        manifest: { permissions: ['declarativeNetRequest'], host_permissions: ['<all_urls>'] } });
    try {
        dnr.updateRules(id, { addRules: [
            { id: 1, priority: 1, action: { type: 'redirect', redirect: { url: 'javascript:alert(1)' } },
                condition: { urlFilter: '||evil-target.test^', resourceTypes: ['main_frame'] } },
            { id: 2, priority: 1, action: { type: 'redirect', redirect: { url: 'https://safe.test/' } },
                condition: { urlFilter: '||good-target.test^', resourceTypes: ['main_frame'] } },
        ] }, 'session');
        const req = (url) => dnr.onBeforeRequest({ url, resourceType: 'mainFrame', webContentsId: 7, method: 'GET' });
        assert.strictEqual(req('https://evil-target.test/'), null);
        assert.deepStrictEqual(req('https://good-target.test/'), { redirectURL: 'https://safe.test/' });
    }
    finally {
        dnr.unregisterExtension(id);
    }
});

test('an extension without the DNR permission gets no rules', () => {
    const id = 'i'.repeat(32);
    dnr.registerExtension({ id, name: 'theme', path: require('os').tmpdir(), manifest: { theme: {} } });
    assert.strictEqual(dnr.exts.has(id), false);
});

// ── .crx signatures decide the extension id ──────────────────────────────────
const crxVerify = require(path.join(root, 'features/crx-verify'));

function buildCrx3(zip, { keyPair, idKey = keyPair, tamper = false } = {}) {
    const crypto = require('crypto');
    const der = keyPair.publicKey.export({ type: 'spki', format: 'der' });
    const idDer = idKey.publicKey.export({ type: 'spki', format: 'der' });
    const crxIdBytes = crypto.createHash('sha256').update(idDer).digest().subarray(0, 16);
    const varint = (n) => { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return Buffer.from(out); };
    const field = (num, bytes) => Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes]);
    const signedHeaderData = field(1, crxIdBytes);
    const len = Buffer.alloc(4); len.writeUInt32LE(signedHeaderData.length);
    const sig = crypto.sign('sha256', Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), len, signedHeaderData, zip]), keyPair.privateKey);
    const header = Buffer.concat([field(2, Buffer.concat([field(1, der), field(2, sig)])), field(10000, signedHeaderData)]);
    const pre = Buffer.alloc(12);
    pre.write('Cr24', 0, 'latin1'); pre.writeUInt32LE(3, 4); pre.writeUInt32LE(header.length, 8);
    const body = Buffer.from(zip);
    if (tamper) body[0] ^= 0xff;
    return Buffer.concat([pre, header, body]);
}

test('a CRX3 verifies and its id is the signing key\'s', () => {
    const crypto = require('crypto');
    const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const zip = Buffer.from('PK\x03\x04 pretend zip payload', 'latin1');
    const v = crxVerify.verifyCrx(buildCrx3(zip, { keyPair: kp }));
    assert.strictEqual(v.signed, true);
    assert.strictEqual(v.id, crxVerify.idFromPublicKey(kp.publicKey.export({ type: 'spki', format: 'der' })));
    assert.match(v.id, /^[a-p]{32}$/);
    assert.throws(() => crxVerify.verifyCrx(buildCrx3(zip, { keyPair: kp, tamper: true })), /does not match/);
    const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    assert.throws(() => crxVerify.verifyCrx(buildCrx3(zip, { keyPair: kp, idKey: other })), /not signed by the key/);
    assert.deepStrictEqual(crxVerify.verifyCrx(zip), { signed: false, zipOffset: 0 });
});

test('manifest.key cannot claim an id the .crx was not signed with', () => {
    const crypto = require('crypto');
    const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const mine = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const theirs = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
        .publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
    const verdict = { signed: true, id: crxVerify.idFromPublicKey(Buffer.from(mine, 'base64')), publicKey: mine };
    assert.throws(() => crxVerify.reconcileManifestKey({ key: theirs }, verdict), /different extension id/);
    assert.strictEqual(crxVerify.reconcileManifestKey({ key: mine }, verdict).changed, false);
    const filled = crxVerify.reconcileManifestKey({ name: 'x' }, verdict);
    assert.strictEqual(filled.manifest.key, mine, 'a missing key is pinned to the signed one');
    const unsigned = crxVerify.reconcileManifestKey({ key: theirs }, { signed: false });
    assert.strictEqual('key' in unsigned.manifest, false, 'an unsigned zip proves no id');
    assert.ok(unsigned.warning);
});

// ── chrome.proxy: an extension's proxy goes away with it ─────────────────────
const extProxy = require(path.join(root, 'features/ext-proxy'));

test('clearing an extension proxy restores the one beneath it, then the baseline', async () => {
    const calls = [];
    const session = { setProxy: async (c) => { calls.push(c); } };
    const a = 'j'.repeat(32);
    const b = 'k'.repeat(32);
    await extProxy.set(a, session, { value: { mode: 'direct' } });
    await extProxy.set(b, session, { value: { mode: 'fixed_servers', rules: { singleProxy: { host: 'p.test', port: 8080 } } } });
    assert.strictEqual(extProxy.get(a, session).levelOfControl, 'controlled_by_other_extensions');
    await extProxy.clear(b);
    assert.deepStrictEqual(calls[calls.length - 1], { proxyRules: 'direct://' }, 'a\'s proxy is back in force');
    await extProxy.clear(a, session);
    assert.deepStrictEqual(calls[calls.length - 1], extProxy.baselineConfig(), 'then the user\'s own');
    const n = calls.length;
    await extProxy.clear(a, session);
    assert.strictEqual(calls.length, n, 'clearing twice touches nothing');
});

// ── Install prompt wording ───────────────────────────────────────────────────
test('the install prompt names what an extension can reach', () => {
    const { describePermissions } = require(path.join(root, 'features/extensions'));
    assert.deepStrictEqual(describePermissions({ theme: {} }), []);
    const lines = describePermissions({ permissions: ['history', 'proxy', 'storage'], host_permissions: ['<all_urls>'] });
    assert.strictEqual(lines[0], 'Read and change your data on every website');
    assert.ok(lines.includes('Read and change your browsing history'));
    assert.ok(lines.some(l => /traffic/.test(l)));
    const narrow = describePermissions({ content_scripts: [{ matches: ['https://mail.example.com/*'] }] });
    assert.deepStrictEqual(narrow, ['Read and change your data on mail.example.com']);
});

// ── Tab history: pages a web app pushes are their own steps ─────────────────
test('tab history: a #fragment push is its own entry; a redirect-like change still folds', () => {
    const h = new NavigationHistory();
    h.initializeTab(1, 'newtab');
    h.addEntry(1, 'https://app.example/p');
    h.addEntry(1, 'https://app.example/p#a', { exact: true });
    h.addEntry(1, 'https://app.example/p#b', { exact: true });
    assert.deepStrictEqual(h.getHistory(1).entries.map(e => e.data),
        ['newtab', 'https://app.example/p', 'https://app.example/p#a', 'https://app.example/p#b']);
    assert.strictEqual(h.goBack(1), 'https://app.example/p#a');
    // Without `exact` (a full navigation), the old folding still applies.
    const g = new NavigationHistory();
    g.initializeTab(2, 'newtab');
    g.addEntry(2, 'https://site.example/');
    g.addEntry(2, 'https://site.example/index.html');
    assert.strictEqual(g.getHistory(2).entries.length, 2);
});

// ── Extension worker guard ───────────────────────────────────────────────────
// The engine crashes when the app exits with an extension half loaded, or with
// one of its messages in flight: the quit unloads them all first.
test('extensions: quitting lets a load finish, unloads every extension, then exits once', async () => {
    const { on, exit } = electronStub.app;
    const guardPath = path.join(root, 'features/ext-worker-guard');
    const launch = (installed = []) => {
        const run = { exits: 0, held: 0, next: 0, finish: null, exts: [...installed], unheard: 0, running: {} };
        electronStub.app.on = (ev, fn) => { if (ev === 'will-quit') run.quit = () => fn({ preventDefault: () => { run.held++; } }); };
        electronStub.app.exit = () => { run.exits++; };
        delete require.cache[require.resolve(guardPath)];
        const session = {
            extensions: {
                loadExtension: () => new Promise(r => { run.finish = () => { run.exts.push('aaa'); r({ id: 'aaa' }); }; }),
                getAllExtensions: () => run.exts.map(id => ({ id })),
                removeExtension: (id) => { run.exts = run.exts.filter(x => x !== id); },
                removeAllListeners: (ev) => { if (ev === 'extension-unloaded') run.unheard++; },
            },
            serviceWorkers: { getAllRunning: () => run.running },
        };
        const { guardLoads } = require(guardPath);
        guardLoads(session);
        guardLoads(session); // each window's host asks again
        electronStub.app.on = on; // other async tests run in between
        run.load = () => { session.extensions.loadExtension('dir').then(() => { run.next++; }); };
        return run;
    };
    const settle = (ms = 0) => new Promise(r => setTimeout(r, ms));
    try {
        const none = launch();
        none.quit(); await settle();
        assert.deepStrictEqual([none.held, none.exits], [0, 0], 'no extensions: the quit goes straight through');

        const busy = launch();
        busy.load(); busy.quit(); await settle();
        assert.deepStrictEqual([busy.held, busy.exits], [1, 0], 'held while the load runs');
        busy.finish(); await settle(20);
        assert.deepStrictEqual([busy.held, busy.exits, busy.next], [1, 1, 0], 'then out, and the loader goes no further');
        assert.deepStrictEqual(busy.exts, [], 'the late one is unloaded too');

        const idle = launch(['bbb', 'ccc']);
        idle.load(); idle.finish(); await settle();
        assert.strictEqual(idle.next, 1, 'a normal load is untouched');
        idle.running = { 7: { scope: 'chrome-extension://bbb/' }, 8: { scope: 'https://site.example/' } };
        idle.quit(); await settle(60);
        assert.deepStrictEqual([idle.held, idle.exits, idle.exts.length], [1, 0, 0], 'unloaded, waiting for the worker to stop');
        assert.strictEqual(idle.unheard, 1, 'not reported as the user turning them off');
        idle.running = { 8: { scope: 'https://site.example/' } };
        await settle(60);
        assert.strictEqual(idle.exits, 1, 'a site\'s own worker does not hold it');
    }
    finally { electronStub.app.exit = exit; delete require.cache[require.resolve(guardPath)]; }
});

// An error out of a listener in a worker's preload ends the whole process.
test('extensions: a listener that throws stays contained in the worker', () => {
    const src = fs.readFileSync(path.join(root, 'preload/ext-polyfill.js'), 'utf8');
    const start = (globals) => {
        const ipc = Object.assign(new (require('events'))(), { sent: [], send(...a) { this.sent.push(a); }, invoke: async () => {} });
        const own = ipc.emit;
        const electron = { ipcRenderer: ipc, contextBridge: { exposeInMainWorld() {}, executeInMainWorld() {} } };
        const errors = [];
        const ctx = require('vm').createContext({ console: { ...console, error: (e) => errors.push(e), warn() {} }, URL, ...globals });
        require('vm').runInContext(`(function (require, process) {${src}\n})`, ctx)(() => electron, { contextIsolated: true });
        return { ipc, errors, wrapped: ipc.emit !== own };
    };
    const { ipc, errors } = start({ location: { protocol: 'chrome-extension:' } });
    const got = [];
    ipc.on('crx-tabs.onUpdated', () => { throw new TypeError('boom https://private.example/'); });
    ipc.on('crx-tabs.onUpdated', (_e, id) => got.push(id));
    ipc.once('crx-tabs.onUpdated', () => got.push('once'));
    assert.strictEqual(ipc.emit('crx-tabs.onUpdated', {}, 4), true);
    ipc.emit('crx-tabs.onUpdated', {}, 5);
    assert.deepStrictEqual(got, [4, 'once', 5], 'the listeners after it still run, and once means once');
    assert.strictEqual(errors.length, 2, 'the extension\'s own console shows it');
    assert.deepStrictEqual({ ...ipc.sent[0][1] }, { channel: 'crx-tabs.onUpdated', name: 'TypeError' }, 'reported without its message');
    assert.strictEqual(ipc.emit('nobody'), false);
    assert.ok(!start({ location: { protocol: 'chrome-extension:' }, document: {} }).wrapped, 'an extension page is left alone');
    assert.ok(!start({ location: { protocol: 'https:' }, document: {} }).wrapped, 'so is a web page');
});

// ── Address-bar suggestion engine (features/suggest.js) ─────────────────────
// Mirrors the native build's ns_core::suggest tests one for one, so the two
// engines are pinned to the same answers.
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
        // Not offered to other browsers: asked of nobody without permission.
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
        // Typed in the address bar; the site redirected to www.
        h.noteTyped('http://a.example/');
        await h.addToHistory('https://www.a.example/', 'A');
        assert.strictEqual(h.cache[0].typedCount, 1);
        // The note is used up.
        await h.addToHistory('https://www.a.example/', 'A');
        e = h.cache[0];
        assert.deepStrictEqual([e.visitCount, e.typedCount], [2, 1]);
        // An old entry without counts reads as one visit.
        h.cache = [{ url: 'https://b.example/', title: 'B', timestamp: new Date().toISOString() }];
        await h.addToHistory('https://b.example/', 'B');
        assert.strictEqual(h.cache[0].visitCount, 2);
    });
}

// ── CEF parity: zoom steps, focus hand-back, page dialogs, notifications ─────
{
    const zoomMod = require(path.join(root, 'features/zoom'));
    test('zoom steps walk Chrome\'s preset factors', () => {
        assert.deepStrictEqual(zoomMod.ZOOM_FACTORS, [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]);
        assert.strictEqual(zoomMod.stepFactor(1, 'in'), 1.1);
        assert.strictEqual(zoomMod.stepFactor(1, 'out'), 0.9);
        assert.strictEqual(zoomMod.stepFactor(1.09, 'in'), 1.1, 'an old ±0.5 level snaps to the next preset');
        assert.strictEqual(zoomMod.stepFactor(5, 'in'), 5, 'stops at 500%');
        assert.strictEqual(zoomMod.stepFactor(0.25, 'out'), 0.25, 'stops at 25%');
        assert.strictEqual(zoomMod.stepFactor(1.5, 'reset'), 1);
        const lvl = zoomMod.stepLevel(0, 'in');
        assert.ok(Math.abs(Math.pow(1.2, lvl) - 1.1) < 1e-9, 'levels convert back to the factor');
        assert.strictEqual(zoomMod.stepLevel(lvl, 'out'), 0, '100% is level 0 exactly');
        // Walking in and out lands on every preset in turn.
        let l = zoomMod.stepLevel(-100, 'out');
        const seen = [];
        for (let i = 0; i < 20; i++) { seen.push(Math.round(Math.pow(1.2, l) * 100)); l = zoomMod.stepLevel(l, 'in'); }
        assert.deepStrictEqual([...new Set(seen)], [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500]);
    });

    const fr = require(path.join(root, 'features/focus-return'));
    test('focus hand-back goes to whoever had the keyboard before the panel', () => {
        const stamps = new Map();
        const stampOf = (id) => stamps.get(id);
        const C = [{ kind: 'chrome', id: 1 }, { kind: 'panel', id: 2 }, { kind: 'page', id: 3 }, { kind: 'page', id: 4 }];
        // Typed in the address field (chrome), then the menu (9) took it.
        stamps.set(3, 1); stamps.set(1, 2); stamps.set(9, 3);
        assert.strictEqual(fr.pickReturn(stampOf, 9, C).kind, 'chrome');
        // The page had it, the panel took it.
        stamps.clear(); stamps.set(1, 1); stamps.set(3, 2); stamps.set(9, 3);
        assert.strictEqual(fr.pickReturn(stampOf, 9, C).kind, 'page');
        // Another panel still showing had it.
        stamps.clear(); stamps.set(3, 1); stamps.set(2, 2); stamps.set(9, 3);
        assert.strictEqual(fr.pickReturn(stampOf, 9, C).id, 2);
        // A click on the page closed the panel: it already has the keyboard.
        stamps.clear(); stamps.set(9, 1); stamps.set(4, 2);
        assert.strictEqual(fr.pickReturn(stampOf, 9, C), null);
        // The panel never had the keyboard: nothing to hand back.
        stamps.clear(); stamps.set(1, 1);
        assert.strictEqual(fr.pickReturn(stampOf, 9, C), null);
        // Nothing else ever had it: the page.
        stamps.clear(); stamps.set(9, 1);
        assert.strictEqual(fr.pickReturn(stampOf, 9, C).kind, 'page');
    });

    const pd = require(path.join(root, 'features/page-dialogs'));
    test('page dialogs: the active tab\'s oldest waiting dialog shows', () => {
        const list = [{ id: 1, wcId: 10 }, { id: 2, wcId: 11 }, { id: 3, wcId: 10 }];
        assert.strictEqual(pd.oldestFor(list, 10).id, 1);
        assert.strictEqual(pd.oldestFor(list, 11).id, 2);
        assert.strictEqual(pd.oldestFor(list, 12), null);
        assert.strictEqual(pd.oldestFor(list, null), null);
        assert.strictEqual(pd.asker('https://example.com:8443'), 'example.com:8443');
        assert.strictEqual(pd.asker('file:///x/index.html'), 'Northstar');
    });
    test('sign-in card: origin or proxy, realm, privacy note, saved login', () => {
        const saved = { username: 'ann', password: 'pw' };
        const site = pd.signinData({ url: 'http://intranet.test/a', isProxy: false, host: 'intranet.test', port: 80, realm: 'Staff' }, saved, false);
        assert.deepStrictEqual(site, { kind: 'signin', host: 'http://intranet.test', proxy: false, realm: 'Staff', secure: false, username: 'ann', password: 'pw' });
        const tls = pd.signinData({ url: 'https://a.test/', isProxy: false, host: 'a.test', port: 443, realm: '' }, null, false);
        assert.strictEqual(tls.secure, true);
        const priv = pd.signinData({ url: 'https://a.test/', isProxy: false, host: 'a.test', port: 443 }, saved, true);
        assert.strictEqual(priv.username, '', 'never filled in a private tab');
        const proxy = pd.signinData({ url: 'https://a.test/', isProxy: true, host: 'proxy.lan', port: 3128 }, saved, false);
        assert.deepStrictEqual([proxy.host, proxy.proxy, proxy.secure, proxy.username], ['proxy.lan:3128', true, false, '']);
    });

    const pn = require(path.join(root, 'features/page-notify'));
    test('notifications name the site and escape what the page sent', () => {
        assert.strictEqual(pn.siteOf('https://www.example.com'), 'example.com');
        assert.strictEqual(pn.siteOf('nonsense'), 'this page');
        const x = pn.toastXml({ title: 'a<b', body: 'x & y', site: 'example.com', image: 'C:/t/i.png', silent: true, long: false });
        assert.ok(x.includes('<text>a&lt;b</text>') && x.includes('<text>x &amp; y</text>'));
        assert.ok(x.includes('<text placement="attribution">example.com</text>'));
        assert.ok(x.includes('src="file:///C:/t/i.png"') && x.includes('<audio silent="true"/>'));
    });
}

// ── Test files by subject ────────────────────────────────────────────────────
// tests/unit/*.test.js export a function that receives this harness (the same
// `test`, `assert`, `root` and stubs), so each area keeps its tests in its own
// file. Electron is already stubbed above when they load.
{
    const dir = path.join(__dirname, 'unit');
    const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.test.js')).sort() : [];
    for (const f of files) {
        try { require(path.join(dir, f))({ test, assert, root, path, fs, electronStub, stubTabs, tabsWith }); }
        catch (err) { failures.push({ name: `load ${f}`, err }); }
    }
}

// ── Report ───────────────────────────────────────────────────────────────────
Promise.all(pending).then(() => {
    if (failures.length) {
        console.error(`\n${failures.length} of ${passed + failures.length} unit tests failed:\n`);
        for (const { name, err } of failures)
            console.error(`  ✗ ${name}\n    ${err.message.split('\n')[0]}`);
        console.error('');
        process.exit(1);
    }
    console.log(`✓ ${passed} unit tests passed`);
});
