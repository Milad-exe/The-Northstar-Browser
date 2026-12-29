'use strict';
/**
 * Persistence and settings (Workstream B): the settings file, the settings-set
 * side effects, and every small JSON store (site permissions, passwords,
 * containers, profiles, favicons).
 *
 * Every test runs against a throwaway userData directory under the OS temp dir
 * and a stand-in for features/encryption.js (same blob shape, reversible, no
 * key file), so nothing here reads or writes a real profile or key. Fixtures
 * are written in the format each store uses on disk today.
 */
const os = require('os');

// ── Test plumbing ────────────────────────────────────────────────────────────

/** Reversible stand-in for features/encryption.js with the real blob shape. */
const fakeEncryption = {
    encrypt: (s) => JSON.stringify({ v: 1, iv: 'iv', tag: 'tag', data: Buffer.from(s, 'utf8').toString('base64') }),
    decrypt: (s) => {
        const blob = JSON.parse(s);
        if (blob.tag !== 'tag')
            throw new Error('auth tag mismatch');
        return Buffer.from(blob.data, 'base64').toString('utf8');
    },
    isEncrypted: (s) => {
        try { const o = JSON.parse(s); return !!(o && o.v === 1 && o.iv && o.tag && typeof o.data === 'string'); }
        catch { return false; }
    },
    keyProtection: () => 'file',
    upgradeProtection: () => { },
};

