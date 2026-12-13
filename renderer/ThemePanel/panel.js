"use strict";
/* A space's look, opened from its menu: the accent it wears (the space's
   `theme`; null follows the accent chosen in Settings) and its own mode,
   glow and base (the space's `look`; what it leaves out follows Settings).
   With no space in scope it edits the Settings look instead. */
(() => {
    const look = window.northstarAppearance;
    const picker = window.Northstar?.lookPicker;
    if (!look || !picker)
        return;

    const close = () => window.overlayThemePanel?.close();
    const FOLLOW = 'default';

    (async () => {
        let scope = null;
        try { scope = (await window.overlayThemePanel?.context())?.scope || null; }
        catch (e) { /* no space: edit the global accent */ }

        let space = null;
        if (scope) {
            try { space = ((await window.northstarProfiles.list()) || []).find(p => String(p.id) === String(scope)); }
            catch (e) { /* fall back to the global accent */ }
        }

        const title = document.getElementById('tp-title');
        if (title && space)
            title.textContent = `Look · ${space.name}`;
        const note = document.getElementById('tp-note');
        if (note && !space)
            note.textContent = 'Used by every space that has no accent of its own';

        // What the space shows: Settings' look with the space's own laid over
        // it, and the mode that resolves to.
        const viewOf = (now) => {
            if (!space?.look)
                return now;
            const appearance = { ...now.appearance, ...space.look };
            const mode = appearance.mode === 'system' ? (now.systemLight ? 'light' : 'dark') : appearance.mode;
            return { ...now, appearance, mode };
        };
        // Mode, glow and base: the space's own once picked here.
        const shared = {};
        const pickShared = (key) => (v) => {
            if (!shown || shown.appearance[key] === v)
                return;
            shown = { ...shown, appearance: { ...shown.appearance, [key]: v } };
            if (space) {
                const own = { ...(space.look || {}), [key]: v };
                space = { ...space, look: own };
                window.northstarProfiles.update(space.id, { look: own }).then(redraw);
            } else {
                window.northstarSettings.set('appearance', shown.appearance);
            }
        };
        // Give the whole look back to Settings.
        const foot = document.getElementById('tp-foot');
        // The view is sized to the card: refit when the footer comes or goes.
        // (fit is declared below; showFoot only runs after setup.)
        const showFoot = () => {
            const hide = !(space && (space.theme || space.look));
            if (!foot || foot.hidden === hide)
                return;
            foot.hidden = hide;
            fit();
        };
        document.getElementById('tp-reset')?.addEventListener('click', () => {
            if (!space)
                return;
            space = { ...space, theme: null, look: null };
            showFoot();
            window.northstarProfiles.update(space.id, { theme: null, look: null }).then(redraw);
        });
        let sharedMode = null;
        const drawShared = (now) => {
            const a = now.appearance;
            if (!shared.mode) {
                shared.mode = picker.segment(document.getElementById('tp-mode'), a.mode, pickShared('mode'));
                shared.glow = picker.segment(document.getElementById('tp-glow'), a.glow, pickShared('glow'));
            } else {
                shared.mode.set(a.mode);
                shared.glow.set(a.glow);
            }
            // The wheel's preview wears the glow the chrome will.
            document.getElementById('tp-wheel').dataset.glow = a.glow;
            // The base tiles show the mode on screen: redrawn when it flips.
            if (sharedMode !== now.mode) {
                sharedMode = now.mode;
                shared.tint = picker.tints(document.getElementById('tp-tint'), now.tints, a.tint, now.mode, pickShared('tint'));
            } else {
                shared.tint.set(a.tint);
            }
        };
        const group = document.getElementById('tp-accent');
        const wheelHost = document.getElementById('tp-wheel');
        const card = document.getElementById('panel');
        let shown = null;
        let ctl = null;
        // What this panel edits: the space's own accent (null follows the
        // global one), or with no space the global accent.
        const own = () => (space ? space.theme || null : shown?.appearance.accent);
        const chosen = (now) => {
            if (!space)
                return now.appearance.accent;
            const t = space.theme;
            return t && (picker.isHex(t) || now.accents.some(x => x.id === t)) ? t : FOLLOW;
        };
        const save = async (v) => {
            if (space) {
                const id = v === FOLLOW ? null : v;
                space = { ...space, theme: id };
                await window.northstarProfiles.update(space.id, { theme: id });
            } else {
                await window.northstarSettings.set('appearance', { ...shown.appearance, accent: v });
            }
        };
        // The view is only as tall as the card; fit it when the wheel shows.
        const fit = () => requestAnimationFrame(() => {
            // Measured in page terms (the gutter above the card is mirrored
            // below it), so a scrolled panel still asks for its full height.
            // The card fills the view, so its natural height is read with
            // that lifted for a moment.
            const top = card.offsetTop;
            card.style.height = 'auto';
            const h = card.offsetHeight;
            card.style.height = '';
            window.overlayThemePanel?.resize?.(Math.ceil(top + h + top));
            window.scrollTo(0, 0);
        });
        let customColor = null;   // the wheel colour as this mode wears it
        const openWheel = (pickNow) => {
            const cur = own();
            const start = picker.isHex(cur) ? cur : shown?.current?.dark;
            wheelHost.hidden = false;
            const w = picker.wheel(wheelHost, start, {
                mode: shown?.mode,
                onLive: (hex) => {
                    const b = group.querySelector('.lk-swatch-custom');
                    b?.classList.remove('lk-swatch-empty');
                    b?.style.setProperty('--sw', hex);
                },
                onPick: (hex) => save(hex).then(redraw),
            });
            fit();
            if (pickNow) {
                if (!picker.isHex(cur) && start)
                    save(start).then(redraw);
                w.focus();
            }
        };
        const closeWheel = () => {
            if (wheelHost.hidden)
                return;
            wheelHost.hidden = true;
            wheelHost.replaceChildren();
            fit();
        };
        const draw = async (raw) => {
            const now = viewOf(raw);
            const a = now.appearance;
            drawShared(now);
            showFoot();
            const cur = space ? space.theme : a.accent;
            const custom = picker.isHex(cur);
            let color = null;
            if (custom) {
                try { color = (space ? await look.accent(cur) : now.current)?.[now.mode] || null; }
                catch (e) { console.error('[themepanel] accent:', e); }
            }
            // Same mode, default accent and wheel colour: only the selection can have moved.
            if (shown && shown.mode === now.mode && shown.appearance.accent === a.accent && color === customColor) {
                ctl.set(chosen(now));
                shown = now;
                if (!custom) closeWheel();
                return;
            }
            shown = now;
            customColor = color;
            const global = now.current || now.accents[0];
            const opts = { custom: custom ? { color } : null, onCustom: () => openWheel(true) };
            if (space)
                opts.extra = { id: FOLLOW, name: `Default (${global.name})`, color: now.mode === 'light' ? global.light : global.dark };
            ctl = picker.accents(group, now.accents, chosen(now), now.mode, (v) => { closeWheel(); save(v); }, opts);
            if (!custom)
                closeWheel();
        };
        // A space's accent is not part of `appearance`, so its own changes
        // redraw from here.
        const redraw = async () => {
            try { await draw(await look.get()); }
            catch (e) { console.error('[themepanel] look:', e); }
        };
        await redraw();
        fit();
        look.onChanged((now) => { if (now) draw(now); });
        if (picker.isHex(own()))
            openWheel(false);
        // Each show starts the view at its short height: fit it again.
        window.overlayAnim?.onEnter?.(fit);
        group.querySelector('[aria-checked="true"]')?.focus();

        // Reopened for a DIFFERENT space without the page reloading.
        window.overlayThemePanel?.onScope?.((next) => {
            if ((next || null) === scope)
                return;
            scope = next || null;
            location.reload();
        });
    })();

    document.getElementById('tp-close')?.addEventListener('click', close);

    document.addEventListener('keydown', (e) => {
        if (e.key !== 'Escape' && e.key !== 'Enter')
            return;
        e.preventDefault();
        close();
    }, true);
})();
// Overlay enter/exit motion (P1-6): fade the card in on show, play the close
// fade on hide then let main hide the view. No-ops cleanly if the bits are
// missing (card stays visible), and collapses under reduced motion.
(function () {
    try {
        var card = document.getElementById('panel');
        var SA = window.Northstar && window.Northstar.surfaceAnim;
        if (card && SA && window.overlayAnim) {
            window.overlayAnim.onEnter(function () { SA.enterCard(card); });
            window.overlayAnim.onLeave(function () { SA.exitCard(card, function () { window.overlayAnim.leaveDone(); }); });
        }
    }
    catch (e) { /* animation is non-essential */ }
})();
