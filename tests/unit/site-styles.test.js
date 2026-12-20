'use strict';
// Site styles (features/site-styles.js) are filed by host: lower-case, no
// "www.", web pages only — so www.example.com and example.com share one.
module.exports = ({ test, assert, root, path }) => {
    const { hostOf } = require(path.join(root, 'features/site-styles'));
    test('site styles file by host without www, web pages only', () => {
        assert.strictEqual(hostOf('https://www.Example.com/a?b'), 'example.com');
        assert.strictEqual(hostOf('http://news.example.com/'), 'news.example.com');
        assert.strictEqual(hostOf('https://example.com:8443/'), 'example.com');
        assert.strictEqual(hostOf('file:///C:/x.html'), '');
        assert.strictEqual(hostOf('northstar://settings'), '');
        assert.strictEqual(hostOf('not a url'), '');
    });
};
