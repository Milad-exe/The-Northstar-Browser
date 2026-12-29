"use strict";
// a space's own look, anything it doesn't set comes from Settings
// with no space it edits the Settings look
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
        catch (e) { /* no space, so edit the global accent */ }

        let space = null;
        if (scope) {
            try { space = ((await window.northstarProfiles.list()) || []).find(p => String(p.id) === String(scope)); }
            catch (e) { /* use the global accent */ }
        }

        const title = document.getElementById('tp-title');
        if (title && space)
            title.textContent = `Look · ${space.name}`;
        const note = document.getElementById('tp-note');
        if (note && !space)
            note.textContent = 'Used by every space that has no accent of its own';

        // Settings with the space's own values on top
        const viewOf = (now) => {
            if (!space?.look)
                return now;
            const appearance = { ...now.appearance, ...space.look };
            const mode = appearance.mode === 'system' ? (now.systemLight ? 'light' : 'dark') : appearance.mode;
            return { ...now, appearance, mode };
        };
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
        const foot = document.getElementById('tp-foot');
        // the footer changes the card's height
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
            document.getElementById('tp-wheel').dataset.glow = a.glow;
            // redraw them when the mode flips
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
        // null = follows the global accent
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
        // the wheel changes the card's height
        const fit = () => requestAnimationFrame(() => {
            // the card fills the view, so set it to auto for a moment to get its real height
            card.style.height = 'auto';
            const h = card.offsetHeight;
            card.style.height = '';
            window.overlayThemePanel?.resize?.(Math.ceil(h));
            window.scrollTo(0, 0);
        });
        let customColor = null;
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
            // nothing changed except maybe the selection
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
        // a space's accent isn't part of `appearance`, so redraw it here
        const redraw = async () => {
            try { await draw(await look.get()); }
            catch (e) { console.error('[themepanel] look:', e); }
        };
        await redraw();
        fit();
        look.onChanged((now) => { if (now) draw(now); });
        if (picker.isHex(own()))
            openWheel(false);
        // it always opens at its short height
        window.overlayAnim?.onEnter?.(fit);
        group.querySelector('[aria-checked="true"]')?.focus();

        // the page is reused, so it may be for another space now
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
// main hides the view once the exit is done
(function () {
    try {
        var card = document.getElementById('panel');
        var surfaceAnim = window.Northstar && window.Northstar.surfaceAnim;
        if (card && surfaceAnim && window.overlayAnim) {
            window.overlayAnim.onEnter(function () { surfaceAnim.enterCard(card); });
            window.overlayAnim.onLeave(function () { surfaceAnim.exitCard(card, function () { window.overlayAnim.leaveDone(); }); });
        }
    }
    catch (e) { /* the animation is optional */ }
})();
