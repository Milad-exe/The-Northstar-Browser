'use strict';
const { EventEmitter } = require('events');
const path = require('path');

module.exports = ({ test, assert, root, tabsWith }) => {
    const { PageTint, parseColor } = require(path.join(root, 'features/tabs/page-tint'));
    const util = require(path.join(root, 'renderer/lib/util'));

    test('page tint: only a plain colour gets out', () => {
        assert.strictEqual(parseColor('#FFF'), '#ffffff');
        assert.strictEqual(parseColor('#24292Fff'), '#24292f');
        assert.strictEqual(parseColor('rgb(255, 0, 16)'), '#ff0010');
        for (const bad of [null, undefined, '', 'red', 'url(x)', '#12', 'rgb(1,2)', '#000;background:url(x)'])
            assert.strictEqual(parseColor(bad), null, String(bad));
    });

    test('page tint: theme-color wins, internal pages have none, repeats are not sent', () => {
        const sent = [];
        const wc = Object.assign(new EventEmitter(), { url: 'https://a.example/', getURL() { return this.url; }, isDestroyed: () => false });
        const tab = { webContents: wc };
        const tint = new PageTint(tabsWith({ 3: { view: tab } }, {
            mainWindow: { isDestroyed: () => false, webContents: { send: (_c, d) => sent.push(d) } },
        }));
        tint.attach(3, tab);
        wc.emit('did-change-theme-color', {}, '#112233');
        wc.emit('did-change-theme-color', {}, '#112233');
        tab._tint.ground = '#ffffff';
        wc.emit('did-change-theme-color', {}, null);
        wc.url = 'file:///renderer/NewTab/index.html';
        wc.emit('did-navigate');
        assert.deepStrictEqual(sent, [{ index: 3, color: '#112233' }, { index: 3, color: '#ffffff' }, { index: 3, color: null }]);
    });

    test('the caption buttons rest on the window frame: no page changes their colour', () => {
        const { captionOverlay } = require(path.join(root, 'features/theme-runtime'));
        const windowRecord = (tint, extra, view = { _tint: { sent: tint } }) => ({ tabs: tabsWith({ 1: { view } }, { activeTabIndex: 1, ...extra }) });
        for (const side of ['side', 'top']) {
            const plain = captionOverlay(windowRecord(null), side);
            assert.strictEqual(plain.color, '#00000000', 'the frame shows through');
            for (const w of [windowRecord('#f6f1e7'), windowRecord('#1b4d3e')])
                assert.deepStrictEqual(captionOverlay(w, side), plain);
            // A private window or tab is dark in either mode.
            for (const w of [windowRecord(null, { isPrivateWindow: true }), windowRecord(null, {}, { isPrivate: true })])
                assert.strictEqual(captionOverlay(w, side).symbolColor, '#d4d4da');
        }
    });

    test('ink on a tint is the more readable of black and white', () => {
        assert.strictEqual(util.inkOn('#ffffff'), '#000000');
        assert.strictEqual(util.inkOn('#f9cc4f'), '#000000');
        assert.strictEqual(util.inkOn('#24292f'), '#ffffff');
    });
};
