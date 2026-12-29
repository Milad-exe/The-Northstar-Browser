'use strict';
// Tabs back after an unexpected close (features/session-recovery.js), and what a
// native crash leaves in the log (features/crash-notes.js).
const os = require('os');

module.exports = ({ test, assert, root, path, fs }) => {
    const id = require.resolve(path.join(root, 'features/session-recovery'));
    const encId = require.resolve(path.join(root, 'features/encryption'));
    const closed = require(path.join(root, 'features/recently-closed'));
    const crash = require(path.join(root, 'features/crash-notes'));

    /** A launch: a fresh copy of the module on `userData`. */
    function launch(userData) {
        const savedEnc = require.cache[encId], saved = require.cache[id];
        const flip = (s) => Buffer.from(s, 'utf8').toString('base64');
        const exports = { encrypt: flip, decrypt: (s) => Buffer.from(s, 'base64').toString('utf8') };
        delete require.cache[id];
        const sut = require(id);
        if (saved) require.cache[id] = saved; else delete require.cache[id];
        const on = {};
        const app = { getPath: () => userData, getVersion: () => '9.9.9', on: (n, fn) => { on[n] = fn; } };
        const withEnc = async (fn) => {
            require.cache[encId] = { id: encId, filename: encId, loaded: true, exports };
            try { return await fn(); }
            finally { if (savedEnc) require.cache[encId] = savedEnc; else delete require.cache[encId]; }
        };
        return { sut, withEnc, quit: () => on['will-quit'](), crashed: sut.start(app, { enabled: true }) };
    }
    const until = async (cond) => { for (let i = 0; i < 100 && !cond(); i++) await new Promise(r => setTimeout(r, 10)); };
    const tab = (url, extra = {}) => ({ url, title: url, pinned: false, ...extra });
    const windowRecord = (o = {}) => ({ tabs: { isPrivateWindow: false }, window: { isDestroyed: () => false }, ...o });
    const profile = () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-recovery-'));
        return { dir, files: () => fs.readdirSync(path.join(dir, 'northstar')).sort(), copy: path.join(dir, 'northstar', 'session-recovery.json') };
    };
    const session = { tabs: [tab('home'), tab('https://a.example'), tab('https://pin.example', { pinned: true }), tab('https://b.example')], activeIndex: 3 };

    test('session recovery: a normal close leaves nothing behind and offers nothing', async () => {
        const p = profile();
        try {
            const one = launch(p.dir);
            assert.strictEqual(one.crashed, false);
            await one.withEnc(async () => { one.sut.record(1, session); await until(() => fs.existsSync(p.copy)); });
            one.quit();
            assert.deepStrictEqual(p.files(), []);
            const two = launch(p.dir);
            assert.strictEqual(two.crashed, false);
            assert.strictEqual(two.sut.countTabsToOffer(windowRecord()), 0);
        }
        finally { fs.rmSync(p.dir, { recursive: true, force: true }); }
    });

    test('session recovery: after a crash one window offers the tabs that were lost', async () => {
        const p = profile();
        try {
            const one = launch(p.dir);
            await one.withEnc(async () => { one.sut.record(1, session); await until(() => fs.existsSync(p.copy)); });
            assert.ok(!fs.readFileSync(p.copy, 'utf8').includes('a.example'), 'stored encrypted');
            const two = launch(p.dir); // no quit in between
            assert.strictEqual(two.crashed, true);
            await two.withEnc(async () => {
                const first = windowRecord();
                assert.strictEqual(two.sut.countTabsToOffer(windowRecord({ tabs: { isPrivateWindow: true } })), 0, 'never in a private window');
                assert.strictEqual(two.sut.countTabsToOffer(first), 2, 'not the blank tab or the pinned one');
                assert.strictEqual(two.sut.countTabsToOffer(windowRecord()), 0, 'one window asks');
                let got = null;
                two.sut.accept({ reopenLostWindows: (_wd, w) => { got = w; } }, first);
                assert.deepStrictEqual(got[0].tabs.map(t => t.url), ['https://a.example', 'https://b.example']);
                assert.strictEqual(got[0].activeIndex, 1, 'the tab you were on');
                assert.strictEqual(two.sut.countTabsToOffer(first), 0, 'answered once');
            });
            assert.deepStrictEqual(p.files(), ['session-running.json']);
        }
        finally { fs.rmSync(p.dir, { recursive: true, force: true }); }
    });

    test('session recovery: a second crash before you answer keeps both sessions; "Not now" goes to Recently closed', async () => {
        const p = profile();
        const before = closed._closedWindows.length;
        try {
            for (const url of ['https://one.example', 'https://two.example']) {
                const s = launch(p.dir);
                await s.withEnc(async () => { s.sut.record(1, { tabs: [tab(url)], activeIndex: 0 }); await until(() => fs.existsSync(p.copy)); });
                await new Promise(r => setTimeout(r, 5));
            }
            const last = launch(p.dir);
            await last.withEnc(async () => {
                assert.strictEqual(last.sut.countTabsToOffer(windowRecord()), 2);
                last.sut.decline();
            });
            const added = closed._closedWindows.splice(before);
            assert.deepStrictEqual(added.flatMap(w => w.tabs.map(t => t.url)).sort(), ['https://one.example', 'https://two.example']);
        }
        finally { closed._closedWindows.length = before; fs.rmSync(p.dir, { recursive: true, force: true }); }
    });

    test('session recovery: a crash while you are quitting is not an unexpected close', async () => {
        const p = profile();
        try {
            const s = launch(p.dir);
            await s.withEnc(async () => {
                s.sut.record(1, session);
                await until(() => fs.existsSync(p.copy));
                const was = fs.readFileSync(p.copy, 'utf8');
                s.sut.freeze();
                s.sut.record(1, null);
                await new Promise(r => setTimeout(r, 40));
                assert.strictEqual(fs.readFileSync(p.copy, 'utf8'), was, 'teardown does not rewrite it');
                const next = launch(p.dir); // the quit never finished
                assert.strictEqual(next.crashed, false);
                assert.strictEqual(next.sut.countTabsToOffer(windowRecord()), 0);
            });
        }
        finally { fs.rmSync(p.dir, { recursive: true, force: true }); }
    });

    /** The least of a crash file the reader looks at: one module, one exception. */
    function dump(code = 0xc0000005, more = {}) {
        const b = Buffer.alloc(8192);
        b.write('MDMP', 0, 'latin1');
        b.writeUInt32LE(3, 8); b.writeUInt32LE(32, 12);
        b.writeUInt32LE(4, 32); b.writeUInt32LE(100, 40);   // modules at 100
        b.writeUInt32LE(6, 44); b.writeUInt32LE(400, 52);   // exception at 400
        b.writeUInt32LE(1, 100);
        b.writeBigUInt64LE(0x7ff600000000n, 104); b.writeUInt32LE(0x10000, 112); b.writeUInt32LE(600, 124);
        const name = Buffer.from('C:\\Users\\someone\\Northstar.exe', 'utf16le');
        b.writeUInt32LE(name.length, 600); name.copy(b, 604);
        b.writeUInt32LE(code, 408); b.writeBigUInt64LE(0x7ff600001234n, 424);
        // The engine's labels at 800: one module, whose second label is the process type unless `more` says.
        b.writeUInt32LE(0x43500001, 56); b.writeUInt32LE(800, 64);
        b.writeUInt32LE(900, 848);
        b.writeUInt32LE(1, 900); b.writeUInt32LE(950, 912);
        b.writeUInt32LE(1000, 974);
        const labels = Object.entries({ url: 'https://secret.example/', process_type: 'renderer', ...more });
        b.writeUInt32LE(labels.length, 1000);
        const text = (at, s) => { b.writeUInt32LE(s.length, at); b.write(s, at + 4, 'latin1'); };
        labels.forEach(([k, v], i) => {
            const at = 1200 + i * 500, entry = 1004 + i * 12;
            b.writeUInt32LE(at, entry); b.writeUInt32LE(at + 40, entry + 8);
            text(at, k); text(at + 40, v);
        });
        return b;
    }
    test('crash notes: a crash says whose process it was, and never which site', () => {
        const about = (more) => crash.parse(dump(0x80000003, more)).about;
        const ext = 'abcdefghijklmnopabcdefghijklmnop';
        assert.strictEqual(about({}), '', 'no such label, nothing said');
        assert.strictEqual(about({
            process_type: 'browser',
            requested_site_info: `{ site_url: chrome-extension://${ext}/, sandboxed }`,
            'Bug40889283-process_lock': '{ https://secret.example/private?q=1 }',
        }), `wanted: extension ${ext}, sandboxed; process: website`);
        assert.strictEqual(about({ 'num-extensions': '1', 'extension-1': ext }), `extension ${ext}`);
        assert.strictEqual(about({ 'num-extensions': '2', 'extension-1': ext }), '', 'two share it: neither is named');
        assert.strictEqual(about({ 'num-extensions': '1', 'extension-1': 'secret.example' }), '');
        assert.strictEqual(about({ requested_site_info: 'secret.example' }), 'wanted: unknown');
    });

    test('crash notes: a crash file becomes a code and an address, with no path in it, and is deleted', async () => {
        const site = crash.parse(dump());
        assert.strictEqual(site.code, '0xc0000005');
        assert.strictEqual(site.at, 'Northstar.exe+0x1234');
        assert.strictEqual(site.process, 'renderer');
        assert.ok(!JSON.stringify(site).includes('secret'), 'no other label is kept');
        assert.strictEqual(crash.parse(Buffer.from('not a crash file at all, but long enough')), null);
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-crash-'));
        try {
            fs.mkdirSync(path.join(dir, 'reports'));
            fs.writeFileSync(path.join(dir, 'reports', 'a.dmp'), dump());
            fs.writeFileSync(path.join(dir, 'reports', 'b.dmp'), 'cut short');
            crash._setDir(dir);
            const said = [], log = require(path.join(root, 'features/log')), error = log.error;
            // Other async tests are running too, and log their own.
            log.error = (...a) => { if (a[0] === 'crash') said.push(a[1]); };
            try {
                // Two passes at once, as when two pages go together: each file is told once.
                assert.deepStrictEqual(await Promise.all([crash.collect(), crash.collect()]), [2, 0]);
                assert.strictEqual(said.length, 2);
                assert.ok(said.some(s => s.startsWith('renderer process crashed at ')));
                // A page put to sleep leaves a file too, and is not a crash.
                fs.writeFileSync(path.join(dir, 'reports', 'c.dmp'), dump(0x0517a7ed));
                assert.strictEqual(await crash.collect(), 1);
                assert.strictEqual(said.length, 2);
            }
            finally { log.error = error; }
            assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'reports')), []);
        }
        finally { crash._setDir(null); fs.rmSync(dir, { recursive: true, force: true }); }
    });
};
