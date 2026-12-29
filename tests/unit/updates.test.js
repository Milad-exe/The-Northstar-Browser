'use strict';
/** Update versions, and links the system hands over at launch. */
module.exports = ({ test, assert, root, path }) => {
    const updates = require(path.join(root, 'features/updates'));
    const defaultBrowser = require(path.join(root, 'features/default-browser'));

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

    // ── Default browser: incoming link argv ──────────────────────────────────────
    test('an incoming link is picked out of argv', () => {
        assert.strictEqual(defaultBrowser.firstUrlIn(['/path/app', '--flag', 'https://example.com/x']), 'https://example.com/x');
        assert.strictEqual(defaultBrowser.firstUrlIn(['/path/app', '--flag']), null);
        assert.strictEqual(defaultBrowser.firstUrlIn([]), null);
    });
};
