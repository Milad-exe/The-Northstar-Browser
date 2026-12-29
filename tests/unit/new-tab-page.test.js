'use strict';
module.exports = ({ test, assert }) => {
    const internalPage = require('../../features/tabs/internal-page');
    test('northstar://home routes to the new-tab page; the newtab sentinel is untouched', () => {
        assert.deepStrictEqual(internalPage.parseNorthstarUrl('northstar://home'), { type: 'home', section: null });
        assert.deepStrictEqual(internalPage.parseInternalToken('home'), { type: 'home', section: null });
        assert.ok(internalPage.INTERNAL_PAGES.home.file.includes('NewTab'), 'home maps to renderer/NewTab');
        assert.strictEqual(internalPage.parseInternalToken('newtab'), null, 'the blank-tab sentinel is not a page');
        assert.strictEqual(internalPage.internalTokenFor('file:///x/renderer/NewTab/index.html'), 'home');
    });

    // history only has the token (e.g. 'home'), loadURL fails with ERR_INVALID_URL on that
    // Settings can't load in place because it has its own preload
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
