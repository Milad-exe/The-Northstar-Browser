'use strict';
/** Which addresses and which senders are trusted. */
module.exports = ({ test, assert, root, path }) => {
    const { sanitizeUrl, isBlockedProtocol, isSafeExternal } = require(path.join(root, 'features/url-security'));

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
};
