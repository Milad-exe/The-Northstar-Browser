'use strict';
/** The look: tokens, contrast, and what the CSS may not contain. */
module.exports = ({ test, assert, root, path, fs }) => {
    // ── CSS drift guard (ui-polish U1-8) ─────────────────────────────────────────
    // Raw values in component CSS bypass the token system (and reduced motion, for
    // durations). Durations must be tokens, full stop. Font sizes and radii are a
    // RATCHET: each file may hold at most the count it had when the guard landed —
    // fixing some lowers the number (then lower the baseline here); adding one
    // fails. Comments are stripped first; radius 0 / 50% are allowed.
    test('no new raw font sizes, radii or durations in component CSS', () => {
        const BASELINE = { // file: [max raw font-size, max raw border-radius]
            'renderer/Browser/styles.css': [0, 22],
            'renderer/Menu/styles.css': [0, 0],
            'renderer/CtxMenu/styles.css': [0, 0],
            'renderer/NewTab/styles.css': [0, 0], // U1-4: all tokens now
            'renderer/Settings/styles.css': [1, 0], // the icon-only rail's font-size: 0
            'renderer/styles/surface.css': [0, 0],
        };
        // The focus-timer ring's dashoffset moves once per second: a clock, not motion.
        const DURATION_ALLOW = [/stroke-dashoffset 1s linear/];
        for (const [file, [maxFont, maxRadius]] of Object.entries(BASELINE)) {
            const css = fs.readFileSync(path.join(root, file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
            const fonts = (css.match(/font-size:\s*\d/g) || []).length;
            const radii = (css.match(/border-radius:\s*(?!0[\s;]|0px|50%)\d/g) || []).length;
            assert.ok(fonts <= maxFont, `${file}: ${fonts} raw font-size values (max ${maxFont}) — use --fs-*`);
            assert.ok(radii <= maxRadius, `${file}: ${radii} raw border-radius values (max ${maxRadius}) — use --r-*`);
            const decls = css.match(/(?:transition|animation)(?:-duration|-delay)?\s*:[^;}]*/g) || [];
            const raw = decls.filter(d => /(^|[\s,(:])\d*\.?\d+m?s\b/.test(d) && !DURATION_ALLOW.some(re => re.test(d)));
            assert.deepStrictEqual(raw, [], `${file}: raw durations — use --dur-* (${raw.join(' | ')})`);
            const bez = css.match(/cubic-bezier\(/g) || [];
            assert.strictEqual(bez.length, 0, `${file}: raw cubic-bezier — use --ease*`);
        }
    });

    // ── color-scheme per theme (ui-polish U0-1) ──────────────────────────────────
    // Native controls (radios, scrollbars, pickers) follow `color-scheme`, not our
    // tokens. Without it a light theme kept dark-scheme natives and vice versa —
    // the "unchecked radio looks checked" white disc (S1). Every derived theme's
    // sheet carries its own mode; the CSS-backed default declares dark on :root.
    test('each theme sheet declares its color-scheme', () => {
        for (const f of ['renderer/styles/themes.css', 'renderer/styles/ui.css']) {
            const css = fs.readFileSync(path.join(root, f), 'utf8');
            assert.ok(/:root\s*\{[^}]*color-scheme:\s*dark/.test(css), `${f} :root defaults to color-scheme: dark`);
            assert.ok(/\.radio\s*\{[^}]*appearance:\s*none/.test(css), `${f} has the shared .radio control`);
        }
    });

    // ── Palette contrast ─────────────────────────────────────────────────────────
    // A re-tone is easy to do by eye and easy to get wrong: the light themes had a
    // tertiary ink and an accent that fell under 3:1 on their own shell. These read
    // the shipped tokens out of ui.css (the file pages actually link) and hold every
    // theme to a floor.
    const uiCss = fs.readFileSync(path.join(root, 'renderer/styles/ui.css'), 'utf8');

    function paletteOf(selector) {
        // ui.css has several blocks per selector (`:root` carries the metrics as
        // well as the palette) — take the one that defines --shell.
        const re = new RegExp(selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^{]*\\{([\\s\\S]*?)\\n\\}', 'g');
        for (const m of uiCss.matchAll(re)) {
            if (!m[1].includes('--shell:'))
                continue;
            const out = {};
            for (const [, k, v] of m[1].matchAll(/--([\w-]+):\s*(#[0-9a-fA-F]{6})\s*;/g))
                out[k] = v;
            return out;
        }
        throw new Error('palette not found: ' + selector);
    }
    const srgb = (c) => { const x = c / 255; return x <= 0.04045 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
    function luminance(hex) {
        const h = hex.slice(1);
        const [r, g, b] = [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16));
        return 0.2126 * srgb(r) + 0.7152 * srgb(g) + 0.0722 * srgb(b);
    }
    function contrast(a, b) {
        const [x, y] = [luminance(a), luminance(b)].sort((p, q) => q - p);
        return (x + 0.05) / (y + 0.05);
    }

    /* Only two palettes are still written out in CSS: Slate (the default, at
       :root) and private mode. Every other theme is derived at runtime, so the
       same floors are checked against the registry further down instead of
       against a stylesheet block. */
    const THEMES = {
        slate: ':root',
        private: 'html[data-private-window="true"]',
    };
    // [ink, ground, floor] — 4.5 for anything you read, 3 for marks and captions.
    const PAIRS = [
        ['text', 'page', 4.5], ['text', 'surface', 4.5],
        ['text-2', 'shell', 4.5], ['text-2', 'surface', 4.5],
        ['text-3', 'shell', 3], ['text-3', 'surface', 3],
        ['accent', 'shell', 3], ['accent', 'page', 3],
        ['danger', 'surface', 3],
    ];
    for (const [name, selector] of Object.entries(THEMES)) {
        test(`${name} palette clears its contrast floors`, () => {
            const p = paletteOf(selector);
            for (const [ink, ground, floor] of PAIRS) {
                const r = contrast(p[ink], p[ground]);
                assert.ok(r >= floor,
                    `--${ink} on --${ground} is ${r.toFixed(2)}:1, needs ${floor}:1`);
            }
        });
    }

    // ── The look (Halo) ──────────────────────────────────────────────────────────
    // features/theme-derive.js began as a port of the Rust build's ns-theme crate
    // (retired with the CEF build). HALO_SHA256 pins its output for the grid below
    // (every curated accent and a set of wheel colours × both modes × every glow ×
    // every tint, choose() and nearestAccent() over a 512-colour cube, migrate()
    // and appearance round-trips), so any drift in the tables, the OKLCH maths or
    // the string formatting is caught. A deliberate palette change updates it
    // (last: the toggle knob, --accent-knob).
    const halo = require(path.join(root, 'features/theme-derive'));
    const HALO_SHA256 = '61b66cf12e1308ec98195cc624c4ba26c2917bdde00a685c9188b02e69156859';

    function haloDump() {
        const out = [];
        const ins = ['#ff8800', '#FF8800', 'fff', '#000', '#123', ' #1a62d6 ', '#e5484d', '#46a758', '#8e4ec6', '#777777', '#12a594', '#f2cd37', '#0091ff', '#ffd400', '#0000ff', '#00ff00', '#ff0000', '#ffffff', '#808080', '#zz0000', '', 'magenta', 'teal', 'graphite', 'nope', '#12345', '##abc'];
        const steps = [0, 37, 74, 111, 148, 185, 222, 255];
        const h2 = n => n.toString(16).padStart(2, '0');
        for (const r of steps) for (const g of steps) for (const b of steps) ins.push('#' + h2(r) + h2(g) + h2(b));
        for (const i of ins) {
            const c = halo.accentFromStored(i);
            out.push(c ? `choose\t${i}\t${c.id}\t${c.name}\t${c.dark.accent},${c.dark.accent2},${c.dark.on}\t${c.light.accent},${c.light.accent2},${c.light.on}` : `choose\t${i}\tnone`);
            out.push(`near\t${i}\t${halo.nearestAccent(i).id}`);
        }
        const accs = halo.ACCENTS.map(a => halo.accentFromStored(a.id));
        for (const i of ['#ff8800', '#123', '#0000ff', '#808080', '#12a594']) accs.push(halo.accentFromStored(i));
        for (const mode of ['dark', 'light']) for (const a of accs) for (const glow of ['off', 'subtle', 'full']) for (const t of halo.TINTS)
            out.push(`css\t${mode}\t${a.id}\t${glow}\t${t.id}\t${halo.css(mode, a, glow, t)}`);
        const customs = [
            { id: 'custom:a', seed: { mode: 'light', base: '#eeeeee', accent: '#12a594' } },
            { id: 'custom:b', seed: { mode: 'dark', colors: ['#202020', '#f2cd37'] } },
            { id: 'custom:c', seed: { colors: ['#3a6ea5', '#3a6ea5'] } },
            { id: 'custom:d', seed: { mode: 'light', colors: [] } },
            { id: 'custom:e', seed: { mode: 'light', accent: 5, colors: ['#8e4ec6', 3, '#777777'] } },
            { id: 'custom:f' }];
        for (const id of ['', 'default', 'halo', 'halo-light', 'fog', 'clay', 'harbour', 'dusk', 'blocks', 'aurora', 'sunset', 'ember', 'meadow', 'orchid', 'bare', 'gauge', 'bare-paper', 'gauge-light', 'custom:a', 'custom:b', 'custom:c', 'custom:d', 'custom:e', 'custom:f', 'custom:gone', 'nonsense']) {
            const m = halo.migrate(id, customs);
            out.push(`migrate\t${id}\t${m ? m.join(',') : 'none'}`);
        }
        // serde_json's Display: compact, keys sorted.
        const json = o => (o && typeof o === 'object' && !Array.isArray(o)
            ? '{' + Object.keys(o).sort().map(k => JSON.stringify(k) + ':' + json(o[k])).join(',') + '}' : JSON.stringify(o));
        for (const v of [{}, null, { mode: 'purple', accent: 4, glow: null }, { mode: 'system', accent: 'teal', glow: 'full', tint: 'warm' }, { mode: 'light', accent: '#FF8800', glow: 'off', tint: 'cool' }, { accent: ' blue ', tint: 'Warm' }])
            out.push(`appearance\t${json(v)}\t${json(halo.appearanceToJson(halo.appearanceFromJson(v)))}`);
        return out.join('\n') + '\n';
    }

    test('Halo tokens match their pinned snapshot', () => {
        const sha = require('crypto').createHash('sha256').update(haloDump()).digest('hex');
        assert.strictEqual(sha, HALO_SHA256, 'theme-derive.js output changed');
    });

    test('a switched-on toggle\'s knob stands out on every accent', () => {
        for (const a of [...halo.ACCENTS.map(x => halo.accentFromStored(x.id)), halo.accentFromStored('#ffffff'), halo.accentFromStored('#ffff00')]) {
            for (const mode of ['dark', 'light']) {
                const t = Object.fromEntries(halo.tokens(mode, a, 'off', halo.TINTS[0]));
                const r = contrast(t['--accent-knob'], t['--accent']);
                assert.ok(r >= 1.6, `${a.id} ${mode}: the knob is ${r.toFixed(2)}:1 on its track`);
            }
        }
    });

    test('the default look is exactly the stylesheet\'s own Halo', () => {
        const a = halo.defaultAppearance();
        // Blue, and nothing glows unless asked to.
        assert.deepStrictEqual(halo.appearanceToJson(a), { mode: 'dark', accent: 'blue', glow: 'off', tint: 'neutral' });
        const s = halo.css('dark', a.accent, a.glow, a.tint);
        assert.ok(s.startsWith(halo.SELECTOR + '{'));
        assert.ok(s.includes('--accent:#4c8df6;'));
        assert.ok(s.includes('--glow:rgba(76,141,246,0);'));
        assert.ok(s.includes('--glow-wash:rgba(76,141,246,0);'));
        assert.ok(s.includes('--shell:#0e0e10;'));
        assert.ok(halo.css('dark', a.accent, 'subtle', a.tint).includes('--glow:rgba(76,141,246,0.6);'));
        assert.ok(halo.css('light', a.accent, 'off', a.tint).includes('--glow:rgba(31,104,224,0);'));
        // The stylesheet blocks carry the same defaults the rule writes over them.
        for (const f of ['renderer/styles/themes.css', 'renderer/styles/ui.css']) {
            const css = fs.readFileSync(path.join(root, f), 'utf8');
            for (const [mode, sel] of [['dark', 'html[data-theme="halo"]:not('], ['light', 'html[data-theme="halo-light"]:not(']]) {
                const at = css.indexOf(sel);
                assert.ok(at >= 0, `${f} has the ${mode} Halo block`);
                const block = css.slice(at, css.indexOf('\n}', at));
                const want = Object.fromEntries(halo.tokens(mode, a.accent, a.glow, a.tint));
                assert.ok(block.includes(`color-scheme: ${mode}`), `${f} ${mode} block sets color-scheme`);
                for (const k of ['--shell', '--page', '--accent'])
                    assert.ok(block.includes(`${k}: ${want[k]};`), `${f} ${mode} ${k} is ${want[k]}`);
            }
        }
    });

    test('a wheel colour becomes an accent both modes can wear', () => {
        const c = halo.accentFromStored('#FF8800');
        assert.strictEqual(c.id, '#ff8800');
        assert.ok(halo.isCustomChoice(c));
        assert.deepStrictEqual(halo.accentColors(c), { id: '#ff8800', name: 'Custom', dark: '#fd8700', light: '#a25400', custom: true });
        // Light mode's accent holds white text; dark mode's glows.
        assert.ok(contrast(c.light.accent, '#ffffff') >= 4, c.light.accent);
        assert.ok(luminance(c.dark.accent) > 0.3, c.dark.accent);
        assert.strictEqual(halo.accentFromStored('#zz0000'), null);
        assert.strictEqual(halo.accentFromStored('blue').id, 'blue');
    });

    test('old themes move to the nearest Halo look', () => {
        assert.strictEqual(halo.nearestAccent('#1a62d6').id, 'blue');
        assert.strictEqual(halo.nearestAccent('#e5484d').id, 'coral');
        assert.strictEqual(halo.nearestAccent('#777777').id, 'graphite');
        const customs = [{ id: 'custom:a', seed: { mode: 'light', accent: '#12a594' } }];
        assert.strictEqual(halo.migrate('default', customs), null);
        assert.deepStrictEqual(halo.migrate('fog', customs), ['light', 'blue']);
        assert.deepStrictEqual(halo.migrate('custom:a', customs), ['light', 'teal']);
        assert.strictEqual(halo.migrate('custom:gone', customs), null);
    });

    {
        const themeRuntime = require(path.join(root, 'features/theme-runtime'));
        const fakeStore = (init) => {
            const s = { ...init };
            return { _loadFailed: false, get: k => (k in s ? s[k] : { theme: 'default', appearance: null, customThemes: [] }[k]), set: (k, v) => { s[k] = v; }, s };
        };
        const fakeSpaces = (list) => ({
            list: () => list.map(p => ({ ...p })),
            getSpace: id => list.find(p => p.id === String(id)) || null,
            update: (id, patch) => { const p = list.find(x => x.id === String(id)); if (!p) return null; Object.assign(p, patch); return p; },
        });

        test('first run with Halo migrates the old theme, globally and per space', () => {
            const store = fakeStore({
                theme: 'custom:x',
                customThemes: [{ id: 'custom:x', seed: { mode: 'light', colors: ['#202020', '#1a62d6'] } }],
            });
            const spaces = [{ id: '1', theme: null }, { id: '2', theme: 'ember' }, { id: '3', theme: 'custom:x' }, { id: '4', theme: 'teal' }];
            const windowManager = { persistence: store, getAllWindows: () => [], getWindowByWebContents: () => null };
            themeRuntime.bind({ windowManager, spaces: fakeSpaces(spaces) });
            assert.deepStrictEqual(store.s.appearance, { mode: 'light', accent: 'blue', glow: 'off', tint: 'neutral' });
            assert.strictEqual(store.s.theme, 'halo-light');
            assert.deepStrictEqual(store.s.customThemes, []);
            assert.strictEqual(spaces[1].theme, 'coral', 'ember keeps its own accent');
            assert.strictEqual(spaces[2].theme, null, 'the same accent as the global one is not pinned');
            assert.strictEqual(spaces[3].theme, 'teal', 'a Halo accent is left alone');
            // …and it runs once.
            store.s.theme = 'fog';
            themeRuntime.migrate();
            assert.strictEqual(store.s.appearance.accent, 'blue');
        });

        test('a window wears Settings\' look with its space\'s own laid over it', () => {
            const store = fakeStore({ appearance: { mode: 'dark', accent: 'green', glow: 'off', tint: 'warm' } });
            const spaces = [{ id: '1', theme: null }, { id: '2', theme: '#ff8800', look: { mode: 'light', glow: 'full' } }];
            const windowManager = { persistence: store, getAllWindows: () => [], getWindowByWebContents: () => null };
            themeRuntime.bind({ windowManager, spaces: fakeSpaces(spaces) });
            const g = themeRuntime.lookFor({ spaceId: '1' });
            assert.strictEqual(g.id, 'halo');
            assert.strictEqual(g.css, halo.css('dark', halo.accentFromStored('green'), 'off', halo.tintById('warm')));
            assert.strictEqual(g.shell, '#100f0d');
            const s = themeRuntime.lookFor({ spaceId: '2' });
            assert.strictEqual(s.id, 'halo-light');
            assert.strictEqual(s.page, '#fffdf9');
            assert.strictEqual(s.css, halo.css('light', halo.accentFromStored('#ff8800'), 'full', halo.tintById('warm')));
            const o = themeRuntime.options();
            assert.deepStrictEqual(o.appearance, { mode: 'dark', accent: 'green', glow: 'off', tint: 'warm' });
            assert.deepStrictEqual(o.current, { id: 'green', name: 'Green', dark: '#4cc493', light: '#11865a', custom: false });
            assert.strictEqual(o.mode, 'dark');
            assert.strictEqual(o.accents.length, 8);
            assert.deepStrictEqual(o.tints[1], { id: 'warm', name: 'Warm', dark: '#100f0d', light: '#eeebe6', darkPage: '#171513', lightPage: '#fffdf9' });
            assert.deepStrictEqual(themeRuntime.accentTones('#FF8800'), { id: '#ff8800', name: 'Custom', dark: '#fd8700', light: '#a25400', custom: true });
            assert.strictEqual(themeRuntime.accentTones('#zz'), null);
        });

        test('a space\'s own look keeps only what it knows', () => {
            assert.strictEqual(themeRuntime.lookPatch({}), undefined);
            assert.strictEqual(themeRuntime.lookPatch({ look: null }), null);
            assert.strictEqual(themeRuntime.lookPatch({ look: { mode: 'purple', x: 'y' } }), null);
            assert.deepStrictEqual(themeRuntime.lookPatch({ look: { mode: 'light', glow: 'full', tint: 'neutral', mood: 'sad' } }),
                { mode: 'light', glow: 'full', tint: 'neutral' });
        });

        test('the system mode is read from the registry value', () => {
            assert.strictEqual(themeRuntime._parseRegLight('    AppsUseLightTheme    REG_DWORD    0x1\r\n'), true);
            assert.strictEqual(themeRuntime._parseRegLight('    AppsUseLightTheme    REG_DWORD    0x0\r\n'), false);
            assert.strictEqual(themeRuntime._parseRegLight(''), false);
        });
    }

    test('every theme defines the whole palette', () => {
        const base = Object.keys(paletteOf(':root')).filter(k => !['radius', 'radius-lg', 'radius-pill'].includes(k));
        for (const [name, selector] of Object.entries(THEMES)) {
            if (selector === ':root') continue;
            const p = paletteOf(selector);
            const missing = base.filter(k => !(k in p) && !k.startsWith('shadow') && !k.startsWith('ring'));
            assert.deepStrictEqual(missing, [], `${name} is missing: ${missing.join(', ')}`);
        }
    });
};
