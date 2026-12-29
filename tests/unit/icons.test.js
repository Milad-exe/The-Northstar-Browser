'use strict';
/** One icon set, in three sizes; addresses shown as names. */
module.exports = ({ test, assert, root, path, fs }) => {
    // ── displayUrl (ui-polish U1-5) ──────────────────────────────────────────────
    // Show meaning, not data: host + the first path segment, no scheme, www. or
    // query. One helper for the new-tab page, History and the address-bar dropdown.

    // ── One icon set (premium finish) ────────────────────────────────────────────
    // Every icon is an Iconaut two-tone icon (Keyline, its twin, for the few it
    // lacks): a 24 grid, a 1.75 stroke with round ends, which ui.css draws at
    // --icon-stroke whatever the size, over a soft tint. Another set pasted in
    // shows as a different grid, a filled drawing or a different stroke.
    test('every icon is drawn from one set, as a line', () => {
        const files = [];
        (function walk(d) {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const p = path.join(d, e.name);
                if (e.isDirectory()) { if (!/node_modules|vendor|fonts|StyleGuide/.test(p)) walk(p); }
                else if (/\.(html|js|css|svg)$/.test(e.name) && e.name !== 'logo.svg') files.push(p);
            }
        })(path.join(root, 'renderer'));
        const odd = []; let seen = 0;
        for (const f of files) {
            const src = fs.readFileSync(f, 'utf8'); const rel = path.relative(root, f).split(path.sep).join('/');
            if (src.includes('0 0 256 256')) odd.push(`${rel}: an icon on another set's 256 grid`);
            for (const [tag] of src.matchAll(/<svg\b[^>]*0 0 24 24[^>]*>|%3Csvg(?:(?!%3E).)*0 0 24 24(?:(?!%3E).)*%3E/g)) {
                seen++;
                for (const want of [/fill=\\?["']none/, /stroke-width=\\?["']1\.75\\?["']/, /stroke-linecap=\\?["']round/])
                    if (!want.test(tag)) { odd.push(`${rel}: ${tag.slice(0, 90)}`); break; }
            }
        }
        assert.ok(seen > 100, `the pattern still finds the icons (${seen})`);
        assert.deepStrictEqual(odd, []);
        for (const f of ['themes.css', 'ui.css'])
            assert.match(fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8'), /--icon-stroke:\s*1\.3px[\s\S]*--icon-tint:\s*\.22;[\s\S]*--icon-tint-on:\s*\.55;[\s\S]*\.i-tint \{ fill-opacity: var\(--icon-tint\); \}/, f);
    });

    // The interface face is a file: if it is missing or undeclared every page
    // quietly falls back to the platform's face.
    test('the bundled fonts are declared and present', () => {
        for (const f of ['fonts.css', 'ui.css']) {
            const css = fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8');
            const urls = [...css.matchAll(/url\('(\.\.\/assets\/fonts\/[^']+)'\)/g)].map(m => m[1]);
            assert.deepStrictEqual(urls.map(u => path.basename(u)).sort(), ['geist-latin-ext.woff2', 'geist-latin.woff2', 'geist-mono-latin-ext.woff2', 'geist-mono-latin.woff2'], f);
            for (const u of urls) assert.ok(fs.existsSync(path.join(root, 'renderer/styles', u)), u);
        }
        for (const f of ['themes.css', 'ui.css'])
            for (const t of ['font', 'mono', 'font-display'])
                assert.match(fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8'), new RegExp(`--${t}:\\s*'Geist',`), `${f} --${t}`);
    });

    // Spaces are drawn as line icons, not colour emoji (premium finish).
    test('spaceGlyphs maps space emoji to line icons, ignoring variation selectors', () => {
        const g = require(path.join(root, 'renderer/lib/space-glyphs'));
        const profiles = require(path.join(root, 'features/spaces'));
        for (const e of profiles.EMOJIS)
            assert.ok(g.pathFor(e), `default space emoji ${e} has a drawn glyph`);
        assert.ok(g.pathFor('✈️') && g.pathFor('✈'), 'with and without U+FE0F');
        assert.strictEqual(g.pathFor('🦊'), null, 'unmapped emoji fall back to text');
        assert.strictEqual(g.pathFor(''), null);
        // The pickers offer drawn icons only, once each, and never these two.
        const keys = g.CHOICES.map(([e]) => e.replace(/️/g, ''));
        assert.ok(keys.every(k => g.pathFor(k)), 'every choice is drawn');
        assert.strictEqual(new Set(keys).size, keys.length, 'no duplicate choices');
        for (const banned of ['🐢', '🛰'])
            assert.ok(!keys.includes(banned), `${banned} is not offered`);
        assert.strictEqual(g.labelFor('💼'), 'Work');
        for (const [line, tint] of Object.values(g.PATHS))
            assert.ok(/^M[\d.][^<>"]*$/.test(line) && /^(M[\d.][^<>"]*)?$/.test(tint), 'paths, never markup');
    });

    test('displayUrl shows host + first path segment', () => {
        const { displayUrl } = require(path.join(root, 'renderer/lib/display-url'));
        assert.strictEqual(displayUrl('https://www.youtube.com/watch?v=abc123&t=9'), 'youtube.com/watch');
        assert.strictEqual(displayUrl('https://github.com/acme/widgets/pull/12'), 'github.com/acme');
        assert.strictEqual(displayUrl('http://example.com/'), 'example.com');
        assert.strictEqual(displayUrl('https://example.com'), 'example.com');
        assert.strictEqual(displayUrl('https://en.wikipedia.org/wiki/Web_browser#History'), 'en.wikipedia.org/wiki');
        assert.strictEqual(displayUrl('https://www.example.com/%E2%9C%93/x'), 'example.com/✓', 'segments are decoded');
        assert.strictEqual(displayUrl('https://WWW.Example.COM/A'), 'example.com/A', 'host lowercased, path kept');
        assert.strictEqual(displayUrl('http://localhost:3000/app'), 'localhost:3000/app', 'port kept');
        assert.strictEqual(displayUrl('northstar://settings'), 'northstar://settings', 'non-web left alone');
        assert.strictEqual(displayUrl('not a url'), 'not a url');
        assert.strictEqual(displayUrl(''), '');
        assert.strictEqual(displayUrl(null), '');
        // A row's two lines: title + displayUrl; no title → host as the title and
        // the path as the secondary line (never the URL twice, never as a title).
        const { rowText } = require(path.join(root, 'renderer/lib/display-url'));
        assert.deepStrictEqual(rowText('Web browser', 'https://en.wikipedia.org/wiki/Web_browser?x=1'), { primary: 'Web browser', secondary: 'en.wikipedia.org/wiki' });
        assert.deepStrictEqual(rowText('', 'https://www.youtube.com/watch?v=1'), { primary: 'youtube.com', secondary: '/watch' });
        assert.deepStrictEqual(rowText('', 'https://example.com/'), { primary: 'example.com', secondary: '' });
        assert.deepStrictEqual(rowText('https://example.com/a', 'https://example.com/a'), { primary: 'example.com', secondary: '/a' }, 'a URL-shaped title is not a title');
        assert.deepStrictEqual(rowText('Settings', 'settings'), { primary: 'Settings', secondary: 'settings' });
    });

    // Emphasis: one rule for the address-bar dropdown and the new-tab page.
    test('emphasis bolds the typed match on page rows, the completion on search rows', () => {
        const { emphasis } = require(path.join(root, 'renderer/lib/display-url'));
        const bold = (segs) => segs.filter(x => x.strong).map(x => x.text).join('|');
        assert.strictEqual(bold(emphasis('Web browser - Wikipedia', 'wiki', 'match')), 'Wiki');
        assert.strictEqual(bold(emphasis('wikipedia', 'wiki', 'completion')), 'pedia');
        assert.strictEqual(bold(emphasis('Example', 'zzz', 'match')), '', 'no match → nothing bold on a page row');
        assert.strictEqual(bold(emphasis('weather', 'zzz', 'completion')), 'weather', 'no match → all of a search row is new');
        assert.strictEqual(emphasis('ABC', 'b', 'match').map(x => x.text).join(''), 'ABC', 'text is kept whole, case and all');
        assert.deepStrictEqual(emphasis('', 'a', 'match'), []);
        assert.strictEqual(bold(emphasis('Hello', '', 'completion')), '', 'empty query → nothing bold');
    });

    // Recently closed: tabs and hand-closed windows, newest first, each reopenable.
    test('recently closed lists tabs and windows newest first, and skips private', () => {
        const rc = require(path.join(root, 'features/recently-closed'));
        rc._closedWindows.length = 0;
        const windowRecord = { tabs: { closedTabHistory: [
            { url: 'https://a.com/', title: 'A', closedAt: 100 },
            { url: 'https://b.com/', title: 'B', closedAt: 300 },
        ] } };
        // A window's saved state never holds its private tabs (tab-record.test.js).
        const fakeTabs = (rows, opts = {}) => ({
            isPrivateWindow: !!opts.privateWindow,
            buildSerializableState: () => ({ tabs: rows, activeIndex: rows.length - 1, profile: opts.space || '1', folders: [] }),
        });
        const realNow = Date.now;
        try {
            Date.now = () => 200;
            rc.recordWindow(fakeTabs([{ url: 'https://w1.com/', title: 'W1' }, { url: 'northstar://home', title: 'Home' }, { url: 'https://w2.com/', title: 'W2' }]));
            rc.recordWindow(fakeTabs([{ url: 'https://p.com/', title: 'P' }], { privateWindow: true }));
            rc.recordWindow(fakeTabs([{ url: 'northstar://home', title: 'Home' }]));
        } finally { Date.now = realNow; }
        const e = rc.entries(windowRecord);
        assert.deepStrictEqual(e.map(x => x.kind === 'tab' ? x.item.title : 'window:' + x.item.tabs.map(t => t.title).join('+')),
            ['B', 'window:W1+W2', 'A'], 'newest first; internal pages and private windows are left out');
        assert.strictEqual(e[1].item.activeIndex, 1, 'the tab you were on, among those kept');
        const tpl = rc.template(windowRecord, null);
        assert.strictEqual(tpl[0].accelerator, 'CmdOrCtrl+Shift+T');
        assert.ok(/W1 and 1 more/.test(tpl[3].label), tpl[3].label);
        rc._closedWindows.length = 0;
    });

    // ── Three icon sizes ─────────────────────────────────────────────────────────
    // 18 for a control's glyph, 14 for a small mark, 12 for an arrow or a close
    // (--icon, --icon-sm, --icon-xs). Eleven sizes had crept in, one paste at a time.
    // 28 and 40 are the system pages' illustrations.
    test('icons are drawn at one of three sizes', () => {
        const files = [];
        (function walk(d) {
            for (const e of fs.readdirSync(d, { withFileTypes: true })) {
                const p = path.join(d, e.name);
                if (e.isDirectory()) { if (!/StyleGuide|assets/.test(p)) walk(p); }
                else if (/\.(html|js|css)$/.test(e.name)) files.push(p);
            }
        })(path.join(root, 'renderer'));
        const odd = [];
        for (const f of files) {
            const src = fs.readFileSync(f, 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''), rel = path.relative(root, f).split(path.sep).join('/');
            for (const [tag] of src.matchAll(/<svg\b[^>]*viewBox="0 0 24 24"[^>]*>/g)) {
                const w = /\bwidth="(\d+)"/.exec(tag)?.[1];
                if (w && !['12', '14', '18', '28', '40'].includes(w)) odd.push(`${rel}: ${w}px svg`);
            }
            // Allowed raw: the Windows caption glyphs (10px, as the OS draws them)
            // and other browsers' own logos in the import list.
            if (f.endsWith('.css'))
                for (const [, sel, w] of src.matchAll(/([^{}]*\bsvg[^{}]*)\{[^}]*\bwidth:\s*(\d+px)/g))
                    if (!/\.wc-btn|\.imp-icon/.test(sel)) odd.push(`${rel}: ${sel.trim()} ${w}`);
        }
        assert.deepStrictEqual(odd, [], 'use --icon, --icon-sm or --icon-xs');
        for (const f of ['themes.css', 'ui.css']) {
            const css = fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8');
            assert.deepStrictEqual(['icon', 'icon-sm', 'icon-xs'].map(n => new RegExp(`--${n}:\\s*(\\d+)px`).exec(css)?.[1]), ['18', '14', '12'], f);
        }
    });
};
