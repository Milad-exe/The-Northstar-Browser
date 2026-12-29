'use strict';
/** A page's own view: its ground, its cursor, zoom, focus, dialogs, notices. */
module.exports = ({ test, assert, root, path, fs }) => {
    // ── A page view's ground ─────────────────────────────────────────────────────
    // White before the first paint is a white flash on a dark theme.
    const pageGround = require(path.join(root, 'features/tabs/page-ground'));
    function groundTab() {
        const wc = new (require('events'))();
        wc.ipc = new (require('events'))();
        wc.isDestroyed = () => false;
        wc.isLoading = () => false;
        return { webContents: wc, color: null, getVisible: () => true, setBackgroundColor(c) { this.color = c; } };
    }

    test('a web page gets its white ground at its first paint, not before', () => {
        const t = groundTab();
        pageGround.apply(t, false);
        assert.strictEqual(t.color, pageGround.CLEAR, 'nothing painted yet');
        pageGround.apply(t, false); // did-navigate: committed, still unpainted
        assert.strictEqual(t.color, pageGround.CLEAR);
        t.webContents.ipc.emit('page:painted');
        assert.strictEqual(t.color, pageGround.WHITE);
        pageGround.apply(t, false);
        assert.strictEqual(t.color, pageGround.WHITE, 'a later navigation keeps it');
        pageGround.reset(t);
        assert.strictEqual(t.color, pageGround.CLEAR, 'a discarded renderer starts over');
        t.webContents.ipc.emit('page:painted');
        assert.strictEqual(t.color, pageGround.WHITE);
    });

    test('an internal page stays clear whatever paints', () => {
        const t = groundTab();
        pageGround.apply(t, false);
        pageGround.apply(t, true);
        t.webContents.ipc.emit('page:painted');
        assert.strictEqual(t.color, pageGround.CLEAR);
    });

    // ── The arrow cursor ─────────────────────────────────────────────────────────
    // The hand means "a link". The browser's own controls keep the arrow, as native
    // ones do; only the rows that ARE links (history, new-tab page) take the hand.
    test('browser controls keep the arrow cursor', () => {
        const dirs = fs.readdirSync(path.join(root, 'renderer'), { withFileTypes: true }).filter(d => d.isDirectory() && d.name !== 'NewTab');
        const files = dirs.flatMap(d => fs.readdirSync(path.join(root, 'renderer', d.name)).filter(f => f.endsWith('.css')).map(f => `renderer/${d.name}/${f}`));
        const LINKS = { 'renderer/styles/page.css': 1, 'renderer/styles/ui.css': 1 }; // .list-row; the .cursor-pointer utility
        for (const f of files) {
            const css = fs.readFileSync(path.join(root, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
            const n = (css.match(/cursor:\s*pointer/g) || []).length;
            assert.ok(n <= (LINKS[f] || 0), `${f}: ${n} hand cursors — use cursor: default`);
        }
    });

    // ── CEF parity: zoom steps, focus hand-back, page dialogs, notifications ─────
    {
        const zoomMod = require(path.join(root, 'features/zoom'));
        test('zoom steps walk the preset factors', () => {
            assert.deepStrictEqual(zoomMod.ZOOM_FACTORS, [0.25, 0.33, 0.5, 0.67, 0.75, 0.8, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2, 2.5, 3, 4, 5]);
            assert.strictEqual(zoomMod.stepFactor(1, 'in'), 1.1);
            assert.strictEqual(zoomMod.stepFactor(1, 'out'), 0.9);
            assert.strictEqual(zoomMod.stepFactor(1.09, 'in'), 1.1, 'an old ±0.5 level snaps to the next preset');
            assert.strictEqual(zoomMod.stepFactor(5, 'in'), 5, 'stops at 500%');
            assert.strictEqual(zoomMod.stepFactor(0.25, 'out'), 0.25, 'stops at 25%');
            assert.strictEqual(zoomMod.stepFactor(1.5, 'reset'), 1);
            const lvl = zoomMod.stepLevel(0, 'in');
            assert.ok(Math.abs(Math.pow(1.2, lvl) - 1.1) < 1e-9, 'levels convert back to the factor');
            assert.strictEqual(zoomMod.stepLevel(lvl, 'out'), 0, '100% is level 0 exactly');
            // Walking in and out lands on every preset in turn.
            let l = zoomMod.stepLevel(-100, 'out');
            const seen = [];
            for (let i = 0; i < 20; i++) { seen.push(Math.round(Math.pow(1.2, l) * 100)); l = zoomMod.stepLevel(l, 'in'); }
            assert.deepStrictEqual([...new Set(seen)], [25, 33, 50, 67, 75, 80, 90, 100, 110, 125, 150, 175, 200, 250, 300, 400, 500]);
        });

        const fr = require(path.join(root, 'features/focus-return'));
        test('focus hand-back goes to whoever had the keyboard before the panel', () => {
            const stamps = new Map();
            const stampOf = (id) => stamps.get(id);
            const C = [{ kind: 'chrome', id: 1 }, { kind: 'panel', id: 2 }, { kind: 'page', id: 3 }, { kind: 'page', id: 4 }];
            // Typed in the address field (chrome), then the menu (9) took it.
            stamps.set(3, 1); stamps.set(1, 2); stamps.set(9, 3);
            assert.strictEqual(fr.pickReturn(stampOf, 9, C).kind, 'chrome');
            // The page had it, the panel took it.
            stamps.clear(); stamps.set(1, 1); stamps.set(3, 2); stamps.set(9, 3);
            assert.strictEqual(fr.pickReturn(stampOf, 9, C).kind, 'page');
            // Another panel still showing had it.
            stamps.clear(); stamps.set(3, 1); stamps.set(2, 2); stamps.set(9, 3);
            assert.strictEqual(fr.pickReturn(stampOf, 9, C).id, 2);
            // A click on the page closed the panel: it already has the keyboard.
            stamps.clear(); stamps.set(9, 1); stamps.set(4, 2);
            assert.strictEqual(fr.pickReturn(stampOf, 9, C), null);
            // The panel never had the keyboard: nothing to hand back.
            stamps.clear(); stamps.set(1, 1);
            assert.strictEqual(fr.pickReturn(stampOf, 9, C), null);
            // Nothing else ever had it: the page.
            stamps.clear(); stamps.set(9, 1);
            assert.strictEqual(fr.pickReturn(stampOf, 9, C).kind, 'page');
        });

        const pd = require(path.join(root, 'features/page-dialogs'));
        test('page dialogs: the active tab\'s oldest waiting dialog shows', () => {
            const list = [{ id: 1, wcId: 10 }, { id: 2, wcId: 11 }, { id: 3, wcId: 10 }];
            assert.strictEqual(pd.oldestFor(list, 10).id, 1);
            assert.strictEqual(pd.oldestFor(list, 11).id, 2);
            assert.strictEqual(pd.oldestFor(list, 12), null);
            assert.strictEqual(pd.oldestFor(list, null), null);
            assert.strictEqual(pd.asker('https://example.com:8443'), 'example.com:8443');
            assert.strictEqual(pd.asker('file:///x/index.html'), 'Northstar');
        });
        test('sign-in card: origin or proxy, realm, privacy note, saved login', () => {
            const saved = { username: 'ann', password: 'pw' };
            const site = pd.signinData({ url: 'http://intranet.test/a', isProxy: false, host: 'intranet.test', port: 80, realm: 'Staff' }, saved, false);
            assert.deepStrictEqual(site, { kind: 'signin', host: 'http://intranet.test', proxy: false, realm: 'Staff', secure: false, username: 'ann', password: 'pw' });
            const tls = pd.signinData({ url: 'https://a.test/', isProxy: false, host: 'a.test', port: 443, realm: '' }, null, false);
            assert.strictEqual(tls.secure, true);
            const priv = pd.signinData({ url: 'https://a.test/', isProxy: false, host: 'a.test', port: 443 }, saved, true);
            assert.strictEqual(priv.username, '', 'never filled in a private tab');
            const proxy = pd.signinData({ url: 'https://a.test/', isProxy: true, host: 'proxy.lan', port: 3128 }, saved, false);
            assert.deepStrictEqual([proxy.host, proxy.proxy, proxy.secure, proxy.username], ['proxy.lan:3128', true, false, '']);
        });

        const pn = require(path.join(root, 'features/page-notify'));
        test('notifications name the site and escape what the page sent', () => {
            assert.strictEqual(pn.siteOf('https://www.example.com'), 'example.com');
            assert.strictEqual(pn.siteOf('nonsense'), 'this page');
            const x = pn.toastXml({ title: 'a<b', body: 'x & y', site: 'example.com', image: 'C:/t/i.png', silent: true, long: false });
            assert.ok(x.includes('<text>a&lt;b</text>') && x.includes('<text>x &amp; y</text>'));
            assert.ok(x.includes('<text placement="attribution">example.com</text>'));
            assert.ok(x.includes('src="file:///C:/t/i.png"') && x.includes('<audio silent="true"/>'));
        });
    }
};
