// the look, tabs on the side or on top, language and toolbar buttons
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initAppearanceSettings = async function initAppearanceSettings({ settings, save, showToast }) {
        const tabbarRadios = document.querySelectorAll('input[name="tabbar"]');
        const tabbarVal = (settings.tabBarSide === 'top') ? 'top' : 'side';
        tabbarRadios.forEach(r => { if (r.value === tabbarVal) r.checked = true; });
        tabbarRadios.forEach(r => r.addEventListener('change', async () => {
            if (!r.checked) return;
            await save('tabBarSide', r.value);
            showToast(r.value === 'top' ? 'Tabs moved to the top' : 'Tabs moved to the sidebar');
        }));

        const peekToggle = document.getElementById('essentials-peek-toggle');
        if (peekToggle) {
            // on by default, so undefined counts as on
            peekToggle.checked = settings.essentialsPeek !== false;
            peekToggle.addEventListener('change', async () => {
                await save('essentialsPeek', peekToggle.checked);
                showToast(peekToggle.checked ? 'Links preview over essentials' : 'Links open in the essential');
            });
        }

        const languageSelect = document.getElementById('language-select');
        const languageNote = document.getElementById('language-note');
        if (languageSelect) {
            (async () => {
                const locales = await window.northstarI18n.locales();
                const opts = [{ id: 'system', name: 'Match system language', coverage: 'full' }, ...locales];
                for (const loc of opts) {
                    const opt = document.createElement('option');
                    opt.value = loc.id;
                    // so you know before switching
                    opt.textContent = loc.coverage === 'partial' ? `${loc.name} (partial)` : loc.name;
                    languageSelect.appendChild(opt);
                }
                languageSelect.value = settings.language || 'system';
                const describe = () => {
                    const chosen = opts.find(o => o.id === languageSelect.value);
                    languageNote.textContent = chosen && chosen.coverage === 'partial'
                        ? 'Parts of the interface that have not been translated yet stay in English.'
                        : '';
                };
                describe();
                languageSelect.addEventListener('change', async () => {
                    await window.northstarI18n.set(languageSelect.value);
                    describe();
                    showToast('Language updated');
                });
            })();
        }

        const tbToggles = document.querySelectorAll('.tb-toggle');
        if (tbToggles.length) {
            const tbConfig = Object.assign({}, settings.utilityBar || {});
            tbToggles.forEach((cb) => {
                const key = cb.dataset.key;
                cb.checked = tbConfig[key] !== false;
                cb.addEventListener('change', async () => {
                    tbConfig[key] = cb.checked;
                    await save('utilityBar', tbConfig);
                });
            });
        }
        const bookmarkBarToggle = document.getElementById('bookmark-bar-toggle');
        // this only shows the saved value, the chrome shows and hides the bar itself
        bookmarkBarToggle.checked = !!settings.bookmarkBarVisible;
        bookmarkBarToggle.addEventListener('change', async () => {
            await save('bookmarkBarVisible', bookmarkBarToggle.checked);
            try {
                window.northstarSettings.toggleBookmarkBar();
            }
            catch (e) { window.northstarLog?.debug('settings', 'refreshDefaultBrowser: ' + e); }
        });

        const lookApi = window.northstarAppearance;
        const picker = window.Northstar?.lookPicker;
        if (lookApi && picker && document.getElementById('look-card')) {
            let look = null;
            let controls = null;
            let drawnCustom = null;
            const pick = (key) => (v) => {
                if (!look || look.appearance[key] === v)
                    return;
                look.appearance = { ...look.appearance, [key]: v };
                save('appearance', look.appearance);
            };
            const wheelHost = document.getElementById('look-wheel');
            const openWheel = (pickNow = true) => {
                if (!look || !wheelHost)
                    return;
                const a = look.appearance;
                const start = picker.isHex(a.accent) ? a.accent : look.current?.dark;
                wheelHost.hidden = false;
                const customSwatch = () => document.querySelector('#look-accent .lk-swatch-custom');
                const w = picker.wheel(wheelHost, start, {
                    mode: look.mode,
                    onLive: (hex) => { const b = customSwatch(); b?.classList.remove('lk-swatch-empty'); b?.style.setProperty('--sw', hex); },
                    onPick: (hex) => pick('accent')(hex),
                });
                if (!pickNow)
                    return;
                if (!picker.isHex(a.accent) && start)
                    pick('accent')(start);
                w.focus();
            };
            const draw = (next) => {
                const was = look;
                look = next;
                const a = look.appearance;
                if (!was) {
                    controls = {
                        mode: picker.segment(document.getElementById('look-mode'), a.mode, pick('mode')),
                        glow: picker.segment(document.getElementById('look-glow'), a.glow, pick('glow')),
                    };
                } else {
                    controls.mode.set(a.mode);
                    controls.glow.set(a.glow);
                }
                if (wheelHost) wheelHost.dataset.glow = a.glow;
                // only redraw them when the mode or the custom color changes
                const custom = picker.isHex(a.accent) ? { color: look.current?.[look.mode] } : null;
                // compare with what was drawn, `look` is already updated by the time main answers
                const customChanged = !was || (custom?.color || null) !== drawnCustom;
                drawnCustom = custom?.color || null;
                if (was && was.mode !== look.mode && wheelHost && !wheelHost.hidden)
                    openWheel(false);
                if (!was || was.mode !== look.mode || customChanged) {
                    controls.accent = picker.accents(document.getElementById('look-accent'), look.accents, a.accent, look.mode, pick('accent'), { custom, onCustom: () => openWheel() });
                    controls.tint = picker.tints(document.getElementById('look-tint'), look.tints, a.tint, look.mode, pick('tint'));
                    if (wheelHost && !picker.isHex(a.accent))
                        wheelHost.hidden = true;
                    else if (wheelHost?.hidden && !was)
                        openWheel(false);
                } else {
                    controls.accent.set(a.accent);
                    controls.tint.set(a.tint);
                }
            };
            // the current space can have its own look, which wins over this page
            const override = document.getElementById('look-override');
            let overrideSpace = null;
            const checkOverride = async () => {
                if (!override)
                    return;
                try {
                    const space = await window.northstarProfiles?.current?.();
                    const own = space?.theme ? await lookApi.accent?.(space.theme) : null;
                    const has = !!(own || space?.look);
                    overrideSpace = has ? space : null;
                    override.hidden = !has;
                    if (has) {
                        const dot = override.querySelector('.look-override-dot');
                        dot.hidden = !own;
                        if (own) dot.style.setProperty('--sw', own[look?.mode === 'light' ? 'light' : 'dark']);
                        document.getElementById('look-override-text').textContent =
                            `${space.name || 'This space'} has its own look, so some of what you pick here doesn't show in it`;
                    }
                }
                catch (e) { window.northstarLog?.debug('settings', 'look override: ' + e); }
            };
            document.getElementById('look-override-clear')?.addEventListener('click', async () => {
                if (!overrideSpace)
                    return;
                try { await window.northstarProfiles.update(overrideSpace.id, { theme: null, look: null }); }
                catch (e) { window.northstarLog?.warn?.('settings', 'look override: ' + e); }
                checkOverride();
            });
            try { draw(await lookApi.get()); }
            catch (e) { window.northstarLog?.debug('settings', 'look: ' + e); }
            checkOverride();
            lookApi.onChanged((next) => { if (next) { draw(next); checkOverride(); } });
            window.northstarProfiles?.onSpacesChanged?.(checkOverride);
        }
    };
})(window);
