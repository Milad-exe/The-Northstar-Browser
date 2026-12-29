'use strict';
module.exports = ({ test, assert, root, path }) => {
    const vm = require('vm');

    // the script as it gets sent to the page
    function pageScript() {
        const Tabs = require(path.join(root, 'features/tabs.js'));
        let code = null;
        const webContents = { isDestroyed: () => false, executeJavaScript: (js) => { code = js; } };
        Tabs.prototype.applyYouTubeSpaceFix.call(Object.create(Tabs.prototype), { webContents }, 'https://www.youtube.com/watch?v=1');
        return code;
    }

    test('youtube: a player that fails to leave fullscreen does not break the page script', () => {
        let tried = 0;
        const player = {
            classList: { contains: (name) => name === 'ytp-fullscreen' },
            exitFullscreen: () => { tried++; throw new Error('not now'); },
        };
        const noClass = { classList: { contains: () => false } };
        const window = {};
        vm.runInNewContext(pageScript(), {
            window,
            document: { querySelector: () => player, documentElement: noClass, body: noClass, fullscreenElement: null, addEventListener() { } },
        });
        assert.doesNotThrow(() => window.__inkYouTubeExitFullscreen());
        assert.strictEqual(tried, 1);
    });
};