module.exports = ({ test, assert, root, path, fs, electronStub }) => {
    const resolve = (rel) => require.resolve(path.join(root, rel));

    /**
     * Require `target` with `stubs` standing in for some of its dependencies.
     * The target and every module in `fresh` load anew (so module-level state
     * starts empty) and the require cache is put back afterwards, so no other
     * test sees a stub or a second copy.
     */
    function isolatedRequire(target, { stubs = {}, fresh = [] } = {}) {
        const saved = new Map();
        const remember = (id) => { if (!saved.has(id)) saved.set(id, require.cache[id]); };
        for (const [rel, exports] of Object.entries(stubs)) {
            const id = resolve(rel);
            remember(id);
            require.cache[id] = { id, filename: id, loaded: true, exports };
        }
        for (const rel of [target, ...fresh]) {
            let id;
            try { id = resolve(rel); }
            catch { continue; } // a module that does not exist (yet) has nothing to reset
            remember(id);
            delete require.cache[id];
        }
        try { return require(resolve(target)); }
        finally {
            for (const [id, entry] of saved) {
                if (entry) require.cache[id] = entry;
                else delete require.cache[id];
            }
        }
    }

    /** A fresh userData directory, and `fn` run with the Electron stub pointed
     *  at it. App event listeners registered meanwhile are captured, so a test
     *  can fire 'before-quit' itself. */
    function withUserData(fn) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-persist-test-'));
        const appEvents = {};
        const fire = (ev) => (appEvents[ev] || []).forEach((h) => h());
        const savedGetPath = electronStub.app.getPath;
        const savedOn = electronStub.app.on;
        electronStub.app.getPath = () => dir;
        electronStub.app.on = (ev, h) => { (appEvents[ev] = appEvents[ev] || []).push(h); };
        const cleanup = () => {
            electronStub.app.getPath = savedGetPath;
            electronStub.app.on = savedOn;
        };
        try {
            const result = fn({ dir, fire });
            if (result && typeof result.then === 'function')
                return result.finally(cleanup);
            cleanup();
            return result;
        }
        catch (err) { cleanup(); throw err; }
    }

    /* Async tests here swap process-wide stubs (userData path, app events,
       fs.writeFileSync) across awaits, so they run one after another. */
    let serialChain = Promise.resolve();
    const serialTest = (name, fn) => test(name, () => (serialChain = serialChain.then(fn, fn)));

    const STORE_DEPS = ['features/json-store'];
    const loadPersistence = () => isolatedRequire('features/persistence', {
        stubs: { 'features/encryption': fakeEncryption }, fresh: STORE_DEPS,
    });
    const loadStore = (rel, extraStubs = {}) => isolatedRequire(rel, {
        stubs: { 'features/encryption': fakeEncryption, ...extraStubs }, fresh: STORE_DEPS,
    });
    const settingsFile = (dir) => path.join(dir, 'northstar', 'settings.json');
    const readSettings = (dir) => JSON.parse(fakeEncryption.decrypt(fs.readFileSync(settingsFile(dir), 'utf8')));
    const writeFixture = (file, text) => {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, text);
    };

    // ── Settings (features/persistence.js) ───────────────────────────────────

    test('persistence: reads the current encrypted settings file and fills in defaults', () => withUserData(({ dir }) => {
        writeFixture(settingsFile(dir), fakeEncryption.encrypt(JSON.stringify({ theme: 'halo', sidebarWidth: 300 }, null, 2)));
        const p = new (loadPersistence())();
        assert.strictEqual(p._loadFailed, false);
        assert.strictEqual(p.get('sidebarWidth'), 300);
        assert.strictEqual(p.get('theme'), 'halo');
        assert.strictEqual(p.get('tabBarSide'), 'top', 'missing keys come from DEFAULTS');
    }));

    test('persistence: a legacy plaintext settings file still loads', () => withUserData(({ dir }) => {
        writeFixture(settingsFile(dir), JSON.stringify({ searchEngine: 'bing' }, null, 2));
        const p = new (loadPersistence())();
        assert.strictEqual(p.get('searchEngine'), 'bing');
    }));

    test('persistence: set() drops keys that are not in DEFAULTS (invariant 1)', () => withUserData(({ dir, fire }) => {
        const p = new (loadPersistence())();
        p.set('noSuchSetting', 42);
        p.set('sidebarWidth', 280);
        fire('before-quit');
        assert.strictEqual(p.get('noSuchSetting'), undefined);
        const onDisk = readSettings(dir);
        assert.ok(!('noSuchSetting' in onDisk), 'an undeclared key never reaches the file');
        assert.strictEqual(onDisk.sidebarWidth, 280);
    }));

    test('persistence: the file is encrypt(JSON.stringify(settings, null, 2))', () => withUserData(({ dir, fire }) => {
        const p = new (loadPersistence())();
        p.set('theme', 'halo-light');
        fire('before-quit');
        const raw = fs.readFileSync(settingsFile(dir), 'utf8');
        assert.strictEqual(raw, fakeEncryption.encrypt(JSON.stringify(p.getAll(), null, 2)));
    }));

    test('persistence: an unreadable settings file is never overwritten (_loadFailed)', () => withUserData(({ dir, fire }) => {
        const unreadable = JSON.stringify({ v: 1, iv: 'iv', tag: 'WRONG', data: 'AAAA' });
        writeFixture(settingsFile(dir), unreadable);
        const p = new (loadPersistence())();
        assert.strictEqual(p._loadFailed, true);
        assert.strictEqual(p.get('theme'), 'default', 'defaults in memory');
        p.set('theme', 'halo');
        p.setPersistMode(true);
        fire('before-quit');
        p.flushStateSync();
        assert.strictEqual(fs.readFileSync(settingsFile(dir), 'utf8'), unreadable, 'the real file is untouched');
    }));

    test('persistence: an EMPTY settings file (crash mid-write) does not stop saving', () => withUserData(({ dir, fire }) => {
        writeFixture(settingsFile(dir), '');
        const p = new (loadPersistence())();
        assert.strictEqual(p._loadFailed, false, 'damaged is not the same as locked');
        p.set('sidebarWidth', 290);
        fire('before-quit');
        assert.strictEqual(readSettings(dir).sidebarWidth, 290, 'the change reached the disk');
        const p2 = new (loadPersistence())();
        assert.strictEqual(p2.get('sidebarWidth'), 290, 'and survives a restart');
        assert.ok(fs.readdirSync(path.dirname(settingsFile(dir))).some((f) => f.startsWith('settings.json.corrupt-')), 'the damaged file is set aside');
    }));

    test('persistence: a cut-short settings file falls back to its backup', () => withUserData(({ dir, fire }) => {
        const p = new (loadPersistence())();
        p.set('sidebarWidth', 301);
        fire('before-quit');
        p.set('sidebarWidth', 302);
        fire('before-quit');
        assert.strictEqual(JSON.parse(fakeEncryption.decrypt(fs.readFileSync(settingsFile(dir) + '.bak', 'utf8'))).sidebarWidth, 301, 'the replaced copy is kept as .bak');
        fs.writeFileSync(settingsFile(dir), '{"v":1,"iv":"iv","ta');
        const p2 = new (loadPersistence())();
        assert.strictEqual(p2.get('sidebarWidth'), 301);
        assert.strictEqual(p2._loadFailed, false);
    }));

    test('persistence: writes leave no temp files behind', () => withUserData(({ dir, fire }) => {
        const p = new (loadPersistence())();
        p.set('sidebarWidth', 280);
        fire('before-quit');
        p.saveStateSync({ v: 2, windows: [{ tabs: [{ url: 'https://a.test/' }], activeIndex: 0 }], tabs: [], activeIndex: 0 });
        assert.deepStrictEqual(fs.readdirSync(path.dirname(settingsFile(dir))).filter((f) => f.endsWith('.tmp')), []);
    }));

    test('persistence: a damaged session file restores from its backup', () => withUserData(({ dir }) => {
        const p = new (loadPersistence())();
        const win = (u) => ({ v: 2, windows: [{ tabs: [{ url: u }], activeIndex: 0 }], tabs: [{ url: u }], activeIndex: 0 });
        p.saveStateSync(win('https://first.test/'));
        p.saveStateSync(win('https://second.test/'));
        fs.writeFileSync(path.join(dir, 'northstar', 'tabs-state.json'), '');
        const p2 = new (loadPersistence())();
        assert.deepStrictEqual(p2.loadAllWindowStates().map((w) => w.tabs[0].url), ['https://first.test/']);
    }));

    test('persistence: getAll() hands out a copy', () => withUserData(() => {
        const p = new (loadPersistence())();
        const all = p.getAll();
        all.theme = 'mutated';
        all.extra = true;
        assert.strictEqual(p.get('theme'), 'default');
        assert.strictEqual(p.get('extra'), undefined);
    }));

    test('persistence: a pending settings write is flushed on quit', () => withUserData(({ dir, fire }) => {
        const p = new (loadPersistence())();
        p.set('sidebarWidth', 312);
        fire('before-quit');
        assert.strictEqual(readSettings(dir).sidebarWidth, 312);
    }));

    test('persistence: the session-state flush also writes pending settings', () => withUserData(({ dir }) => {
        const p = new (loadPersistence())();
        p.set('sidebarWidth', 333);
        p.saveStateSync({ v: 2, windows: [], tabs: [], activeIndex: 0 });
        assert.strictEqual(readSettings(dir).sidebarWidth, 333);
    }));

    /** Count synchronous writes to one file while `fn` runs, then for `ticks`
     *  more turns of the event loop. */
    async function countWrites(file, fn, ticks = 3) {
        // Writes are atomic (temp file renamed over the target), so a write
        // to `file` is a rename onto it.
        const real = fs.renameSync;
        let writes = 0;
        fs.renameSync = function (from, target, ...rest) {
            if (path.resolve(String(target)) === path.resolve(file))
                writes++;
            return real.call(this, from, target, ...rest);
        };
        try {
            await fn();
            for (let i = 0; i < ticks; i++)
                await new Promise((r) => setImmediate(r));
        }
        finally { fs.renameSync = real; }
        return writes;
    }

    serialTest('persistence: window bounds + state saved together make one write', () => withUserData(async ({ dir }) => {
        const p = new (loadPersistence())();
        const bounds = { x: 10, y: 20, width: 800, height: 600 };
        const writes = await countWrites(settingsFile(dir), () => {
            // window-manager._persistWindowBounds: two set() calls in a row.
            p.set('windowBounds', bounds);
            p.set('windowState', { bounds, normalBounds: bounds, isMaximized: false, isFullScreen: false });
        });
        assert.strictEqual(writes, 1);
        assert.deepStrictEqual(readSettings(dir).windowBounds, bounds);
    }));

    serialTest('persistence: zoom steps in one turn coalesce; steps in separate turns write each', () => withUserData(async ({ dir }) => {
        const p = new (loadPersistence())();
        const sameTurn = await countWrites(settingsFile(dir), () => {
            for (let i = 1; i <= 5; i++) p.set('siteZoom', { 'https://a.test': i * 0.5 });
        });
        assert.strictEqual(sameTurn, 1);
        const separateTurns = await countWrites(settingsFile(dir), async () => {
            for (let i = 1; i <= 5; i++) {
                p.set('siteZoom', { 'https://a.test': -i * 0.5 });
                await new Promise((r) => setImmediate(r));
            }
        });
        assert.strictEqual(separateTurns, 5);
        assert.deepStrictEqual(readSettings(dir).siteZoom, { 'https://a.test': -2.5 });
    }));

    // ── settings-set side effects (ipc/settings.js) ──────────────────────────

    /** Register ipc/settings.js against stubs that record every side effect,
     *  in order, into one log. */
    function registerSettings() {
        const calls = [];
        const record = (entry) => calls.push(entry);
        const handlers = {};
        const ipcMain = {
            handle: (ch, fn) => { handlers[ch] = fn; },
            on: (ch, fn) => { handlers[ch] = fn; },
        };
        const store = {};
        const persistence = {
            _loadFailed: false,
            get: (k) => (k in store ? store[k] : ({ historyDays: 90, historyMaxEntries: 50000 })[k]),
            set: (k, v) => { record(`persist ${k}`); store[k] = v; },
        };
        const chrome = { send: (ch, v) => record(`chrome ${ch} ${JSON.stringify(v)}`) };
        const manager = {
            persistence,
            setTabBarSide: (v) => record(`windowManager.setTabBarSide ${v}`),
            clearHistoryEverywhere: async (since) => { record(`history everywhere since ${since}`); return true; },
            getAllWindows: () => [{ window: { webContents: chrome } }],
            getWindowByWebContents: () => ({ tabs: { saveStateDebounced: () => record('tabs.saveStateDebounced') } }),
        };
        const webContents = { getAllWebContents: () => [{ send: (ch, v) => record(`wc ${ch} ${JSON.stringify(v)}`) }] };
        const focusMode = { setShortformEnabled: (windowManager, on) => record(`focus.setShortformEnabled ${on}`) };
        const app = { getVersion: () => '1.0.0', relaunch: () => { }, quit: () => { } };
        const { register } = isolatedRequire('ipc/settings', {
            stubs: {
                'features/google-auth': { loginWithGoogle: async () => ({}) },
                'features/privacy': {
                    setConfig: (k, v) => record(`privacy.setConfig ${k} ${v}`),
                    getStats: () => ({}),
                },
                'features/search-engines': { all: () => [] },
                'features/i18n': { currentLocale: () => 'en', catalogue: () => ({}), locales: () => [], setLanguage: (id) => id },
                'features/history': { setRetention: (r) => record(`history.setRetention ${r.maxDays}/${r.maxEntries}`) },
                'features/zoom': { all: () => ({}) },
                'features/app-icon': {},
                'features/theme-runtime': { onAppearanceSet: (v) => record(`theme.onAppearanceSet ${JSON.stringify(v)}`) },
                'features/ipc-guard': { isTrustedInternalSender: (s) => !!s?.trusted },
                'features/spaces': { allSessions: () => ['default', 'work'].map((name) => ({
                    clearCache: async () => record(`${name} cache`),
                    clearStorageData: async ({ storages }) => record(`${name} ${storages[0]}`),
                    clearAuthCache: async () => record(`${name} auth`),
                })) },
                'features/gpu-pref': {
                    save: (on) => record(`gpu.save ${on}`), sync: () => { }, launchedWith: () => true,
                },
            },
            fresh: ['features/settings-bus'],
        });
        register(ipcMain, { windowManager: manager, webContents, nativeTheme: {}, app, focusMode });
        calls.length = 0; // startup seeding is not under test here
        const set = (key, value, sender = { trusted: true }) => {
            calls.length = 0;
            const ok = handlers['settings-set']({ sender }, key, value);
            return { ok, calls: [...calls] };
        };
        return { set, handlers, calls };
    }

    test('clear browsing data: every cookie jar, the history of every space, and only from Settings', async () => {
        const { handlers, calls } = registerSettings();
        const clear = (payload, trusted = true) => handlers['clear-browsing-data']({ sender: { trusted } }, payload);
        assert.deepStrictEqual(await clear({ range: 'all', types: { history: true, cookies: true, cache: true } }), { ok: true });
        assert.deepStrictEqual([...calls].sort(), ['default auth', 'default cache', 'default cookies', 'history everywhere since 0', 'work auth', 'work cache', 'work cookies']);
        calls.length = 0;
        assert.strictEqual((await clear({ range: 'all', types: { cookies: true } }, false)).ok, false);
        assert.deepStrictEqual(calls, []);
        assert.strictEqual(typeof loadStore('features/spaces').allSessions, 'function');
    });

    test('settings-set: each live setting runs its side effects after persisting, in order', () => {
        const { set } = registerSettings();
        const table = [
            ['appearance', { mode: 'dark' }, ['persist appearance', 'theme.onAppearanceSet {"mode":"dark"}']],
            ['tabBarSide', 'top', ['persist tabBarSide', 'windowManager.setTabBarSide top']],
            ['utilityBar', { downloads: false }, ['persist utilityBar', 'chrome utility-bar-changed {"downloads":false}']],
            ['searchSuggestions', 0, ['persist searchSuggestions', 'chrome search-suggestions-changed false']],
            ['persistAllTabs', true, ['persist persistAllTabs', 'tabs.saveStateDebounced']],
            ['hardwareAcceleration', false, ['persist hardwareAcceleration', 'gpu.save false']],
            ['hardwareAcceleration', undefined, ['persist hardwareAcceleration', 'gpu.save true']],
            ['blockShortform', 1, ['persist blockShortform', 'focus.setShortformEnabled true']],
            ['historyDays', 30, ['persist historyDays', 'history.setRetention 30/50000']],
            ['historyMaxEntries', 1000, ['persist historyMaxEntries', 'history.setRetention 30/1000']],
            ['adBlockEnabled', false, ['persist adBlockEnabled', 'privacy.setConfig adBlockEnabled false', 'wc adblock-set-enabled false']],
            ['blockThirdPartyCookies', false, ['persist blockThirdPartyCookies', 'privacy.setConfig blockThirdPartyCookies false']],
            ['httpsUpgrade', false, ['persist httpsUpgrade', 'privacy.setConfig httpsUpgrade false']],
            ['stripTrackingParams', false, ['persist stripTrackingParams', 'privacy.setConfig stripTrackingParams false']],
            ['privacySignals', false, ['persist privacySignals', 'privacy.setConfig privacySignals false']],
            ['trimReferrer', false, ['persist trimReferrer', 'privacy.setConfig trimReferrer false']],
            ['theme', 'halo', ['persist theme']],
        ];
        for (const [key, value, expected] of table) {
            const { ok, calls } = set(key, value);
            assert.strictEqual(ok, true, key);
            assert.deepStrictEqual(calls, expected, key);
        }
    });

    test('settings-set: an untrusted sender changes nothing', () => {
        const { set } = registerSettings();
        const { ok, calls } = set('adBlockEnabled', false, { trusted: false });
        assert.strictEqual(ok, false);
        assert.deepStrictEqual(calls, []);
    });

    test('settings: main does not handle focus-address-bar (only main→chrome)', () => {
        const { handlers } = registerSettings();
        assert.ok(!('focus-address-bar' in handlers));
    });

    // ── The bus and the store themselves ─────────────────────────────────────

    test('settings bus: handlers run in registration order, per key, and can be removed', () => {
        const bus = isolatedRequire('features/settings-bus');
        const seen = [];
        bus.onSetting('a', (v) => seen.push(`first ${v}`));
        const off = bus.onSetting(['a', 'b'], (v, { key }) => seen.push(`shared ${key} ${v}`));
        bus.onSetting('a', (v, { sender }) => seen.push(`third ${v} ${sender}`));
        bus.emit('a', 1, { sender: 'S' });
        bus.emit('b', 2);
        bus.emit('nobody', 3);
        off();
        bus.emit('a', 4);
        assert.deepStrictEqual(seen, ['first 1', 'shared a 1', 'third 1 S', 'shared b 2', 'first 4', 'third 4 undefined']);
    });

    serialTest('json store: missing → fallback; unreadable → fallback; writes coalesce; flushSync writes now', () => withUserData(async ({ dir, fire }) => {
        const { createJsonStore } = loadStore('features/json-store');
        const file = path.join(dir, 'sub', 'thing.json');
        let data = { n: 0 };
        const store = createJsonStore({ name: 'test', file: () => file, serialize: () => data, indent: 2 });
        assert.strictEqual(store.load('none'), 'none');
        writeFixture(file, '{ not json');
        assert.strictEqual(store.load('none'), 'none');
        const writes = await countWrites(file, () => {
            for (let i = 1; i <= 3; i++) { data = { n: i }; store.save(); }
        });
        assert.strictEqual(writes, 1);
        assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify({ n: 3 }, null, 2));
        const delayed = createJsonStore({ name: 'test', file: () => file, serialize: () => ({ late: true }), delayMs: 60000 });
        delayed.save();
        fire('before-quit');
        assert.deepStrictEqual(delayed.load(null), { late: true }, 'a debounced write is flushed on quit');
        const enc = createJsonStore({ name: 'test', file: () => path.join(dir, 'e.dat'), serialize: () => ({ s: 1 }), encrypted: true });
        enc.save();
        enc.flushSync();
        assert.strictEqual(fs.readFileSync(path.join(dir, 'e.dat'), 'utf8'), fakeEncryption.encrypt('{"s":1}'));
        assert.deepStrictEqual(enc.load(null), { s: 1 });
    }));

    // ── Site permissions (features/site-permissions.js) ──────────────────────

    test('site permissions: current encrypted file round-trips', () => withUserData(({ dir, fire }) => {
        const file = path.join(dir, 'site-permissions.dat');
        writeFixture(file, fakeEncryption.encrypt(JSON.stringify({
            perms: { 'https://a.test': { camera: 'allow' } }, sitesOff: { 'a.test': true },
        })));
        const perms = loadStore('features/site-permissions');
        assert.strictEqual(perms.state('https://a.test', 'camera'), 'allow');
        assert.strictEqual(perms.state('https://a.test', 'microphone'), 'ask');
        assert.strictEqual(perms.isProtectionOff('a.test'), true);
        perms.set('https://b.test', 'location', 'block');
        perms.setProtection('a.test', false);
        fire('before-quit');
        assert.strictEqual(fs.readFileSync(file, 'utf8'), fakeEncryption.encrypt(JSON.stringify({
            perms: { 'https://a.test': { camera: 'allow' }, 'https://b.test': { location: 'block' } }, sitesOff: {},
        })));
    }));

    test('site permissions: the original flat shape migrates', () => withUserData(({ dir }) => {
        writeFixture(path.join(dir, 'site-permissions.dat'),
            fakeEncryption.encrypt(JSON.stringify({ 'https://a.test': { notifications: 'block' } })));
        const perms = loadStore('features/site-permissions');
        assert.strictEqual(perms.state('https://a.test', 'notifications'), 'block');
        assert.strictEqual(perms.hasAnyProtectionOff(), false);
    }));

    // ── Passwords (features/password-store.js) ───────────────────────────────

    test('password store: current encrypted file round-trips', () => withUserData(({ dir, fire }) => {
        const file = path.join(dir, 'passwords.dat');
        writeFixture(file, fakeEncryption.encrypt(JSON.stringify({
            records: [{ id: 'r1', origin: 'https://a.test', username: 'ann', password: 'pw1', updatedAt: 1 }],
            never: ['https://never.test'],
        })));
        const pw = loadStore('features/password-store');
        assert.strictEqual(pw.getPassword('r1'), 'pw1');
        assert.strictEqual(pw.status('https://never.test', 'x', 'y'), 'never');
        assert.strictEqual(pw.status('https://a.test', 'ann', 'pw1'), 'exists');
        pw.upsert({ origin: 'https://a.test', username: 'ann', password: 'pw2' });
        pw.addNever('https://other.test');
        fire('before-quit');
        const raw = fs.readFileSync(file, 'utf8');
        assert.ok(fakeEncryption.isEncrypted(raw), 'still encrypted at rest');
        const onDisk = JSON.parse(fakeEncryption.decrypt(raw));
        assert.deepStrictEqual(Object.keys(onDisk), ['records', 'never']);
        assert.strictEqual(onDisk.records[0].password, 'pw2');
        assert.deepStrictEqual(onDisk.never, ['https://never.test', 'https://other.test']);
    }));

    // ── Containers (features/containers.js) ──────────────────────────────────

    const containerStubs = {
        'features/private-session': { setup: () => { } },
        'features/ad-blocker': { enableBlockingInSession: () => { } },
        'features/download-manager': { attach: () => { } },
    };

    test('containers: current plain JSON file round-trips, legacy `profile` becomes `space`', () => withUserData(({ dir, fire }) => {
        const file = path.join(dir, 'northstar', 'containers.json');
        writeFixture(file, JSON.stringify({
            nextId: 3,
            list: [{ id: '1', name: 'Site', color: '#e0894a', site: 'site.test' }, { id: '2', name: 'Work', color: '#4a9eff', site: null, profile: '2' }],
        }, null, 2));
        const containers = loadStore('features/containers', containerStubs);
        assert.strictEqual(containers.getContainer('2').space, '2');
        assert.ok(!('profile' in containers.getContainer('2')));
        containers.update('1', { name: 'Renamed' });
        fire('before-quit');
        assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify({
            nextId: 3,
            list: [{ id: '1', name: 'Renamed', color: '#e0894a', site: 'site.test' }, { id: '2', name: 'Work', color: '#4a9eff', site: null, space: '2' }],
        }, null, 2));
    }));

    test('containers: no file starts an empty registry', () => withUserData(() => {
        const containers = loadStore('features/containers', containerStubs);
        assert.deepStrictEqual(containers.list(), []);
    }));

    // ── Profiles / spaces (features/spaces.js) ─────────────────────────────

    test('profiles: current plain JSON file round-trips, legacy essential `container` becomes `profile`', () => withUserData(({ dir, fire }) => {
        const file = path.join(dir, 'northstar', 'profiles.json');
        const personal = { id: '1', name: 'Personal', color: '#e0894a', emoji: '🏠', essentials: [], container: 'default' };
        writeFixture(file, JSON.stringify({
            nextId: 2, list: [personal], essentials: [{ url: 'https://mail.test/', title: 'Mail', container: '7' }],
        }, null, 2));
        const profiles = loadStore('features/spaces', containerStubs);
        assert.deepStrictEqual(profiles.list().map((p) => p.name), ['Personal']);
        profiles.rename('1', 'Home');
        fire('before-quit');
        assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify({
            nextId: 2, list: [{ ...personal, name: 'Home' }], essentials: [{ url: 'https://mail.test/', title: 'Mail', profile: '7' }],
        }, null, 2));
    }));

    test('profiles: a fresh profile writes the default Personal space', () => withUserData(({ dir, fire }) => {
        const profiles = loadStore('features/spaces', containerStubs);
        assert.deepStrictEqual(profiles.list().map((p) => [p.id, p.name, p.container]), [['1', 'Personal', 'default']]);
        fire('before-quit');
        const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'northstar', 'profiles.json'), 'utf8'));
        assert.strictEqual(onDisk.nextId, 2);
        assert.strictEqual(onDisk.list[0].name, 'Personal');
    }));

    // ── Favicons (features/favicon-store.js) ─────────────────────────────────

    /** An electron `net` stand-in that answers every request with a tiny PNG. */
    function fakeNet() {
        const { EventEmitter } = require('events');
        return {
            request: () => {
                const req = new EventEmitter();
                req.abort = () => { };
                req.end = () => setImmediate(() => {
                    const res = new EventEmitter();
                    res.statusCode = 200;
                    res.headers = { 'content-type': 'image/png' };
                    req.emit('response', res);
                    res.emit('data', Buffer.from([1, 2, 3]));
                    res.emit('end');
                });
                return req;
            },
        };
    }

    serialTest('favicons: current plain JSON file round-trips and a new icon is flushed on quit', () => withUserData(async ({ dir, fire }) => {
        const file = path.join(dir, 'northstar', 'favicons.json');
        writeFixture(file, JSON.stringify({ 'example.com': 'data:image/png;base64,AAAA' }));
        const savedNet = electronStub.net;
        electronStub.net = fakeNet();
        let favicons;
        try { favicons = loadStore('features/favicon-store'); }
        finally { electronStub.net = savedNet; }
        assert.strictEqual(favicons.getForHost('www.example.com'), 'data:image/png;base64,AAAA');
        await favicons.remember('https://new.test/page', 'https://new.test/icon.png');
        fire('before-quit');
        assert.strictEqual(fs.readFileSync(file, 'utf8'), JSON.stringify({
            'example.com': 'data:image/png;base64,AAAA', 'new.test': 'data:image/png;base64,AQID',
        }));
    }));
};
