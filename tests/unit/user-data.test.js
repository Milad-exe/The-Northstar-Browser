'use strict';
/** Bookmarks and passwords: reading and writing other programs' files. */
module.exports = ({ test, assert, root, path }) => {
    const userData = require(path.join(root, 'features/user-data'));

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

    test('bookmark import reads an export from another browser', () => {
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
    test('password import reads name, url, username, password columns', () => {
        const rows = userData.parsePasswordCsv('name,url,username,password\nExample,https://example.com/login,alice,hunter2\n');
        assert.deepStrictEqual(rows, [{ origin: 'https://example.com', username: 'alice', password: 'hunter2' }]);
    });

    test('password import reads login_uri and login_username columns', () => {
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
};
