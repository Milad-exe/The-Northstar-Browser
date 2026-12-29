'use strict';
module.exports = ({ test, assert, root, path, fs }) => {
    const read = (f) => fs.readFileSync(path.join(root, f), 'utf8');

    // a missing <script> only shows up once the window opens, and then nothing in it works
    for (const page of ['renderer/Browser/index.html', 'renderer/Settings/index.html']) {
        test(`${page} loads every part its scripts use`, () => {
            const files = [...read(page).matchAll(/<script src="([^"]+)"/g)]
                .map((m) => path.posix.join(path.posix.dirname(page), m[1]));
            const code = files.map(read);
            const defined = new Set(code.flatMap((js) => [...js.matchAll(/\bNorthstar\.(\w+) = /g)].map((m) => m[1])));
            code.forEach((js, i) => {
                for (const [, name] of js.matchAll(/\b(?:Northstar|parts)\.((?:create|init)\w+)\(/g))
                    assert.ok(defined.has(name), `${files[i]} calls ${name}, but no script on the page has it`);
            });
        });

        // getElementById only finds the first, so the second would do nothing
        test(`${page} uses every id once`, () => {
            const ids = [...read(page).matchAll(/ id="([^"]+)"/g)].map((m) => m[1]);
            assert.deepStrictEqual(ids.filter((id, i) => ids.indexOf(id) !== i), []);
        });

        test(`${page} loads every script and stylesheet next to it`, () => {
            const html = read(page);
            const dir = path.posix.dirname(page);
            for (const f of fs.readdirSync(path.join(root, dir)).filter((n) => /\.(js|css)$/.test(n)))
                assert.ok(html.includes(`"${f}"`), `${dir}/${f} is never loaded`);
        });
    }
};
