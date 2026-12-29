'use strict';
// Blocking rules (features/dnr.js) are read at launch but their patterns are
// compiled only when a request reaches them, and a ruleset whose file has not
// changed is not read again for each space that loads the same extension.
module.exports = ({ test, assert, path, root }) => {
    const fs = require('fs');
    const os = require('os');
    const dnr = require(path.join(root, 'features/dnr'));

    function blocker(id, filters) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ns-dnr-'));
        const file = path.join(dir, 'rules.json');
        const write = (list) => fs.writeFileSync(file, JSON.stringify(list.map((urlFilter, i) => ({
            id: i + 1, priority: 1, action: { type: 'block' }, condition: { urlFilter },
        }))));
        write(filters);
        const ext = { id, name: 'blocker', path: dir, manifest: {
            permissions: ['declarativeNetRequest'],
            declarative_net_request: { rule_resources: [{ id: 'main', enabled: true, path: 'rules.json' }] },
        } };
        const blocked = (url) => !!dnr.onBeforeRequest({ url, resourceType: 'script', webContentsId: 7, method: 'GET' })?.cancel;
        const rules = () => dnr.exts.get(id).staticSets.get('main').rules;
        return { ext, write, blocked, rules, done: () => { dnr.unregisterExtension(id); fs.rmSync(dir, { recursive: true, force: true }); } };
    }

    test('a blocking rule is compiled when a request first reaches it, and still blocks', () => {
        const b = blocker('j'.repeat(32), ['||ads.test^', '/bannerfarm/', '||other.test^']);
        try {
            dnr.registerExtension(b.ext);
            assert.ok(b.rules().every(r => r._regex === null), 'nothing compiled at launch');
            assert.strictEqual(b.blocked('https://cdn.ads.test/a.js'), true);
            assert.strictEqual(b.blocked('https://site.test/bannerfarm/a.js'), true);
            assert.strictEqual(b.blocked('https://notads.test/a.js'), false);
            assert.deepStrictEqual(b.rules().map(r => r._regex !== null), [true, true, false], 'only the rules that were needed');
        }
        finally { b.done(); }
    });

    test('registering the same extension again reuses its rules unless the file changed', () => {
        const b = blocker('k'.repeat(32), ['||ads.test^']);
        try {
            dnr.registerExtension(b.ext);
            const first = b.rules();
            dnr.registerExtension(b.ext);
            assert.strictEqual(b.rules(), first);
            assert.strictEqual(b.blocked('https://ads.test/a.js'), true);
            b.write(['||ads.test^', '||fresh.test^']);
            dnr.registerExtension(b.ext);
            assert.strictEqual(b.rules().length, 2);
            assert.strictEqual(b.blocked('https://fresh.test/a.js'), true);
        }
        finally { b.done(); }
    });
};
