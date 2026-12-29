// our own tooltips, native ones can't be styled
// the page is drawn above the chrome and would cover them, so look for a spot next to it, or draw
// the label in its own view if there's none
// a MutationObserver turns every `title` into data-tip, so native ones never show up
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports)
        module.exports = api;
    root.Northstar = root.Northstar || {};
    root.Northstar.hoverLabel = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';
    const EDGE = 4; // px from the window edge

    const intersects = (a, b) => !!b && a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top;

    // avoid: a rect it can't overlap (the page), or null
    // returns { x, y, side }, or null if it doesn't fit anywhere
    function placeHoverLabel(anchor, size, viewport, avoid, gap = 6) {
        const centerX = (anchor.left + anchor.right) / 2;
        const centerY = (anchor.top + anchor.bottom) / 2;
        const clampX = (x) => Math.max(EDGE, Math.min(x, viewport.width - size.width - EDGE));
        const clampY = (y) => Math.max(EDGE, Math.min(y, viewport.height - size.height - EDGE));
        const candidates = [
            ['below', clampX(centerX - size.width / 2), anchor.bottom + gap],
            ['above', clampX(centerX - size.width / 2), anchor.top - gap - size.height],
            ['left', anchor.left - gap - size.width, clampY(centerY - size.height / 2)],
            ['right', anchor.right + gap, clampY(centerY - size.height / 2)],
        ];
        for (const [side, x, y] of candidates) {
            const r = { left: x, top: y, right: x + size.width, bottom: y + size.height };
            if (r.left < EDGE - 0.01 || r.top < EDGE - 0.01 || r.right > viewport.width - EDGE + 0.01 || r.bottom > viewport.height - EDGE + 0.01)
                continue;
            if (intersects(r, avoid))
                continue;
            return { x: Math.round(x), y: Math.round(y), side };
        }
        return null;
    }

    let label = null;
    let opts = null;
    let current = null;     // element the label belongs to
    let timer = null;
    let lastHidden = 0;
    let overPage = false;   // the label is in its own view right now
    const GRACE_MS = 300;

    function delayMs() {
        try {
            const v = getComputedStyle(document.documentElement).getPropertyValue('--tooltip-delay').trim();
            const n = parseFloat(v);
            if (!Number.isFinite(n)) return 1000;
            return /ms$/.test(v) ? n : /s$/.test(v) ? n * 1000 : n;
        }
        catch { return 1000; }
    }

    // also sets aria-label on icon-only buttons, data-native-title on a parent turns this off
    function replaceTitle(el) {
        if (!el || el.nodeType !== 1 || !el.hasAttribute('title') || el.closest('[data-native-title]'))
            return;
        const t = el.getAttribute('title');
        el.removeAttribute('title');
        if (!t) return;
        el.dataset.tip = t;
        if (!el.getAttribute('aria-label') && !(el.textContent || '').trim())
            el.setAttribute('aria-label', t);
        // the title changed while the label was showing
        if (current === el && label && (!label.hidden || overPage)) render(el);
    }
    function replaceTitlesIn(node) {
        if (!node || node.nodeType !== 1) return;
        replaceTitle(node);
        node.querySelectorAll?.('[title]').forEach(replaceTitle);
    }

    // opts.content wins: null = show nothing, undefined = use data-tip
    function linesFor(el) {
        if (opts && typeof opts.content === 'function') {
            const c = opts.content(el);
            if (c === null) return null;
            if (Array.isArray(c)) return c.filter(Boolean);
        }
        const t = el.dataset && el.dataset.tip;
        return t ? [t] : null;
    }

    function render(el) {
        const lines = linesFor(el);
        if (!lines || !lines.length) { hide(); return; }
        label.textContent = '';
        lines.forEach((text, i) => {
            const d = document.createElement('div');
            d.className = i === 0 ? 'hover-label-line' : 'hover-label-sub';
            d.textContent = text;
            label.appendChild(d);
        });
        // measure it off screen first
        label.style.left = '-9999px';
        label.style.top = '0px';
        label.hidden = false;
        const size = { width: label.offsetWidth, height: label.offsetHeight };
        const a = el.getBoundingClientRect();
        let avoid = null;
        try { avoid = opts && opts.avoid ? opts.avoid() : null; } catch { avoid = null; }
        const at = placeHoverLabel(a, size, { width: innerWidth, height: innerHeight }, avoid, 6);
        if (opts?.over && at?.side !== 'below' && a.bottom + 6 + size.height + EDGE <= innerHeight) {
            label.hidden = true;
            label.classList.remove('shown');
            overPage = true;
            opts.over(lines, a);
            watchHover(el);
            return;
        }
        endOver();
        if (!at) { hide(); return; }
        label.style.left = at.x + 'px';
        label.style.top = at.y + 'px';
        label.dataset.side = at.side;
        label.classList.add('shown');
        watchHover(el);
    }

    function endOver() {
        if (!overPage) return;
        overPage = false;
        lastHidden = Date.now();
        opts.overEnd?.();
    }

    // pointerout doesn't always fire, e.g. when the pointer moves onto the page, so check
    let hoverCheck = null;
    function watchHover(el) {
        clearInterval(hoverCheck);
        hoverCheck = setInterval(() => {
            if (current !== el || !el.isConnected || !el.matches(':hover')) {
                clearInterval(hoverCheck);
                if (current === el || !current) hide();
            }
        }, 250);
    }

    function show(el) {
        clearTimeout(timer);
        current = el;
        // no delay if one is showing or was a moment ago
        const showing = label && (!label.hidden || overPage);
        const wait = (showing || Date.now() - lastHidden < GRACE_MS) ? 0 : delayMs();
        // no fade-in either
        if (label) label.classList.toggle('instant', wait === 0);
        timer = setTimeout(() => { if (current === el && el.isConnected) render(el); }, wait);
    }

    function hide() {
        clearTimeout(timer);
        endOver();
        if (label && !label.hidden) {
            label.hidden = true;
            label.classList.remove('shown');
            lastHidden = Date.now();
        }
        current = null;
    }

    const TARGET = '[data-tip], #tabs-container .tab-button';

    function init(options) {
        if (label) return;
        opts = options || {};
        label = document.createElement('div');
        label.className = 'hover-label';
        label.setAttribute('role', 'tooltip');
        label.hidden = true;
        document.body.appendChild(label);
        replaceTitlesIn(document.body);
        new MutationObserver((muts) => {
            for (const m of muts) {
                if (m.type === 'attributes') replaceTitle(m.target);
                else m.addedNodes.forEach(replaceTitlesIn);
            }
        }).observe(document.body, { subtree: true, childList: true, attributes: true, attributeFilter: ['title'] });
        // after a click, key press or scroll it stays hidden until you hover something else
        let dismissed = null;
        const targetOf = (e) => (e.target && e.target.closest) ? e.target.closest(TARGET) : null;
        document.addEventListener('pointerover', (e) => {
            const el = targetOf(e);
            if (el !== dismissed) dismissed = null;
            if (!el) { if (current) hide(); return; }
            if (el !== current && !dismissed) show(el);
        }, true);
        // coming back from the page to the same button fires no pointerover
        document.addEventListener('pointermove', (e) => {
            if (current || dismissed) return;
            const el = targetOf(e);
            if (el) show(el);
        }, true);
        document.addEventListener('pointerout', (e) => {
            if (!current) return;
            const to = e.relatedTarget;
            if (!to || !current.contains(to)) {
                const next = to && to.closest && to.closest(TARGET);
                if (!next) hide();
            }
        }, true);
        for (const ev of ['pointerdown', 'keydown', 'wheel'])
            document.addEventListener(ev, (e) => { dismissed = current || (ev === 'keydown' ? null : targetOf(e)); hide(); }, true);
        window.addEventListener('blur', hide);
        document.documentElement.addEventListener('pointerleave', hide);
    }

    return { placeHoverLabel, init, hide };
});
