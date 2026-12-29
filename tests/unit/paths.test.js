'use strict';
module.exports = ({ test, assert, root, path, fs }) => {
    const files = ['main.js', ...['features', 'ipc', 'preload']
        .flatMap((dir) => fs.readdirSync(path.join(root, dir), { recursive: true }).map((f) => path.join(dir, f)))]
        .filter((f) => f.endsWith('.js'));

    // a wrong path inside a function only fails once it runs, and often in a try that hides it
    const missing = (pattern, exists) => files.flatMap((f) => {
        const from = path.dirname(path.join(root, f));
        return [...fs.readFileSync(path.join(root, f), 'utf8').matchAll(pattern)]
            .filter(([, rel]) => !exists(path.join(from, rel)))
            .map(([, rel]) => `${f}: ${rel}`);
    });

    test('every relative require points at a file', () => {
        assert.ok(files.length > 100, 'looked at the code');
        const resolves = (file) => { try { return !!require.resolve(file); } catch { return false; } };
        assert.deepStrictEqual(missing(/\brequire(?:\.resolve)?\(\s*['"](\.[^'"]+)['"]/g, resolves), []);
    });

    test('every path built from __dirname points at a file', () => {
        assert.deepStrictEqual(missing(/\b__dirname, ['"](\.\.?\/[^'"]+)['"]/g, fs.existsSync), []);
        assert.deepStrictEqual(missing(/\b__dirname, [^)\n]*\? ['"](\.\.?\/[^'"]+)['"]/g, fs.existsSync), []);
    });
};
