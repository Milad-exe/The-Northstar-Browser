'use strict';
/** Addresses of the browser's own pages. */
module.exports = ({ test, assert }) => {
    // ── New-tab page routing (P2 pivot) ──────────────────────────────────────────
    // northstar://home must resolve to the NewTab page, and the 'home' token must
    // round-trip — without disturbing the 'newtab' blank-tab sentinel.
    const internalPage = require('../../features/tabs/internal-page');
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
};
