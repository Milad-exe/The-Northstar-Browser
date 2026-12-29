"use strict";
/* The look's pickers — Settings › Appearance and the space accent popup
   (renderer/ThemePanel) draw the same three controls from this file:

   - segment(): a row of words (Dark / Light / System, Off / Subtle / Full);
   - accents(): round swatches, one per Halo accent, and a custom one;
   - wheel():   the accent wheel behind the custom swatch;
   - tints():   small two-tone tiles, one per base tint.

   Each is a radio group: one tab stop, arrow keys move AND pick (the change
   is instant and harmless, like any segmented control), Home/End jump. The
   options come from the app (`appearance-get`), never from a list here.
   Callers redraw swatches only when the mode flips (their colours change);
   otherwise they move the selection with the returned set(). */
(() => {
    const Northstar = (window.Northstar = window.Northstar || {});

    /* One radio group over `buttons`; `pick(value)` runs on a choice. */
    function radio(group, buttons, value, pick) {
        const set = (v) => {
            for (const b of buttons) {
                const on = b.dataset.v === v;
                b.classList.toggle('on', on);
                b.setAttribute('aria-checked', on ? 'true' : 'false');
                b.tabIndex = on ? 0 : -1;
            }
        };
        set(value);
        if (!buttons.some((b) => b.tabIndex === 0) && buttons[0])
            buttons[0].tabIndex = 0;
        for (const b of buttons) {
            b.addEventListener('click', () => {
                set(b.dataset.v);
                pick(b.dataset.v);
            });
        }
        group.addEventListener('keydown', (e) => {
            const i = buttons.indexOf(document.activeElement);
            if (i < 0)
                return;
            const n = buttons.length;
            const to = { ArrowRight: i + 1, ArrowDown: i + 1, ArrowLeft: i - 1, ArrowUp: i - 1, Home: 0, End: n - 1 }[e.key];
            if (to === undefined)
                return;
            e.preventDefault();
            const b = buttons[(to + n) % n];
            b.focus();
            set(b.dataset.v);
            pick(b.dataset.v);
        });
        return { set };
    }

    function segment(group, value, pick) {
        return radio(group, [...group.querySelectorAll('button[data-v]')], value, pick);
    }

    function swatchButton(v, label) {
        const b = document.createElement('button');
        b.type = 'button';
        b.dataset.v = v;
        b.setAttribute('role', 'radio');
        b.setAttribute('aria-label', label);
        return b;
    }

    const isHex = (v) => typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v);

    /* `items`: [{ id, name, dark, light }]; `mode`: 'dark' | 'light' picks
       which colour each swatch shows. `opts`:
         extra   a leading { id, name, color } choice ("follow the default");
         custom  { color } — the wheel colour in use (as this mode shows it),
                 or null; adds a trailing "Custom colour" swatch, which is
                 the one chosen whenever `value` is a #hex;
         onCustom()  that swatch was pressed (open the wheel). */
    function accents(group, items, value, mode, pick, opts = {}) {
        const { extra, custom, onCustom } = opts;
        const hadFocus = group.contains(document.activeElement);
        group.replaceChildren();
        const all = extra ? [extra, ...items] : [...items];
        if (onCustom)
            all.push({ id: 'custom', name: 'Custom colour', color: custom?.color || null, isCustom: true });
        const buttons = all.map((a) => {
            const b = swatchButton(a.id, a.name);
            b.className = 'lk-swatch';
            if (a.isCustom) {
                b.classList.add('lk-swatch-custom');
                if (a.color)
                    b.style.setProperty('--sw', a.color);
                else
                    b.classList.add('lk-swatch-empty');
            } else {
                b.style.setProperty('--sw', a.color || (mode === 'light' ? a.light : a.dark));
            }
            if (a === extra)
                b.classList.add('lk-swatch-default');
            group.appendChild(b);
            return b;
        });
        const selectedValue = (v) => (isHex(v) ? 'custom' : v);
        const ctl = radio(group, buttons, selectedValue(value), (v) => {
            if (v === 'custom')
                onCustom?.();
            else
                pick(v);
        });
        if (hadFocus)
            buttons.find((b) => b.tabIndex === 0)?.focus();
        return { set: (v) => ctl.set(selectedValue(v)) };
    }

    // ── The accent wheel ────────────────────────────────────────────────────
    /* OKLCH ⇄ sRGB, so the control works in a perceptual space: hue and
       colourfulness are picked, lightness is the app's (ns-theme `custom`:
       0.74 in dark, 0.53 in light). The preview uses the same numbers, so
       what the middle shows is what the browser will wear. */
    const WHEEL_LIGHTNESS = 0.72;        // lightness of the stored colour
    const WHEEL_CHROMA = 0.2;         // the most colourful the control goes
    const TONE_L = { dark: 0.74, light: 0.53 };
    // The ring and track show hues, not the accent: on white the accent's
    // deep lightness would read as browns and olives, so they sit lighter.
    const RING_L = { dark: 0.74, light: 0.66 };
    const srgbToLinear = (c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
    const linearToSrgb = (c) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
    function hexToCh(hex) {
        const n = parseInt(hex.slice(1), 16);
        const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((v) => srgbToLinear(v / 255));
        const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
        const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
        const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
        const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
        const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
        return { c: Math.hypot(A, B), h: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
    }
    function lchRgb(L, C, H) {
        const a = C * Math.cos((H * Math.PI) / 180), b = C * Math.sin((H * Math.PI) / 180);
        const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
        const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
        const s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3;
        const rgb = [
            4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
        ];
        return rgb.every((v) => v >= -1e-4 && v <= 1 + 1e-4) ? rgb : null;
    }
    /* OKLCH → #rrggbb, lowering chroma until it fits sRGB. */
    function lchHex(L, c, h) {
        let rgb = lchRgb(L, c, h);
        if (!rgb) {
            let lo = 0, hi = c;
            for (let i = 0; i < 20; i++) {
                const mid = (lo + hi) / 2;
                if (lchRgb(L, mid, h)) lo = mid; else hi = mid;
            }
            rgb = lchRgb(L, lo, h);
        }
        return '#' + rgb.map((v) => Math.round(linearToSrgb(Math.min(1, Math.max(0, v))) * 255).toString(16).padStart(2, '0')).join('');
    }

    /* One drag-or-arrow slider on `el`: `fromPoint(e)` reads a pointer
       position, `step(key, big)` a key; both change the state and return
       true. `show()` paints. onLive on every move, onPick when it settles. */
    function slider(el, { fromPoint, step, show, onLive, onPick }) {
        el.addEventListener('pointerdown', (e) => {
            if (e.button !== 0)
                return;
            e.preventDefault();
            el.focus({ preventScroll: true });
            el.setPointerCapture(e.pointerId);
            el.classList.add('dragging');
            fromPoint(e); show(); onLive();
        });
        el.addEventListener('pointermove', (e) => {
            if (!el.hasPointerCapture(e.pointerId))
                return;
            fromPoint(e); show(); onLive();
        });
        const end = (e) => {
            if (!el.hasPointerCapture(e.pointerId))
                return;
            el.releasePointerCapture(e.pointerId);
            el.classList.remove('dragging');
            onPick();
        };
        el.addEventListener('pointerup', end);
        el.addEventListener('pointercancel', end);
        let timer = 0;
        el.addEventListener('keydown', (e) => {
            if (!step(e.key, e.shiftKey))
                return;
            e.preventDefault();
            e.stopPropagation();
            show(); onLive();
            clearTimeout(timer);
            timer = setTimeout(onPick, 350);
        });
    }

    /* The accent wheel in `host`: a hue ring around a preview of the accent
       (with its glow, as the chrome will wear it in `mode`), and an
       Intensity slider. `hex`: where it starts. onLive(hex) while moving,
       onPick(hex) when it settles. */
    function wheel(host, hex, { mode = 'dark', onPick, onLive } = {}) {
        host.replaceChildren();
        const el = (tag, cls, attrs = {}) => {
            const n = document.createElement(tag);
            n.className = cls;
            for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
            return n;
        };
        const wrap = el('div', 'lk-wheel');
        const ring = el('div', 'lk-ring', { role: 'slider', tabindex: '0', 'aria-label': 'Hue', 'aria-valuemin': '0', 'aria-valuemax': '359' });
        const knob = el('span', 'lk-knob lk-ring-knob', { 'aria-hidden': 'true' });
        const core = el('span', 'lk-ring-core', { 'aria-hidden': 'true' });
        ring.append(core, knob);
        const side = el('div', 'lk-wheel-side');
        const label = el('div', 'lk-range-label');
        const name = el('span', '');
        name.textContent = 'Intensity';
        const pct = el('span', 'lk-range-value');
        label.append(name, pct);
        const range = el('div', 'lk-range', { role: 'slider', tabindex: '0', 'aria-label': 'Intensity', 'aria-valuemin': '0', 'aria-valuemax': '100' });
        const rknob = el('span', 'lk-knob lk-range-knob', { 'aria-hidden': 'true' });
        range.append(rknob);
        side.append(label, range);
        wrap.append(ring, side);
        host.appendChild(wrap);

        const L = TONE_L[mode] || TONE_L.dark;
        const ringLightness = RING_L[mode] || RING_L.dark;
        // The ring: every hue at full colour, at the mode's lightness.
        const stops = [];
        for (let h = 0; h <= 360; h += 10)
            stops.push(lchHex(ringLightness, WHEEL_CHROMA, h));
        ring.style.setProperty('--wheel', `conic-gradient(${stops.join(', ')})`);

        let { c, h } = hex && /^#[0-9a-f]{6}$/i.test(hex) ? hexToCh(hex) : { c: 0.15, h: 350 };
        c = Math.min(c, WHEEL_CHROMA);
        const stored = () => lchHex(WHEEL_LIGHTNESS, c, h);
        const show = () => {
            const tone = lchHex(L, c, h);
            const t = c / WHEEL_CHROMA;
            ring.style.setProperty('--h', `${h}deg`);
            knob.style.setProperty('--sw', lchHex(ringLightness, WHEEL_CHROMA, h));
            core.style.setProperty('--sw', tone);
            range.style.setProperty('--range', `linear-gradient(90deg, ${lchHex(ringLightness, 0, h)}, ${lchHex(ringLightness, WHEEL_CHROMA, h)})`);
            range.style.setProperty('--t', t);
            rknob.style.setProperty('--sw', tone);
            ring.setAttribute('aria-valuenow', String(Math.round(h)));
            range.setAttribute('aria-valuenow', String(Math.round(t * 100)));
            pct.textContent = `${Math.round(t * 100)}%`;
        };
        show();
        const previewLive = () => onLive?.(stored());
        const pick = () => onPick?.(stored());

        slider(ring, {
            fromPoint: (e) => {
                const r = ring.getBoundingClientRect();
                const x = e.clientX - (r.left + r.width / 2), y = e.clientY - (r.top + r.height / 2);
                h = ((Math.atan2(x, -y) * 180) / Math.PI + 360) % 360;
            },
            step: (key, big) => {
                const d = big ? 15 : 3;
                if (key === 'ArrowLeft' || key === 'ArrowDown') h = (h - d + 360) % 360;
                else if (key === 'ArrowRight' || key === 'ArrowUp') h = (h + d) % 360;
                else return false;
                return true;
            },
            show, onLive: previewLive, onPick: pick,
        });
        slider(range, {
            fromPoint: (e) => {
                const r = range.getBoundingClientRect();
                c = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width)) * WHEEL_CHROMA;
            },
            step: (key, big) => {
                const d = (big ? 0.1 : 0.02) * WHEEL_CHROMA;
                if (key === 'ArrowLeft' || key === 'ArrowDown') c = Math.max(0, c - d);
                else if (key === 'ArrowRight' || key === 'ArrowUp') c = Math.min(WHEEL_CHROMA, c + d);
                else if (key === 'Home') c = 0;
                else if (key === 'End') c = WHEEL_CHROMA;
                else return false;
                return true;
            },
            show, onLive: previewLive, onPick: pick,
        });
        return { focus: () => ring.focus({ preventScroll: true }) };
    }

    /* `items`: [{ id, name, dark, light, darkPage, lightPage }]. */
    function tints(group, items, value, mode, pick) {
        const hadFocus = group.contains(document.activeElement);
        group.replaceChildren();
        const buttons = items.map((t) => {
            const b = swatchButton(t.id, t.name);
            b.className = 'lk-tint';
            b.style.setProperty('--sw-shell', mode === 'light' ? t.light : t.dark);
            b.style.setProperty('--sw-page', mode === 'light' ? t.lightPage : t.darkPage);
            const chip = document.createElement('span');
            chip.className = 'lk-tint-chip';
            chip.setAttribute('aria-hidden', 'true');
            const name = document.createElement('span');
            name.className = 'lk-tint-name';
            name.textContent = t.name;
            b.append(chip, name);
            group.appendChild(b);
            return b;
        });
        const ctl = radio(group, buttons, value, pick);
        if (hadFocus)
            buttons.find((b) => b.tabIndex === 0)?.focus();
        return ctl;
    }

    Northstar.lookPicker = { segment, accents, tints, wheel, isHex };
})();
