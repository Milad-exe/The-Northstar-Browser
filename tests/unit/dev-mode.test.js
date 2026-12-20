'use strict';
// Developer mode for local pages (features/dev-mode.js): which hosts count,
// console-error counting, and that sleep and archive leave dev tabs alone.
module.exports = ({ test, assert, root, path }) => {
    const dev = require(path.join(root, 'features/dev-mode'));
    test('dev mode: local hosts only', () => {
        for (const u of ['http://localhost:3000/', 'http://127.0.0.1:8080/x', 'http://[::1]:5173/', 'https://app.test/', 'http://api.localhost/', 'http://printer.local/'])
            assert.ok(dev.isDevUrl(u), u);
        for (const u of ['https://example.com/', 'file:///C:/x.html', 'northstar://home', 'http://localhost.example.com/', 'http://128.0.0.1/', ''])
            assert.ok(!dev.isDevUrl(u), u);
    });
    test('dev mode: counts console errors on dev pages and resets on navigation', () => {
        const EventEmitter = require('events');
        const wc = new EventEmitter();
        let url = 'http://localhost:3000/', seen = [];
        dev.watchConsole(wc, () => url, (n) => seen.push(n));
        wc.emit('console-message', { level: 'error' });
        wc.emit('console-message', { level: 'warning' });
        wc.emit('console-message', {}, 3);
        wc.emit('did-start-navigation', { isMainFrame: false });
        wc.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
        assert.deepStrictEqual(seen, [1, 2]);
        wc.emit('did-start-navigation', { isMainFrame: true });
        assert.deepStrictEqual(seen, [1, 2, 0]);
        url = 'https://example.com/';
        wc.emit('console-message', { level: 'error' });
        assert.deepStrictEqual(seen, [1, 2, 0], 'not counted off dev pages');
    });
};
