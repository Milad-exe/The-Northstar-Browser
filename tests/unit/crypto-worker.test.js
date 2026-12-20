'use strict';
// Encryption off the main thread (features/crypto-worker.js): the worker's
// output and encryption.js's are interchangeable, both ways, and small
// payloads stay on the synchronous path.
module.exports = ({ test, assert, root, path, fs, electronStub }) => {
    const os = require('os');
    test('crypto worker: big payloads round-trip with the main-thread format', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-cw-'));
        const saved = electronStub.app.getPath;
        electronStub.app.getPath = () => dir;
        try {
            const enc = require(path.join(root, 'features/encryption'));
            const cw = require(path.join(root, 'features/crypto-worker'));
            const big = JSON.stringify(Array.from({ length: 6000 }, (_, i) => ({ url: 'https://example.com/' + i, title: 'Ünïcode ✓ ' + i })));
            assert.ok(big.length > cw.MIN_ASYNC_BYTES);
            const a = await cw.encryptAsync(big);
            assert.ok(enc.isEncrypted(a));
            assert.strictEqual(enc.decrypt(a), big, 'worker → main thread');
            assert.strictEqual(await cw.decryptAsync(enc.encrypt(big)), big, 'main thread → worker');
            const small = '{"a":1}';
            assert.strictEqual(enc.decrypt(await cw.encryptAsync(small)), small);
            const tampered = JSON.parse(a); tampered.data = 'A' + tampered.data.slice(1);
            await assert.rejects(cw.decryptAsync(JSON.stringify(tampered)), 'a tampered blob is refused');
        }
        finally { electronStub.app.getPath = saved; }
    });
};
