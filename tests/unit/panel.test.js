'use strict';
// Pop-up panels (features/panel.js) and what closes them by clicking away
// (features/popup-dismiss.js), on stand-in windows: a view here is its
// webContents' events, its bounds and whether it shows.
const EventEmitter = require('events');

module.exports = ({ test, assert, root, path, electronStub, tabsWith }) => {
    const surfaces = [];
    let focused = null, ids = 9000;
    class Wc extends EventEmitter {
        constructor() {
            super();
            this.id = ++ids;
            this.sent = [];
            this.gone = this.crashed = false;
            surfaces.push(this);
            focusReturn.track(this);
        }
        executeJavaScript() { return Promise.resolve({ x: 900, y: 80 }); }
        send(channel, data) { this.sent.push([channel, data]); }
        loadFile() { this.loads = true; }
        isDestroyed() { return this.gone; }
        isCrashed() { return this.crashed; }
        isFocused() { return focused === this; }
        focus() {
            const was = focused;
            if (was === this)
                return;
            focused = this;
            was?.emit('blur');
            this.emit('focus');
        }
        close() {
            this.gone = true;
            if (focused === this)
                focused = null;
            this.emit('destroyed');
        }
        press(x = 500, y = 500) { this.focus(); this.emit('input-event', {}, { type: 'mouseDown', x, y }); }
    }
    class View {
        constructor() { this.webContents = new Wc(); this.shown = true; }
        setBackgroundColor() { }
        setVisible(on) { this.shown = on; }
        getVisible() { return this.shown; }
        setBounds(b) { this.bounds = b; }
        getBounds() { return this.bounds; }
    }
    class Win extends EventEmitter {
        constructor() {
            super();
            this.webContents = new Wc();
            const children = [];
            this.contentView = {
                children,
                addChildView: (v) => children.push(v),
                removeChildView: (v) => children.splice(children.indexOf(v), 1),
            };
        }
        isDestroyed() { return false; }
        isFocused() { return false; }
        getContentBounds() { return { x: 0, y: 0, width: 1200, height: 800 }; }
    }
    Object.assign(electronStub, {
        WebContentsView: View,
        webContents: { getAllWebContents: () => surfaces },
        BrowserWindow: { getAllWindows: () => windows.map((windowRecord) => windowRecord.window) },
    });
    // On these stand-ins, not the copies other tests may have loaded.
    const mine = ['focus-return', 'overlay-view', 'popup-dismiss', 'panel', 'permission-ui', 'tab-hover-card', '../ipc/ctxmenu'].map((f) => path.join(root, 'features', f + '.js'));
    const kept = mine.map((f) => [f, require.cache[f]]);
    for (const f of mine)
        delete require.cache[f];
    const [focusReturn, , popups, { definePanel }, permissions, hoverCard, ctxMenu] = mine.map((f) => require(f));
    for (const [f, m] of kept) {
        if (m)
            require.cache[f] = m;
        else
            delete require.cache[f];
    }

    const windows = [];
    const windowManager = {
        getAllWindows: () => windows,
        getWindowByWebContents: (wc) => windows.find((windowRecord) => windowRecord.window.webContents === wc
            || windowRecord.window.contentView.children.some((v) => v.webContents === wc) || windowRecord.page === wc) || null,
    };
    popups.start(windowManager);
    permissions.init(windowManager);
    const BUTTON = { left: 1100, right: 1130, top: 50, bottom: 80 };
    const nap = (ms) => new Promise((done) => setTimeout(done, ms));
    const events = [];
    const spec = { preload: 'x.js', page: 'renderer/Menu/index.html', width: 340, height: 200 };
    const kinds = {
        kept: definePanel({ ...spec, name: 'kept', field: 'downloadsPanel', onClose: (windowRecord) => events.push(['kept', windowRecord]) }),
        fresh: definePanel({ ...spec, name: 'fresh', field: 'menu', fresh: true }),
        about: definePanel({ ...spec, name: 'about', field: 'siteInfoView', fresh: true, aboutPage: true }),
        offer: definePanel({ ...spec, name: 'offer', field: 'passwordPrompt', unasked: true, stays: true }),
        ask: definePanel({ ...spec, name: 'ask', field: 'permView', unasked: true, keys: true }),
    };
    const fields = { kept: 'downloadsPanel', fresh: 'menu', about: 'siteInfoView', offer: 'passwordPrompt', ask: 'permView' };
    /** The tests run one after another: they share the one keyboard. */
    let turn = Promise.resolve();
    const it = (name, fn) => test(name, () => (turn = turn.catch(() => { }).then(async () => {
        const view = new View();
        const windowRecord = { window: new Win(), page: view.webContents, tabs: tabsWith({ 1: { view } }, { activeTabIndex: 1 }) };
        windows.push(windowRecord);
        windowRecord.page.focus();
        /** Open one as the app does; its page loads a moment later. */
        const open = async (kind, options = {}) => {
            const opening = kinds[kind].open(windowRecord, { anchor: BUTTON, ...options });
            const wc = windowRecord[fields[kind]].webContents;
            if (wc.loads)
                wc.emit('did-finish-load');
            wc.loads = false;
            assert.strictEqual(await opening, true, `${kind} opened`);
            return wc;
        };
        const up = (kind) => kinds[kind].isOpen(windowRecord);
        try { await fn({ windowRecord, page: windowRecord.page, chrome: windowRecord.window.webContents, open, up }); }
        finally { popups.dismissAll(windowRecord); windows.splice(windows.indexOf(windowRecord), 1); }
    })));

    it('a panel you ask for takes the keyboard, and gives it back however it closes', async ({ windowRecord, page, open, up }) => {
        for (const kind of ['kept', 'fresh']) {
            const wc = await open(kind);
            assert.ok(wc.isFocused(), kind);
            assert.strictEqual(windowRecord.window.contentView.children.at(-1).webContents, wc, 'above everything');
            kinds[kind].close(windowRecord);
            assert.ok(!up(kind) && page.isFocused(), `${kind}: closed`);
            await open(kind);
            popups.dismissAll(windowRecord);
            assert.ok(!up(kind) && page.isFocused(), `${kind}: the window moved`);
        }
        assert.strictEqual(events.filter(([, w]) => w === windowRecord).length, 2, 'and its button hears of it each time');
    });

    it('its button closes it; the press before that click does not', async ({ windowRecord, chrome, open, up }) => {
        await open('kept');
        await nap(320);
        chrome.press(1110, 60);
        await nap(60);
        assert.ok(up('kept'), 'the press left it for the click');
        await kinds.kept.toggle(windowRecord, { anchor: BUTTON });
        assert.ok(!up('kept'));
    });

    it('a press anywhere else closes it, also while it is still loading', async ({ windowRecord, page, chrome, open, up }) => {
        await open('kept');
        chrome.press(400, 60);
        assert.ok(!up('kept'), 'elsewhere in the toolbar');
        await open('fresh');
        page.press();
        assert.ok(!up('fresh') && page.isFocused(), 'on the page');
        const opening = kinds.fresh.open(windowRecord, { anchor: BUTTON });
        page.press();
        assert.strictEqual(await opening, false);
        assert.ok(!windowRecord.menu && page.isFocused(), 'it never came up');
    });

    it('a press inside it stays; one on its shadow does not', async ({ windowRecord, open, up }) => {
        const wc = await open('kept');
        wc.press(100, 60);
        assert.ok(up('kept'));
        wc.press(100, windowRecord.downloadsPanel.getBounds().height - 2);
        assert.ok(!up('kept'));
    });

    it('losing the keyboard closes it, but not a page that takes it by loading', async ({ page, chrome, open, up }) => {
        const wc = await open('kept');
        await nap(320);
        page.emit('did-start-navigation', {}, 'https://a.example/next', false, true);
        page.focus();
        await nap(60);
        assert.ok(up('kept') && wc.isFocused(), 'a redirect is not you leaving');
        chrome.focus();
        await nap(60);
        assert.ok(!up('kept') && chrome.isFocused(), 'Ctrl+L is, and keeps the keyboard');
    });

    it('one about the page closes when the page goes', async ({ page, open, up }) => {
        await open('about');
        page.emit('did-start-navigation', {}, 'https://a.example/#part', true, true);
        page.emit('did-start-navigation', {}, 'https://ads.example/', false, false);
        assert.ok(up('about'), 'not for a frame or a jump within it');
        page.emit('did-start-navigation', {}, 'https://b.example/', false, true);
        assert.ok(!up('about'));
    });

    it('opening one closes the others, except an offer waiting for its answer', async ({ open, up }) => {
        await open('offer');
        await open('kept');
        await open('fresh');
        assert.deepStrictEqual([up('offer'), up('kept'), up('fresh')], [true, false, true]);
    });

    it('one that comes by itself leaves the keyboard, and a press you made too soon to see it', async ({ windowRecord, page, chrome, open, up }) => {
        const opening = kinds.offer.open(windowRecord);
        windowRecord.passwordPrompt.webContents.focus(); // The engine does this as the view is made
        await nap(5);
        assert.ok(page.isFocused());
        windowRecord.passwordPrompt.webContents.emit('did-finish-load');
        await opening;
        assert.ok(page.isFocused());
        page.press();
        assert.ok(up('offer'), 'you had not seen it');
        await nap(260);
        chrome.press(400, 60);
        popups.dismissAll(windowRecord, { blur: true });
        assert.ok(up('offer'), 'the toolbar and another app are no answer');
        page.press();
        assert.ok(!up('offer'));
        assert.ok((await open('ask')).isFocused(), 'unless it is a question to you');
    });

    it('one whose page crashed is made again', async ({ windowRecord, page, open, up }) => {
        const first = await open('kept');
        first.crashed = true;
        first.emit('render-process-gone', {}, { reason: 'crashed' });
        assert.ok(!up('kept') && !windowRecord.downloadsPanel && page.isFocused());
        assert.notStrictEqual(await open('kept'), first);
    });

    it('a list keeps its corner as it grows, and slides up only at the window\'s end', async ({ windowRecord, open }) => {
        await open('kept', { anchor: { left: 100, right: 180, top: 600, bottom: 620 }, height: 100 });
        const at = windowRecord.downloadsPanel.getBounds();
        kinds.kept.resize(windowRecord, { height: 140, stay: true });
        assert.deepStrictEqual([windowRecord.downloadsPanel.getBounds().x, windowRecord.downloadsPanel.getBounds().y], [at.x, at.y]);
        kinds.kept.resize(windowRecord, { height: 400, stay: true });
        assert.ok(windowRecord.downloadsPanel.getBounds().y < at.y);
        assert.strictEqual(kinds.kept.resize(windowRecord, { height: NaN }), false);
    });

    it('a site\'s request waits when pressed away, and is refused when its page goes', async ({ windowRecord, page, chrome }) => {
        const chips = () => chrome.sent.filter(([c]) => c === 'perm-chip').map(([, d]) => d.state);
        const ask = async () => {
            let answer = null;
            permissions.request(page, { origin: 'https://a.example', action: 'use your camera' }).then((a) => { answer = a; });
            await nap(5);
            if (windowRecord.permView.webContents.loads)
                windowRecord.permView.webContents.emit('did-finish-load');
            windowRecord.permView.webContents.loads = false;
            await nap(5);
            assert.ok(windowRecord.permView.webContents.isFocused());
            return () => answer;
        };
        const leave = () => page.emit('did-start-navigation', {}, 'https://b.example/', false, true);
        const refused = { allowed: false, remember: false, dismissed: true };
        const first = await ask();
        await nap(260);
        page.press();
        await nap(5);
        assert.deepStrictEqual([first(), windowRecord.permView.shown, page.isFocused()], [null, false, true], 'parked, not answered');
        leave();
        await nap(5);
        assert.deepStrictEqual(first(), refused);
        const second = await ask();
        leave();
        await nap(5);
        assert.deepStrictEqual([second(), windowRecord.permView.shown], [refused, false], 'while it is showing, too');
        assert.deepStrictEqual(chips(), ['pending', 'parked', 'clear', 'pending', 'clear']);
        assert.strictEqual(page.listenerCount('did-start-navigation'), 0);
    });

    it('the tab hover card never takes the keyboard, not even while it is made', async ({ windowRecord, page, chrome }) => {
        const load = Wc.prototype.loadFile;
        Wc.prototype.loadFile = function () { this.focus(); }; // as a page does when it starts to load
        try { hoverCard.show(windowRecord, { rect: BUTTON, active: true }); }
        finally { Wc.prototype.loadFile = load; }
        const card = windowRecord.hoverCard.webContents;
        assert.ok(card.isFocused());
        await nap(5);
        assert.ok(page.isFocused());
        chrome.focus();
        card.focus();
        await nap(5);
        assert.ok(chrome.isFocused(), 'back to whoever had it');
    });

    it('the first submenu of a session leaves the keyboard with its menu', async ({ windowRecord }) => {
        const on = {};
        ctxMenu.register({ on: (channel, fn) => { on[channel] = fn; }, handle: (channel, fn) => { on[channel] = fn; } }, { windowManager });
        const load = Wc.prototype.loadFile;
        Wc.prototype.loadFile = function () { this.focus(); setTimeout(() => this.emit('did-finish-load'), 1); };
        try {
            await on['ctxmenu:open']({ sender: windowRecord.window.webContents }, { rows: [] });
            const menu = windowRecord.ctxMenu.webContents;
            assert.ok(menu.isFocused());
            await on['ctxmenu:sub']({ sender: menu }, { level: 1, rows: [], rect: {} });
            assert.ok(windowRecord.ctxSubs[0] && menu.isFocused());
            windowRecord.ctxSubs[0].webContents.focus();
            await nap(5);
            assert.ok(menu.isFocused(), 'a press in it, too');
        }
        finally { Wc.prototype.loadFile = load; }
    });

    test('every panel has its place in the overlay list, and its files', () => {
        const fs = require('fs');
        const registry = fs.readFileSync(path.join(root, 'features/overlay-registry.js'), 'utf8');
        const files = [...fs.readdirSync(path.join(root, 'ipc'), { recursive: true }).filter((f) => f.endsWith('.js')).map((f) => 'ipc/' + f), 'features/permission-ui.js'];
        const found = files.flatMap((f) => [...fs.readFileSync(path.join(root, f), 'utf8').matchAll(/definePanel\(\{([\s\S]*?)\n\}\)/g)].map((m) => m[1]));
        assert.strictEqual(found.length, 10);
        for (const src of found) {
            const of = (key) => new RegExp(`\\b${key}: '([^']+)'`).exec(src)?.[1];
            assert.ok(registry.includes(`windowRecord.${of('field')}`), of('field'));
            assert.ok(fs.existsSync(path.join(root, 'preload', of('preload'))) && fs.existsSync(path.join(root, of('page'))), of('name'));
        }
    });
};
