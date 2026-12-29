'use strict';
/**
 * Two messages from pages of the browser's own: the site panel's cookies and
 * "Clear cookies and site data" (ipc/site-info.js), and a new divider in the
 * bookmarks (ipc/bookmarks.js).
 */
module.exports = ({ test, assert, root, path, electronStub }) => {
    /** The handlers an ipc/ module registers. */
    function handlersOf(file, deps) {
        const handlers = {};
        require(path.join(root, file)).register({ handle: (channel, fn) => { handlers[channel] = fn; }, on() { } }, deps);
        return handlers;
    }

    test('site data is counted and cleared where the tab keeps it', async () => {
        const jar = (name, domains) => ({
            cleared: [], cookies: { get: async () => domains.map((domain) => ({ domain })) },
            async clearStorageData(what) { this.cleared.push(what); }, name,
        });
        const first = jar('first space', ['.a.example']), work = jar('work space', ['a.example', 'www.a.example', 'b.example']);
        const had = electronStub.session;
        electronStub.session = { defaultSession: first };
        const id = require.resolve(path.join(root, 'ipc/site-info'));
        const kept = require.cache[id];
        delete require.cache[id];
        try {
            const windowRecord = { siteInfoInfo: { site: 'a.example', origin: 'https://a.example', private: false }, siteInfoSession: work };
            const handlers = handlersOf('ipc/site-info', { windowManager: { getWindowByWebContents: () => windowRecord } });
            assert.strictEqual((await handlers['site-info-current']({})).cookieCount, 2);
            assert.strictEqual(await handlers['site-clear-data']({}), true);
            assert.deepStrictEqual([first.cleared, work.cleared], [[], [{ origin: 'https://a.example' }]]);
        }
        finally {
            electronStub.session = had;
            if (kept) require.cache[id] = kept;
            else delete require.cache[id];
        }
    });

    test('a bookmark divider goes to the bookmarks of the window that asked', async () => {
        const asked = [];
        const windowManager = { spaceIdOf: (sender) => sender.space, bookmarksFor: (space) => ({ addDivider: async () => { asked.push(space); return 'd1'; } }) };
        const handlers = handlersOf('ipc/bookmarks', { windowManager, webContents: { getAllWebContents: () => [] } });
        assert.strictEqual(await handlers['bookmarks-add-divider']({ sender: { space: '4' } }), 'd1');
        assert.deepStrictEqual(asked, ['4']);
    });
};
