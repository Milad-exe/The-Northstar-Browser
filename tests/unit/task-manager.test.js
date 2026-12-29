'use strict';
// Task manager rows (features/task-manager.js buildRows): one per process,
// named by what runs in it, heaviest first, asleep tabs last; only a tab's
// process can be ended.
module.exports = ({ test, assert, root, path }) => {
    const { buildRows } = require(path.join(root, 'features/task-manager'));
    const metric = (pid, type, kb, cpu = 0, extra = {}) => ({ pid, type, memory: { workingSetSize: kb }, cpu: { percentCPUUsage: cpu }, ...extra });

    test('task manager names each process by what runs in it', () => {
        const rows = buildRows(
            [metric(1, 'Browser', 200 * 1024), metric(2, 'GPU', 100 * 1024), metric(3, 'Tab', 300 * 1024, 12.34), metric(4, 'Tab', 50 * 1024), metric(5, 'Utility', 10 * 1024, 0, { name: 'Network Service' })],
            [{ pid: 3, kind: 'tab', title: 'Docs', url: 'https://d.com/' }, { pid: 4, kind: 'app' }],
            [{ title: 'Old', url: 'https://o.com/' }],
        );
        assert.deepStrictEqual(rows.map(r => r.kind), ['tab', 'browser', 'gpu', 'app', 'utility', 'slept']);
        assert.strictEqual(rows[0].title, 'Docs');
        assert.strictEqual(rows[0].mem, 300);
        assert.strictEqual(rows[0].cpu, 12.3);
        assert.strictEqual(rows[4].title, 'Network Service');
        assert.deepStrictEqual(rows.filter(r => r.canEnd).map(r => r.pid), [3], 'only tab processes end');
        assert.strictEqual(rows[5].pid, null);
    });

    test('task manager groups tabs that share a process and marks private ones', () => {
        const [r] = buildRows([metric(9, 'Tab', 1024)], [
            { pid: 9, kind: 'tab', title: 'A', url: 'https://a/' },
            { pid: 9, kind: 'tab', title: 'Private tab', url: '', private: true },
        ]);
        assert.strictEqual(r.tabs, 2);
        assert.strictEqual(r.title, 'A, Private tab');
        assert.strictEqual(r.private, true);
        assert.strictEqual(r.url, '', 'no single url for a shared process');
    });
};
