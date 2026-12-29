'use strict';
/** Extensions: permissions, signatures, rules, and how they stop. */
module.exports = ({ test, assert, root, path, fs, electronStub }) => {
    // ── Extension permissions: the APIs we add are gated on the manifest ─────────
    const extPerms = require(path.join(root, 'features/ext-permissions'));

    test('manifestHasPermission reads required permissions only', () => {
        const m = { permissions: ['history', 'storage'], optional_permissions: ['bookmarks'] };
        assert.strictEqual(extPerms.manifestHasPermission(m, 'history'), true);
        assert.strictEqual(extPerms.manifestHasPermission(m, 'bookmarks'), false, 'optional is not granted');
        assert.strictEqual(extPerms.manifestHasPermission(m, 'proxy'), false);
        assert.strictEqual(extPerms.manifestHasPermission(null, 'history'), false);
        assert.strictEqual(extPerms.manifestHasPermission({ permissions: 'history' }, 'history'), false, 'malformed list');
    });

    test('declarativeNetRequestWithHostAccess implies plain DNR, not feedback', () => {
        const m = { permissions: ['declarativeNetRequestWithHostAccess'] };
        assert.strictEqual(extPerms.manifestHasPermission(m, 'declarativeNetRequest'), true);
        assert.strictEqual(extPerms.manifestHasPermission(m, 'declarativeNetRequestFeedback'), false);
    });

    test('hasPermission / requirePermission check the caller\'s loaded manifest', () => {
        const theme = 'a'.repeat(32);
        const reader = 'b'.repeat(32);
        const exts = {
            [theme]: { id: theme, manifest: { theme: {} } },
            [reader]: { id: reader, manifest: { permissions: ['history'] } },
        };
        const session = { extensions: { getExtension: (id) => exts[id] || null } };
        assert.strictEqual(extPerms.hasPermission(reader, 'history', session), true);
        assert.strictEqual(extPerms.hasPermission(theme, 'history', session), false, 'a theme reads no history');
        assert.strictEqual(extPerms.hasPermission('c'.repeat(32), 'history', session), false, 'unknown extension');
        assert.throws(() => extPerms.requirePermission(theme, 'proxy', session), /'proxy' permission is required/);
        assert.doesNotThrow(() => extPerms.requirePermission(reader, 'history', session));
    });

    test('action-click grants are per extension and per tab', () => {
        const { EventEmitter } = require('events');
        const tab = Object.assign(new EventEmitter(), { id: 41, isDestroyed: () => false });
        const ext = 'd'.repeat(32);
        assert.strictEqual(extPerms.hasActionGrant(ext, 41), false);
        extPerms.grantActionClick(ext, tab);
        assert.strictEqual(extPerms.hasActionGrant(ext, 41), true);
        assert.strictEqual(extPerms.hasActionGrant(ext, 42), false, 'other tab');
        assert.strictEqual(extPerms.hasActionGrant('e'.repeat(32), 41), false, 'other extension');
        tab.emit('did-navigate');
        assert.strictEqual(extPerms.hasActionGrant(ext, 41), false, 'navigating away ends the grant');
    });

    // ── declarativeNetRequest: permission + redirect scheme guard ────────────────
    const dnr = require(path.join(root, 'features/dnr'));

    test('DNR redirects only to the web or the rule\'s own extension', () => {
        const id = 'f'.repeat(32);
        assert.strictEqual(dnr.isSafeRedirect('https://example.com/x', id), true);
        assert.strictEqual(dnr.isSafeRedirect('http://example.com/', id), true);
        assert.strictEqual(dnr.isSafeRedirect(`chrome-extension://${id}/blocked.html`, id), true);
        assert.strictEqual(dnr.isSafeRedirect(`chrome-extension://${'g'.repeat(32)}/x.html`, id), false, 'another extension');
        assert.strictEqual(dnr.isSafeRedirect('javascript:alert(1)', id), false);
        assert.strictEqual(dnr.isSafeRedirect('file:///C:/Windows/win.ini', id), false);
        assert.strictEqual(dnr.isSafeRedirect('data:text/html,<script>1</script>', id), false);
        assert.strictEqual(dnr.isSafeRedirect('not a url', id), false);
    });

    test('a DNR redirect rule to javascript: is refused at request time', () => {
        const id = 'h'.repeat(32);
        dnr.registerExtension({ id, name: 'redirector', path: require('os').tmpdir(),
            manifest: { permissions: ['declarativeNetRequest'], host_permissions: ['<all_urls>'] } });
        try {
            dnr.updateRules(id, { addRules: [
                { id: 1, priority: 1, action: { type: 'redirect', redirect: { url: 'javascript:alert(1)' } },
                    condition: { urlFilter: '||evil-target.test^', resourceTypes: ['main_frame'] } },
                { id: 2, priority: 1, action: { type: 'redirect', redirect: { url: 'https://safe.test/' } },
                    condition: { urlFilter: '||good-target.test^', resourceTypes: ['main_frame'] } },
            ] }, 'session');
            const req = (url) => dnr.onBeforeRequest({ url, resourceType: 'mainFrame', webContentsId: 7, method: 'GET' });
            assert.strictEqual(req('https://evil-target.test/'), null);
            assert.deepStrictEqual(req('https://good-target.test/'), { redirectURL: 'https://safe.test/' });
        }
        finally {
            dnr.unregisterExtension(id);
        }
    });

    test('an extension without the DNR permission gets no rules', () => {
        const id = 'i'.repeat(32);
        dnr.registerExtension({ id, name: 'theme', path: require('os').tmpdir(), manifest: { theme: {} } });
        assert.strictEqual(dnr.exts.has(id), false);
    });

    // ── .crx signatures decide the extension id ──────────────────────────────────
    const crxVerify = require(path.join(root, 'features/crx-verify'));

    function buildCrx3(zip, { keyPair, idKey = keyPair, tamper = false } = {}) {
        const crypto = require('crypto');
        const der = keyPair.publicKey.export({ type: 'spki', format: 'der' });
        const idDer = idKey.publicKey.export({ type: 'spki', format: 'der' });
        const crxIdBytes = crypto.createHash('sha256').update(idDer).digest().subarray(0, 16);
        const varint = (n) => { const out = []; while (n > 127) { out.push((n & 127) | 128); n >>>= 7; } out.push(n); return Buffer.from(out); };
        const field = (num, bytes) => Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes]);
        const signedHeaderData = field(1, crxIdBytes);
        const len = Buffer.alloc(4); len.writeUInt32LE(signedHeaderData.length);
        const sig = crypto.sign('sha256', Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), len, signedHeaderData, zip]), keyPair.privateKey);
        const header = Buffer.concat([field(2, Buffer.concat([field(1, der), field(2, sig)])), field(10000, signedHeaderData)]);
        const pre = Buffer.alloc(12);
        pre.write('Cr24', 0, 'latin1'); pre.writeUInt32LE(3, 4); pre.writeUInt32LE(header.length, 8);
        const body = Buffer.from(zip);
        if (tamper) body[0] ^= 0xff;
        return Buffer.concat([pre, header, body]);
    }

    test('a CRX3 verifies and its id is the signing key\'s', () => {
        const crypto = require('crypto');
        const kp = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        const zip = Buffer.from('PK\x03\x04 pretend zip payload', 'latin1');
        const v = crxVerify.verifyCrx(buildCrx3(zip, { keyPair: kp }));
        assert.strictEqual(v.signed, true);
        assert.strictEqual(v.id, crxVerify.idFromPublicKey(kp.publicKey.export({ type: 'spki', format: 'der' })));
        assert.match(v.id, /^[a-p]{32}$/);
        assert.throws(() => crxVerify.verifyCrx(buildCrx3(zip, { keyPair: kp, tamper: true })), /does not match/);
        const other = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
        assert.throws(() => crxVerify.verifyCrx(buildCrx3(zip, { keyPair: kp, idKey: other })), /not signed by the key/);
        assert.deepStrictEqual(crxVerify.verifyCrx(zip), { signed: false, zipOffset: 0 });
    });

    test('manifest.key cannot claim an id the .crx was not signed with', () => {
        const crypto = require('crypto');
        const kp = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
        const mine = kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        const theirs = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
            .publicKey.export({ type: 'spki', format: 'der' }).toString('base64');
        const verdict = { signed: true, id: crxVerify.idFromPublicKey(Buffer.from(mine, 'base64')), publicKey: mine };
        assert.throws(() => crxVerify.reconcileManifestKey({ key: theirs }, verdict), /different extension id/);
        assert.strictEqual(crxVerify.reconcileManifestKey({ key: mine }, verdict).changed, false);
        const filled = crxVerify.reconcileManifestKey({ name: 'x' }, verdict);
        assert.strictEqual(filled.manifest.key, mine, 'a missing key is pinned to the signed one');
        const unsigned = crxVerify.reconcileManifestKey({ key: theirs }, { signed: false });
        assert.strictEqual('key' in unsigned.manifest, false, 'an unsigned zip proves no id');
        assert.ok(unsigned.warning);
    });

    // ── chrome.proxy: an extension's proxy goes away with it ─────────────────────
    const extProxy = require(path.join(root, 'features/ext-proxy'));

    test('clearing an extension proxy restores the one beneath it, then the baseline', async () => {
        const calls = [];
        const session = { setProxy: async (c) => { calls.push(c); } };
        const a = 'j'.repeat(32);
        const b = 'k'.repeat(32);
        await extProxy.set(a, session, { value: { mode: 'direct' } });
        await extProxy.set(b, session, { value: { mode: 'fixed_servers', rules: { singleProxy: { host: 'p.test', port: 8080 } } } });
        assert.strictEqual(extProxy.get(a, session).levelOfControl, 'controlled_by_other_extensions');
        await extProxy.clear(b);
        assert.deepStrictEqual(calls[calls.length - 1], { proxyRules: 'direct://' }, 'a\'s proxy is back in force');
        await extProxy.clear(a, session);
        assert.deepStrictEqual(calls[calls.length - 1], extProxy.baselineConfig(), 'then the user\'s own');
        const n = calls.length;
        await extProxy.clear(a, session);
        assert.strictEqual(calls.length, n, 'clearing twice touches nothing');
    });

    // ── Install prompt wording ───────────────────────────────────────────────────
    test('the install prompt names what an extension can reach', () => {
        const { describePermissions } = require(path.join(root, 'features/extensions'));
        assert.deepStrictEqual(describePermissions({ theme: {} }), []);
        const lines = describePermissions({ permissions: ['history', 'proxy', 'storage'], host_permissions: ['<all_urls>'] });
        assert.strictEqual(lines[0], 'Read and change your data on every website');
        assert.ok(lines.includes('Read and change your browsing history'));
        assert.ok(lines.some(l => /traffic/.test(l)));
        const narrow = describePermissions({ content_scripts: [{ matches: ['https://mail.example.com/*'] }] });
        assert.deepStrictEqual(narrow, ['Read and change your data on mail.example.com']);
    });

    // ── Extension worker guard ───────────────────────────────────────────────────
    // The engine crashes when the app exits with an extension half loaded, or with
    // one of its messages in flight: the quit unloads them all first.
    test('extensions: quitting lets a load finish, unloads every extension, then exits once', async () => {
        const { on, exit } = electronStub.app;
        const guardPath = path.join(root, 'features/ext-worker-guard');
        const launch = (installed = []) => {
            const run = { exits: 0, held: 0, next: 0, finish: null, exts: [...installed], unheard: 0, running: {} };
            electronStub.app.on = (ev, fn) => { if (ev === 'will-quit') run.quit = () => fn({ preventDefault: () => { run.held++; } }); };
            electronStub.app.exit = () => { run.exits++; };
            delete require.cache[require.resolve(guardPath)];
            const session = {
                extensions: {
                    loadExtension: () => new Promise(r => { run.finish = () => { run.exts.push('aaa'); r({ id: 'aaa' }); }; }),
                    getAllExtensions: () => run.exts.map(id => ({ id })),
                    removeExtension: (id) => { run.exts = run.exts.filter(x => x !== id); },
                    removeAllListeners: (ev) => { if (ev === 'extension-unloaded') run.unheard++; },
                },
                serviceWorkers: { getAllRunning: () => run.running },
            };
            const { guardLoads } = require(guardPath);
            guardLoads(session);
            guardLoads(session); // each window's host asks again
            electronStub.app.on = on; // other async tests run in between
            run.load = () => { session.extensions.loadExtension('dir').then(() => { run.next++; }); };
            return run;
        };
        const settle = (ms = 0) => new Promise(r => setTimeout(r, ms));
        try {
            const none = launch();
            none.quit(); await settle();
            assert.deepStrictEqual([none.held, none.exits], [0, 0], 'no extensions: the quit goes straight through');

            const busy = launch();
            busy.load(); busy.quit(); await settle();
            assert.deepStrictEqual([busy.held, busy.exits], [1, 0], 'held while the load runs');
            busy.finish(); await settle(20);
            assert.deepStrictEqual([busy.held, busy.exits, busy.next], [1, 1, 0], 'then out, and the loader goes no further');
            assert.deepStrictEqual(busy.exts, [], 'the late one is unloaded too');

            const idle = launch(['bbb', 'ccc']);
            idle.load(); idle.finish(); await settle();
            assert.strictEqual(idle.next, 1, 'a normal load is untouched');
            idle.running = { 7: { scope: 'chrome-extension://bbb/' }, 8: { scope: 'https://site.example/' } };
            idle.quit(); await settle(60);
            assert.deepStrictEqual([idle.held, idle.exits, idle.exts.length], [1, 0, 0], 'unloaded, waiting for the worker to stop');
            assert.strictEqual(idle.unheard, 1, 'not reported as the user turning them off');
            idle.running = { 8: { scope: 'https://site.example/' } };
            await settle(60);
            assert.strictEqual(idle.exits, 1, 'a site\'s own worker does not hold it');
        }
        finally { electronStub.app.exit = exit; delete require.cache[require.resolve(guardPath)]; }
    });

    // An error out of a listener in a worker's preload ends the whole process.
    test('extensions: a listener that throws stays contained in the worker', () => {
        const src = fs.readFileSync(path.join(root, 'preload/ext-polyfill.js'), 'utf8');
        const start = (globals) => {
            const ipc = Object.assign(new (require('events'))(), { sent: [], send(...a) { this.sent.push(a); }, invoke: async () => {} });
            const own = ipc.emit;
            const electron = { ipcRenderer: ipc, contextBridge: { exposeInMainWorld() {}, executeInMainWorld() {} } };
            const errors = [];
            const ctx = require('vm').createContext({ console: { ...console, error: (e) => errors.push(e), warn() {} }, URL, ...globals });
            require('vm').runInContext(`(function (require, process) {${src}\n})`, ctx)(() => electron, { contextIsolated: true });
            return { ipc, errors, wrapped: ipc.emit !== own };
        };
        const { ipc, errors } = start({ location: { protocol: 'chrome-extension:' } });
        const got = [];
        ipc.on('crx-tabs.onUpdated', () => { throw new TypeError('boom https://private.example/'); });
        ipc.on('crx-tabs.onUpdated', (_e, id) => got.push(id));
        ipc.once('crx-tabs.onUpdated', () => got.push('once'));
        assert.strictEqual(ipc.emit('crx-tabs.onUpdated', {}, 4), true);
        ipc.emit('crx-tabs.onUpdated', {}, 5);
        assert.deepStrictEqual(got, [4, 'once', 5], 'the listeners after it still run, and once means once');
        assert.strictEqual(errors.length, 2, 'the extension\'s own console shows it');
        assert.deepStrictEqual({ ...ipc.sent[0][1] }, { channel: 'crx-tabs.onUpdated', name: 'TypeError' }, 'reported without its message');
        assert.strictEqual(ipc.emit('nobody'), false);
        assert.ok(!start({ location: { protocol: 'chrome-extension:' }, document: {} }).wrapped, 'an extension page is left alone');
        assert.ok(!start({ location: { protocol: 'https:' }, document: {} }).wrapped, 'so is a web page');
    });
};
