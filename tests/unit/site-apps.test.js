'use strict';
// Site as an app (features/site-apps.js): launch arguments and the icon file.
module.exports = ({ test, assert, root, path, electronStub }) => {
    let sa;
    try { sa = require(path.join(root, 'features/site-apps')); }
    catch (e) { test('site apps: module loads', () => { throw e; }); return; }
    test('site apps: only a well-formed --app-id launches an app', () => {
        assert.strictEqual(sa.appIdIn(['x.exe', '--app-id=example-com-1a2b']), 'example-com-1a2b');
        assert.strictEqual(sa.appIdIn(['x.exe', 'https://example.com']), null);
        assert.strictEqual(sa.appIdIn(['--app-id=../../evil']), null);
        assert.strictEqual(sa.appIdIn(['--app-id=a b']), null);
        assert.strictEqual(sa.appIdIn([]), null);
    });
    test('site apps: icon is a one-image PNG ICO', () => {
        const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
        const ico = sa.pngToIco(png, 256);
        assert.strictEqual(ico.readUInt16LE(2), 1, 'type icon');
        assert.strictEqual(ico.readUInt16LE(4), 1, 'one image');
        assert.strictEqual(ico[6], 0, '256 is written as 0');
        assert.strictEqual(ico.readUInt32LE(14), png.length);
        assert.strictEqual(ico.readUInt32LE(18), 22);
        assert.ok(ico.subarray(22).equals(png));
    });
    test('site apps: the page menu is all labelled rows (the app menu draws labels, not roles)', () => {
        const nav = { canGoBack: () => false, canGoForward: () => true };
        const wc = { navigationHistory: nav, getURL: () => 'https://example.com/' };
        const t = sa._menuTemplate({}, wc, { isEditable: true, editFlags: { canCut: false, canCopy: true, canPaste: true }, linkURL: 'https://example.com/a' });
        for (const item of t) {
            assert.ok(!item.role, 'no role rows');
            if (item.type !== 'separator') assert.ok(item.label && (item.submenu || typeof item.click === 'function'), item.label);
        }
        assert.strictEqual(t.find((i) => i.label === 'Back').enabled, false);
        assert.strictEqual(t.find((i) => i.label === 'Cut').enabled, false);
        assert.ok(t.some((i) => i.label === 'Open link in Northstar'));
    });
    test('site apps: a satellite window resolves its page and overlays, and stays out of the window list', () => {
        const WM = require(path.join(root, 'features/window-manager'));
        const proto = (WM.WindowManager || WM).prototype || Object.getPrototypeOf(WM);
        const page = { id: 1 }, menu = { id: 2 }, stranger = { id: 3 };
        const listeners = {};
        const win = { webContents: { id: 9 }, once: (ev, fn) => { listeners[ev] = fn; } };
        const windowRecord = { id: 'app-x', satellite: true, window: win, appView: { webContents: page }, ctxMenu: { webContents: menu } };
        const fake = { windows: new Map(), satellites: new Set(), _windowByWebContents: new WeakMap() };
        Object.setPrototypeOf(fake, proto);
        fake.addSatellite(windowRecord);
        assert.strictEqual(fake.getWindowByWebContents(page), windowRecord);
        assert.strictEqual(fake.getWindowByWebContents(menu), windowRecord);
        assert.strictEqual(fake.getWindowByWebContents(stranger), null);
        assert.strictEqual(fake.windows.size, 0);
        listeners.closed();
        assert.strictEqual(fake.getWindowByWebContents(page), null, 'gone once its window closes');
    });
};
