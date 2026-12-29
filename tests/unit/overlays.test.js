'use strict';
/** Where panels and labels go, their shadow gutters and motion. */
module.exports = ({ test, assert, root, path, fs }) => {
    // ── Overlay placement ────────────────────────────────────────────────────────
    // Panels used to invent their own geometry (six widths, four gaps, two
    // hardcoded y values). These pin the one rule they all follow now.
    const { panelBounds, CARD_TOP, SHELL_PAD, SHELL_TOP, BAR_H } = require(path.join(root, 'features/overlay-bounds'));
    const fakeWin = (width = 1440, height = 900) => ({ getContentBounds: () => ({ x: 0, y: 0, width, height }) });
    /* A control sitting in the toolbar, derived from the bar rather than written
       out: these fixtures were literal pixels for a 40px bar, so shortening the bar
       made them stop describing a toolbar button at all — and the tests failed for
       the fixture's reason, not the code's. */
    const CTRL = 32;
    const toolbarAnchor = (right, w = 30) => ({
        left: right - w, right,
        top: SHELL_TOP + Math.round((BAR_H - CTRL) / 2),
        bottom: SHELL_TOP + Math.round((BAR_H - CTRL) / 2) + CTRL,
    });

    test('a panel from the toolbar opens in the page card\'s top-right corner', () => {
        const b = panelBounds(fakeWin(), { anchor: toolbarAnchor(1304), width: 320, height: 177 });
        assert.strictEqual(b.y, CARD_TOP, 'level with the top of the page card');
        assert.strictEqual(b.x + b.width, 1440 - SHELL_PAD, 'flush with the shell gutter');
    });

    test('toolbar panels share an edge whichever icon opened them', () => {
        const mk = (right) => panelBounds(fakeWin(), { anchor: toolbarAnchor(right), width: 320, height: 177 });
        assert.strictEqual(mk(1304).x, mk(1432).x, 'the icons are one cluster, not three anchors');
    });

    test('the theme panel opens beside the sidebar, level with the click', () => {
        // Right-clicking a space is about that space, so its panel hangs off the
        // rail at the point you clicked — not in the toolbar's shared corner, which
        // is where an anchor-less panel goes.
        const RAIL = 256, CLICK_Y = 300;
        const b = panelBounds(fakeWin(), {
            anchor: { left: RAIL, right: RAIL, top: CLICK_Y, bottom: CLICK_Y },
            width: 340, height: 500, align: 'left',
        });
        assert.strictEqual(b.x, RAIL, 'card starts on the rail edge');
        assert.strictEqual(b.y, CLICK_Y + SHELL_PAD, 'card sits just under the click');
        // …and a click low enough that the panel would not fit flips it upward
        // rather than squashing it.
        const low = panelBounds(fakeWin(), {
            anchor: { left: RAIL, right: RAIL, top: 860, bottom: 880 },
            width: 340, height: 500, align: 'left',
        });
        assert.strictEqual(low.height, 500, 'keeps its full height');
        assert.ok(low.y + 500 <= 880, 'opens above the click');
    });

    test('a tall panel slides to fit rather than being squashed', () => {
        // The default window is 800x600. A 500px panel triggered from the middle of
        // the sidebar fits neither below the click nor entirely above it, and the
        // old behaviour — trim to whatever is left — left every control in the
        // theme panel scrolled out of view.
        const small = { getContentBounds: () => ({ x: 0, y: 0, width: 800, height: 600 }) };
        const b = panelBounds(small, {
            anchor: { left: 256, right: 256, top: 300, bottom: 300 },
            width: 340, height: 500, align: 'left',
        });
        assert.strictEqual(b.height, 500, 'keeps its full height');
        assert.ok(b.y >= CARD_TOP, 'never tucks under the toolbar');
        assert.ok(b.y + b.height <= 600 - SHELL_PAD, 'stays inside the window');
    });


    test('a panel triggered low in the window opens upwards instead of being squashed', () => {
        const b = panelBounds(fakeWin(), { anchor: { left: 9, right: 39, top: 862, bottom: 892 }, width: 320, height: 177 });
        assert.strictEqual(b.height, 177, 'keeps its full height');
        assert.ok(b.y + b.height <= 892, 'sits above the trigger');
    });

    test('a panel anchored to the address field hangs from it, not from the corner', () => {
        const b = panelBounds(fakeWin(), { anchor: { ...toolbarAnchor(557, 22), left: 535 }, align: 'left', width: 320, height: 300 });
        assert.strictEqual(b.x, 535);
        assert.strictEqual(b.y, CARD_TOP);
    });

    test('with tabs on top, toolbar panels open below the strip AND the toolbar', () => {
        const { setTabsOnTop, TABSTRIP_H } = require(path.join(root, 'features/overlay-bounds'));
        const a = toolbarAnchor(1304);
        setTabsOnTop(true);
        try {
            const b = panelBounds(fakeWin(), { anchor: { ...a, top: a.top + TABSTRIP_H, bottom: a.bottom + TABSTRIP_H }, width: 320, height: 177 });
            assert.strictEqual(b.y, CARD_TOP + TABSTRIP_H);
            assert.strictEqual(b.x + b.width, 1440 - SHELL_PAD, 'still the shared toolbar corner');
        }
        finally { setTabsOnTop(false); }
    });

    test('the tab strip is one height in the CSS, the page geometry and the panels', () => {
        const { TABSTRIP_H } = require(path.join(root, 'features/overlay-bounds'));
        const tabsSrc = fs.readFileSync(path.join(root, 'features/tabs.js'), 'utf8');
        const num = (re, s) => Number(re.exec(s)?.[1]);
        assert.strictEqual(num(/static TAB_BAR_H = (\d+)/, tabsSrc), TABSTRIP_H);
        for (const f of ['themes.css', 'ui.css']) {
            const css = fs.readFileSync(path.join(root, 'renderer/styles', f), 'utf8');
            assert.strictEqual(num(/--tabstrip-h:\s*(\d+)px/, css), TABSTRIP_H, f);
            assert.strictEqual(num(/--frame-pad:\s*(\d+)px/, css), num(/static FRAME_PAD = (\d+)/, tabsSrc), f);
            assert.strictEqual(num(/--frame-radius:\s*(\d+)px/, css), num(/static FRAME_RADIUS = (\d+)/, tabsSrc), f);
        }
    });

    test('a panel taller than the window stops at the bottom gutter', () => {
        const b = panelBounds(fakeWin(), { anchor: toolbarAnchor(1304), width: 320, height: 1200 });
        assert.strictEqual(b.y + b.height, 900 - SHELL_PAD);
    });

    // ── Panel shadows ────────────────────────────────────────────────────────────
    // A view clips at its bounds, so a panel's view is grown by the shadow's reach
    // and its page padded back in by the same numbers. If the two part, the card
    // moves off its anchor or the shadow ends in a hard band.
    const { withShadow, cardRect, inShadow, SHADOW_GUTTER } = require(path.join(root, 'features/overlay-bounds'));

    test('a panel view leaves the shadow its room and the card its place', () => {
        const card = panelBounds(fakeWin(), { anchor: toolbarAnchor(1304), width: 320, height: 177 });
        const v = withShadow(card);
        assert.deepStrictEqual(cardRect(v), card, 'the card does not move');
        assert.ok(v.y >= SHELL_TOP + BAR_H, 'the margin never lies over the toolbar');
        const css = fs.readFileSync(path.join(root, 'renderer/styles/surface.css'), 'utf8');
        const pad = /html\.casts-shadow > body \{[^}]*padding: calc\((\d+)px[^)]*\)\) calc\((\d+)px[^)]*\)\) calc\((\d+)px/.exec(css);
        assert.ok(pad, 'the page pads itself back in');
        assert.deepStrictEqual(pad.slice(1).map(Number), [SHADOW_GUTTER.top, SHADOW_GUTTER.x, SHADOW_GUTTER.bottom]);
    });

    test('a press on a panel\'s shadow is outside the panel', () => {
        const v = withShadow({ x: 100, y: 54, width: 320, height: 177 });
        assert.strictEqual(inShadow(v, SHADOW_GUTTER.x, SHADOW_GUTTER.top), false, 'the card\'s first pixel');
        assert.strictEqual(inShadow(v, SHADOW_GUTTER.x + 319, SHADOW_GUTTER.top + 176), false, 'and its last');
        assert.strictEqual(inShadow(v, SHADOW_GUTTER.x - 1, 60), true);
        assert.strictEqual(inShadow(v, 60, SHADOW_GUTTER.top + 177), true);
    });

    test('every view that casts a shadow loads a page that pads for it', () => {
        const files = [...fs.readdirSync(path.join(root, 'ipc')).map(f => 'ipc/' + f), 'features/permission-ui.js'].filter(f => f.endsWith('.js'));
        const pages = files.flatMap(f => {
            const src = fs.readFileSync(path.join(root, f), 'utf8');
            return /shadow: true|definePanel\(/.test(src) ? [...new Set(src.match(/renderer\/(?!Browser)\w+\/index\.html/g))] : [];
        });
        assert.ok(pages.length >= 10, pages.join());
        for (const p of pages)
            assert.ok(/<html[^>]*casts-shadow/.test(fs.readFileSync(path.join(root, p), 'utf8')), p);
    });

    // ── Hover label placement (ui-polish U1-7) ───────────────────────────────────
    // The chrome's own hover label replaces OS tooltips. The page is a native view
    // stacked OVER the chrome, so a label must never land on the page card — it
    // would be hidden. Try below, above, left, right; first that fits wins.
    test('placeHoverLabel keeps the label in the chrome, off the page card', () => {
        const { placeHoverLabel: place } = require(path.join(root, 'renderer/lib/hover-label'));
        const vp = { width: 1200, height: 800 };
        const card = { left: 260, top: 48, right: 1192, bottom: 792 };     // side mode: page right of a 256px sidebar
        const size = { width: 120, height: 24 };
        // A sidebar button: below is free chrome.
        let r = place({ left: 20, top: 100, right: 52, bottom: 132 }, size, vp, card, 6);
        assert.strictEqual(r.side, 'below'); assert.strictEqual(r.y, 138);
        // A toolbar button over the card's top edge: below/above blocked → beside it.
        r = place({ left: 900, top: 10, right: 932, bottom: 42 }, size, vp, card, 6);
        assert.strictEqual(r.side, 'left', 'falls back to the side, inside the bar');
        assert.ok(r.x + size.width <= 900 - 6 + 0.01 && r.y + size.height <= 48, 'stays above the card');
        // Near the viewport edge: x is clamped inside it.
        r = place({ left: 0, top: 100, right: 20, bottom: 120 }, { width: 200, height: 24 }, vp, null, 6);
        assert.ok(r.x >= 4, 'clamped to the left edge');
        // Nowhere fits → null (the caller shows nothing rather than a hidden label).
        assert.strictEqual(place({ left: 600, top: 400, right: 640, bottom: 440 }, size, vp, { left: 0, top: 0, right: 1200, bottom: 800 }, 6), null);
    });

    // ── Overlay enter/exit motion (P1-6) ─────────────────────────────────────────
    // The class-sequencing is pure; the fade itself is CSS. Pin that a card reaches
    // the shown state, and that exit always calls back (so a panel never hangs).
    const surfaceAnim = require('../../renderer/lib/surface-anim');
    function fakeCard() {
        const set = new Set();
        return {
            classList: {
                add: (...c) => c.forEach(x => set.add(x)),
                remove: (...c) => c.forEach(x => set.delete(x)),
                contains: (c) => set.has(c),
            },
            addEventListener() { }, removeEventListener() { },
            _has: (c) => set.has(c),
        };
    }
    test('enterCard brings a card to its shown state', () => {
        const el = fakeCard();
        surfaceAnim.enterCard(el); // no requestAnimationFrame in node → runs synchronously
        assert.ok(el._has('surface-in'), 'transitions toward resting');
        assert.ok(!el._has('surface-enter'), 'start state is cleared');
    });
    test('exitCard calls back immediately under reduced motion', () => {
        const saved = global.matchMedia;
        global.matchMedia = () => ({ matches: true });
        try {
            let called = false;
            surfaceAnim.exitCard(fakeCard(), () => { called = true; });
            assert.ok(called, 'reduced motion → hide now, no waiting on a transition');
        }
        finally { if (saved) global.matchMedia = saved; else delete global.matchMedia; }
    });
    test('exitCard hides at once, as the native build (no close fade)', () => {
        const el = fakeCard();
        el.classList.add('surface-in');
        let n = 0;
        surfaceAnim.exitCard(el, () => { n++; });
        assert.strictEqual(n, 1, 'calls back right away');
        assert.ok(!el._has('surface-out') && !el._has('surface-in'), 'no fade classes left');
    });
};
