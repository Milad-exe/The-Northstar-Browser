'use strict';
// Desktop apps an extension can't reach (features/native-hosts.js): looked for
// once a minute, not on every request, and answered the same way in between.
module.exports = ({ test, assert, path, root }) => {
    const native = require(path.join(root, 'features/native-hosts'));
    const tick = () => new Promise((r) => setImmediate(() => setImmediate(r)));

    function setup(connects) {
        native._reset();
        const s = { calls: [], refused: 0, now: 1000 };
        s.ask = async (extension, app) => {
            await native.connect(`${extension}|${app}`,
                async () => { s.calls.push(app); return { settled: Promise.resolve(connects(app)) }; },
                () => { s.refused++; }, () => s.now);
            await tick();
        };
        return s;
    }

    test('a desktop app that is not installed is looked for once, then again after a minute', async () => {
        const s = setup(() => false);
        await s.ask('a', 'com.app');
        await s.ask('a', 'com.app');
        assert.deepStrictEqual(s.calls, ['com.app'], 'the second request starts nothing');
        assert.strictEqual(s.refused, 1, 'and is told the port closed');
        s.now += native.RETRY_MS;
        await s.ask('a', 'com.app');
        assert.strictEqual(s.calls.length, 2, 'an app installed meanwhile is found');
    });

    test('one missing desktop app says nothing about another app or extension', async () => {
        const s = setup((app) => app === 'com.there');
        for (const [ext, app] of [['a', 'com.gone'], ['b', 'com.gone'], ['a', 'com.there'], ['a', 'com.there']])
            await s.ask(ext, app);
        assert.strictEqual(s.calls.length, 4);
        assert.strictEqual(s.refused, 0);
    });
};
