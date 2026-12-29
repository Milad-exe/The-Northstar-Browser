"use strict";
// IIFE: compiled as a classic <script>; the wrapper keeps this page's
// top-level names out of the shared global scope.
(() => {
    document.addEventListener('DOMContentLoaded', async () => {
        // ── Load settings ──────────────────────────────────────────────────────
        let settings = {};
        try {
            settings = await window.northstarSettings.get();
        }
        catch (e) { window.northstarLog?.debug('settings', 'settings: ' + e); }
        // ── Sidebar navigation (hash-driven: northstar://settings/<section>) ────
        // The section lives in location.hash so the omnibox can show it as a
        // northstar://settings/<section> url and typing one lands on that section.
        const navItems = document.querySelectorAll('.nav-item');
        const sections = document.querySelectorAll('.section');
        const VALID = ['general', 'appearance', 'focus', 'privacy', 'profiles', 'passwords', 'extensions', 'shortcuts', 'data', 'import', 'about'];
        function activateSection(section) {
            if (!VALID.includes(section))
                section = 'general';
            navItems.forEach(n => n.classList.toggle('active', n.dataset.section === section));
            sections.forEach(s => s.classList.remove('active'));
            const el = document.getElementById('section-' + section);
            if (el)
                el.classList.add('active');
            save('settingsPage', section);
        }
        function sectionFromHash() {
            const h = (location.hash || '').replace(/^#/, '').toLowerCase();
            return VALID.includes(h) ? h : null;
        }
        // Initial: a typed hash wins, else the last-used section.
        const initial = sectionFromHash() || settings.settingsPage || 'general';
        // 'general' is the bare northstar://settings (no hash); others reflect in
        // the hash so the omnibox shows the section and did-navigate-in-page fires.
        if (initial !== 'general' && (location.hash || '').replace(/^#/, '') !== initial)
            location.hash = initial;
        activateSection(initial);
        // Keyboard: each section is a Tab stop (they were click-only <li>s),
        // Enter/Space opens it, Up/Down move between sections.
        const navList = [...navItems];
        const markCurrent = () => navList.forEach(i => {
            if (i.classList.contains('active')) i.setAttribute('aria-current', 'page');
            else i.removeAttribute('aria-current');
        });
        navList.forEach((item, n) => {
            item.tabIndex = 0;
            item.setAttribute('role', 'link');
            item.setAttribute('aria-label', item.textContent.trim());
            item.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    item.click();
                }
                else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                    e.preventDefault();
                    navList[(n + (e.key === 'ArrowDown' ? 1 : navList.length - 1)) % navList.length].focus();
                }
            });
        });
        markCurrent();
        window.addEventListener('hashchange', () => setTimeout(markCurrent, 0));
        navItems.forEach(item => {
            item.addEventListener('click', () => {
                setTimeout(markCurrent, 0);
                const s = item.dataset.section;
                if (s === 'general') {
                    if (location.hash)
                        location.hash = '';
                    else
                        activateSection('general');
                }
                else
                    location.hash = s;
            });
        });
        window.addEventListener('hashchange', () => activateSection(sectionFromHash() || 'general'));
        // ── Toast helper ───────────────────────────────────────────────────────
        let toastTimer;
        function showToast(msg) {
            const t = document.getElementById('toast');
            t.textContent = msg;
            t.classList.add('show');
            clearTimeout(toastTimer);
            toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
        }
        async function save(key, value) {
            try {
                await window.northstarSettings.set(key, value);
            }
            catch (e) { window.northstarLog?.debug('settings', 'save: ' + e); }
        }
        // ── General: On startup ────────────────────────────────────────────────
        const startupRadios = document.querySelectorAll('input[name="startup"]');
        const startupVal = settings.persistAllTabs ? 'restore' : 'new-tab';
        startupRadios.forEach(r => { if (r.value === startupVal)
            r.checked = true; });
        startupRadios.forEach(r => {
            r.addEventListener('change', async () => {
                await save('persistAllTabs', r.value === 'restore');
            });
        });
        // ── General: Search engines (built-ins + the user's own) ──────────────
        const searchEngineSelect = document.getElementById('search-engine');
        const engineList = document.getElementById('engine-list');
        const engineName = document.getElementById('engine-name');
        const engineKeyword = document.getElementById('engine-keyword');
        const engineUrl = document.getElementById('engine-url');
        const engineSave = document.getElementById('engine-save');
        async function renderEngines() {
            const engines = await window.northstarEngines.list();
            const current = settings.searchEngine || 'google';
            searchEngineSelect.textContent = '';
            for (const e of engines) {
                const opt = document.createElement('option');
                opt.value = e.id;
                opt.textContent = e.name;
                searchEngineSelect.appendChild(opt);
            }
            searchEngineSelect.value = engines.some(e => e.id === current) ? current : 'google';
            engineList.textContent = '';
            for (const e of engines) {
                const row = document.createElement('div');
                row.className = 'engine-row';
                const name = document.createElement('span');
                name.className = 'name';
                name.textContent = e.name;
                row.appendChild(name);
                if (e.keyword) {
                    const kw = document.createElement('span');
                    kw.className = 'kw';
                    kw.textContent = e.keyword;
                    row.appendChild(kw);
                }
                const host = document.createElement('span');
                host.className = 'host';
                try { host.textContent = new URL(e.url.replace('%s', 'q')).hostname; }
                catch { host.textContent = ''; }
                row.appendChild(host);
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'del';
                deleteBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
                deleteBtn.title = e.builtIn ? 'Built-in engines cannot be removed' : `Remove ${e.name}`;
                deleteBtn.setAttribute('aria-label', deleteBtn.title);
                deleteBtn.disabled = !!e.builtIn;
                deleteBtn.addEventListener('click', async () => {
                    await window.northstarEngines.remove(e.id);
                    if (searchEngineSelect.value === e.id)
                        await save('searchEngine', 'google');
                    showToast(`Removed ${e.name}`);
                    renderEngines();
                });
                row.appendChild(deleteBtn);
                engineList.appendChild(row);
            }
        }
        searchEngineSelect.addEventListener('change', async () => {
            settings.searchEngine = searchEngineSelect.value;
            await save('searchEngine', searchEngineSelect.value);
            showToast('Search engine updated');
        });
        engineSave?.addEventListener('click', async () => {
            const res = await window.northstarEngines.save({
                name: engineName.value.trim(),
                keyword: engineKeyword.value.trim(),
                url: engineUrl.value.trim(),
            });
            if (!res?.ok) {
                showToast(res?.error || 'Could not add that engine');
                return;
            }
            engineName.value = engineKeyword.value = engineUrl.value = '';
            showToast('Search engine added');
            renderEngines();
        });
        renderEngines();
        // ── General: Default browser ──────────────────────────────────────────
        const defaultState = document.getElementById('default-browser-state');
        const makeDefaultBtn = document.getElementById('make-default');
        async function refreshDefaultBrowser() {
            try {
                const state = await window.userData.defaultBrowserStatus();
                if (state.isDefault) {
                    defaultState.textContent = 'Northstar is your default browser.';
                    makeDefaultBtn.classList.add('hidden');
                }
                else {
                    defaultState.textContent = 'Links from other apps open in a different browser.';
                    makeDefaultBtn.classList.remove('hidden');
                }
            }
            catch {
                defaultState.textContent = 'Could not read the current default.';
            }
        }
        makeDefaultBtn?.addEventListener('click', async () => {
            const res = await window.userData.makeDefaultBrowser();
            if (res?.openedSettings)
                showToast('Choose Northstar in the Default Apps pane');
            else
                showToast(res?.isDefault ? 'Northstar is now the default browser' : 'The system did not accept the change');
            refreshDefaultBrowser();
        });
        refreshDefaultBrowser();
        // ── Appearance: tab bar position ──────────────────────────────────────
        const tabbarRadios = document.querySelectorAll('input[name="tabbar"]');
        const tabbarVal = (settings.tabBarSide === 'top') ? 'top' : 'side';
        tabbarRadios.forEach(r => { if (r.value === tabbarVal) r.checked = true; });
        tabbarRadios.forEach(r => r.addEventListener('change', async () => {
            if (!r.checked) return;
            await save('tabBarSide', r.value);
            showToast(r.value === 'top' ? 'Tabs moved to the top' : 'Tabs moved to the sidebar');
        }));

        // ── Appearance: Essentials ────────────────────────────────────────────
        const peekToggle = document.getElementById('essentials-peek-toggle');
        if (peekToggle) {
            // Defaults to ON, so an unset value must read as checked — `!== false`
            // rather than a truthiness test.
            peekToggle.checked = settings.essentialsPeek !== false;
            peekToggle.addEventListener('change', async () => {
                await save('essentialsPeek', peekToggle.checked);
                showToast(peekToggle.checked ? 'Links preview over essentials' : 'Links open in the essential');
            });
        }
        // ── General: Performance (tab sleeping) ────────────────────────────────
        const tabSleepToggle = document.getElementById('tabsleep-toggle');
        const tabSleepMins = document.getElementById('tabsleep-mins');
        if (tabSleepToggle) {
            tabSleepToggle.checked = settings.tabSleepEnabled !== false;
            tabSleepToggle.addEventListener('change', async () => {
                await save('tabSleepEnabled', tabSleepToggle.checked);
                showToast(tabSleepToggle.checked ? 'Tab sleeping enabled' : 'Tab sleeping disabled');
            });
        }
        if (tabSleepMins) {
            tabSleepMins.value = Number(settings.tabSleepMinutes) || 30;
            tabSleepMins.addEventListener('change', async () => {
                const v = Math.max(5, Math.min(480, parseInt(tabSleepMins.value, 10) || 30));
                tabSleepMins.value = v;
                await save('tabSleepMinutes', v);
            });
        }
        // ── General: Performance (auto-archive, features/tabs/archive.js) ──────
        const archiveHours = document.getElementById('archive-hours');
        if (archiveHours) {
            archiveHours.value = String([0, 12, 24, 168].includes(Number(settings.tabArchiveHours)) ? Number(settings.tabArchiveHours) : 0);
            archiveHours.addEventListener('change', async () => {
                await save('tabArchiveHours', Number(archiveHours.value) || 0);
            });
        }
        // ── General: Performance (graphics acceleration) ──────────────────────
        // Applied at launch only, so a change offers a relaunch — and takes the
        // offer back if the switch returns to what this run started with.
        const gpuToggle = document.getElementById('gpu-toggle');
        const gpuRelaunchRow = document.getElementById('gpu-relaunch-row');
        if (gpuToggle) {
            gpuToggle.checked = settings.hardwareAcceleration !== false;
            let launchedWith = gpuToggle.checked;
            window.userData.gpuLaunchedWith?.().then((v) => {
                launchedWith = v !== false;
                gpuRelaunchRow?.classList.toggle('hidden', gpuToggle.checked === launchedWith);
            }).catch((e) => window.northstarLog?.debug('settings', 'gpu state: ' + e));
            gpuToggle.addEventListener('change', async () => {
                await save('hardwareAcceleration', gpuToggle.checked);
                gpuRelaunchRow?.classList.toggle('hidden', gpuToggle.checked === launchedWith);
            });
            document.getElementById('gpu-relaunch')?.addEventListener('click', () => window.userData.relaunch());
        }
        // ── General: Media (mini player) ───────────────────────────────────────
        const miniPlayerToggle = document.getElementById('miniplayer-toggle');
        if (miniPlayerToggle) {
            miniPlayerToggle.checked = settings.miniPlayerEnabled !== false;
            miniPlayerToggle.addEventListener('change', async () => {
                await save('miniPlayerEnabled', miniPlayerToggle.checked);
                showToast(miniPlayerToggle.checked ? 'Mini player enabled' : 'Mini player disabled');
            });
        }
        // ── Appearance: Language ───────────────────────────────────────────────
        const languageSelect = document.getElementById('language-select');
        const languageNote = document.getElementById('language-note');
        if (languageSelect) {
            (async () => {
                const locales = await window.northstarI18n.locales();
                const opts = [{ id: 'system', name: 'Match system language', coverage: 'full' }, ...locales];
                for (const loc of opts) {
                    const opt = document.createElement('option');
                    opt.value = loc.id;
                    // Say how complete a translation is rather than letting
                    // someone switch into a half-translated interface blind.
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
        // ── Appearance: Spell check ────────────────────────────────────────────
        // On/off, the languages words are checked against, and the custom
        // dictionary — for every space's session (features/spellcheck.js).
        const spellApi = window.northstarSpellcheck;
        const spellCard = document.getElementById('spellcheck-card');
        if (spellApi && spellCard) {
            const toggle = document.getElementById('spell-toggle');
            const addLang = document.getElementById('spell-add-lang');
            const langChips = document.getElementById('spell-langs');
            const wordChips = document.getElementById('spell-words');
            const wordForm = document.getElementById('spell-add-word');
            const wordInput = document.getElementById('spell-word');
            const X_ICON = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
            // "en-GB" → "English (United Kingdom)", in the interface's language.
            let names = null;
            try { names = new Intl.DisplayNames([navigator.language || 'en'], { type: 'language' }); }
            catch (e) { window.northstarLog?.debug('settings', 'DisplayNames: ' + e); }
            const nameOf = (code) => { try { return (names && names.of(code)) || code; } catch { return code; } };
            const makeChip = (label, onRemove, removeLabel) => {
                const el = document.createElement('span');
                el.className = 'spell-chip' + (onRemove ? '' : ' auto');
                const t = document.createElement('span');
                t.textContent = label;
                el.appendChild(t);
                if (onRemove) {
                    const b = document.createElement('button');
                    b.type = 'button';
                    b.innerHTML = X_ICON;
                    b.setAttribute('aria-label', removeLabel);
                    b.addEventListener('click', onRemove);
                    el.appendChild(b);
                }
                return el;
            };
            let state = null;
            const renderLangs = () => {
                spellCard.classList.toggle('off', !state.enabled);
                toggle.checked = !!state.enabled;
                // macOS: the system spell checker picks the language itself.
                document.getElementById('spell-langs-row').hidden = state.systemLanguages;
                langChips.hidden = state.systemLanguages;
                langChips.innerHTML = '';
                const chosen = state.automatic ? [] : state.languages;
                if (state.automatic) {
                    langChips.appendChild(makeChip('Automatic: ' + state.languages.map(nameOf).join(', ')));
                }
                for (const code of chosen) {
                    langChips.appendChild(makeChip(nameOf(code), async () => {
                        const next = chosen.filter(c => c !== code);
                        state = await spellApi.set({ languages: next });
                        renderLangs();
                        showToast(next.length ? 'Language removed' : 'Spell check is back to automatic');
                    }, 'Remove ' + nameOf(code)));
                }
                addLang.innerHTML = '';
                const first = document.createElement('option');
                first.value = '';
                first.textContent = 'Add a language…';
                addLang.appendChild(first);
                const options = (state.available || [])
                    .filter(c => !chosen.includes(c))
                    .map(c => ({ c, n: nameOf(c) }))
                    .sort((a, b) => a.n.localeCompare(b.n));
                for (const { c, n } of options) {
                    const o = document.createElement('option');
                    o.value = c;
                    o.textContent = n;
                    addLang.appendChild(o);
                }
                addLang.value = '';
            };
            const renderWords = async () => {
                const words = await spellApi.words();
                wordChips.innerHTML = '';
                for (const w of words) {
                    wordChips.appendChild(makeChip(w, async () => {
                        await spellApi.removeWord(w);
                        renderWords();
                    }, 'Remove ' + w + ' from the dictionary'));
                }
            };
            (async () => {
                state = await spellApi.state();
                if (!state) return;
                renderLangs();
                renderWords();
            })();
            toggle.addEventListener('change', async () => {
                state = await spellApi.set({ enabled: toggle.checked });
                renderLangs();
                showToast(toggle.checked ? 'Spell check on' : 'Spell check off');
            });
            addLang.addEventListener('change', async () => {
                const code = addLang.value;
                if (!code) return;
                // Leaving automatic: start from what automatic was using, so
                // adding one language never silently drops the others.
                const base = state.automatic ? state.languages : state.languages.slice();
                state = await spellApi.set({ languages: [...base, code] });
                renderLangs();
                showToast(nameOf(code) + ' added');
            });
            wordForm.addEventListener('submit', async (e) => {
                e.preventDefault();
                const w = wordInput.value.trim();
                if (!w || /\s/.test(w)) {
                    showToast('Add one word at a time');
                    return;
                }
                await spellApi.addWord(w);
                wordInput.value = '';
                renderWords();
            });
        }
        // ── Appearance: Look ───────────────────────────────────────────────────
        // Halo's four choices for every space (a space's own accent is set from
        // the sidebar's popup, renderer/ThemePanel). Each pick saves the whole
        // `appearance` object; the app repaints and echoes the result back, which
        // is also how a change made elsewhere (the popup, another window) lands.
        const lookApi = window.northstarAppearance;
        const picker = window.Northstar?.lookPicker;
        if (lookApi && picker && document.getElementById('look-card')) {
            let look = null;
            let controls = null;
            let drawnCustom = null;   // the wheel colour the swatch shows
            const pick = (key) => (v) => {
                if (!look || look.appearance[key] === v)
                    return;
                look.appearance = { ...look.appearance, [key]: v };
                save('appearance', look.appearance);
            };
            // The wheel opens from the Custom swatch, starting at the accent
            // in use; a turn of it is saved as that custom accent.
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
                // The wheel's preview wears the glow the chrome will.
                if (wheelHost) wheelHost.dataset.glow = a.glow;
                // Swatches show the colours of the mode on screen, so they are
                // redrawn only when it flips, or when the wheel colour (shown as
                // this mode wears it; the app sets its lightness) changes.
                const custom = picker.isHex(a.accent) ? { color: look.current?.[look.mode] } : null;
                // (Compared with what was DRAWN: pick() updates `look` before the
                // app's echo arrives.)
                const customChanged = !was || (custom?.color || null) !== drawnCustom;
                drawnCustom = custom?.color || null;
                // The wheel draws its hues at the mode's lightness.
                if (was && was.mode !== look.mode && wheelHost && !wheelHost.hidden)
                    openWheel(false);
                if (!was || was.mode !== look.mode || customChanged) {
                    controls.accent = picker.accents(document.getElementById('look-accent'), look.accents, a.accent, look.mode, pick('accent'), { custom, onCustom: () => openWheel() });
                    controls.tint = picker.tints(document.getElementById('look-tint'), look.tints, a.tint, look.mode, pick('tint'));
                    if (wheelHost && !picker.isHex(a.accent))
                        wheelHost.hidden = true;
                    else if (wheelHost?.hidden && !was)
                        openWheel(false);   // a wheel colour is in use: show where
                } else {
                    controls.accent.set(a.accent);
                    controls.tint.set(a.tint);
                }
            };
            // This window's space may have its own look (accent, mode, glow or
            // base), which wins over what is picked here: say so, with a way
            // back to this look.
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
        // ── Appearance: Bookmark bar ───────────────────────────────────────────
        // Toolbar customization — one persisted object; every key defaults to true.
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
        // We track the saved state in settings; the bookmark bar actual visibility
        // is managed by the renderer — toggling fires the same IPC the menu uses.
        bookmarkBarToggle.checked = !!settings.bookmarkBarVisible;
        bookmarkBarToggle.addEventListener('change', async () => {
            await save('bookmarkBarVisible', bookmarkBarToggle.checked);
            try {
                window.northstarSettings.toggleBookmarkBar();
            }
            catch (e) { window.northstarLog?.debug('settings', 'refreshDefaultBrowser: ' + e); }
        });
        // ── Focus: Distraction blocking ───────────────────────────────────────
        const shortformToggle = document.getElementById('shortform-toggle');
        shortformToggle.checked = !!settings.blockShortform;
        shortformToggle.addEventListener('change', async () => {
            await save('blockShortform', shortformToggle.checked);
            showToast(shortformToggle.checked ? 'Distraction blocking enabled' : 'Distraction blocking disabled');
        });
        // ── Focus: Pomodoro durations ──────────────────────────────────────────
        const fields = {
            'pom-work': { key: 'pomWork', min: 1, max: 120 },
            'pom-short': { key: 'pomShortBreak', min: 1, max: 60 },
            'pom-long': { key: 'pomLongBreak', min: 1, max: 120 },
            'pom-sessions': { key: 'pomSessions', min: 1, max: 10 },
        };
        for (const [id, { key, min, max }] of Object.entries(fields)) {
            const input = document.getElementById(id);
            input.value = settings[key] ?? input.min;
            input.addEventListener('change', async () => {
                let v = parseInt(input.value, 10);
                if (isNaN(v))
                    v = parseInt(input.min, 10);
                v = Math.max(min, Math.min(max, v));
                input.value = v;
                await save(key, v);
                showToast('Timer updated');
            });
        }
        // ── Privacy: Tracking protection ──────────────────────────────────────
        const privacyToggles = [
            { id: 'adblock-toggle', key: 'adBlockEnabled', label: 'Ad & tracker blocking' },
            { id: 'thirdparty-toggle', key: 'blockThirdPartyCookies', label: 'Third-party cookie blocking' },
            { id: 'https-toggle', key: 'httpsUpgrade', label: 'HTTPS upgrade' },
            { id: 'params-toggle', key: 'stripTrackingParams', label: 'Tracking-parameter stripping' },
            { id: 'suggest-toggle', key: 'searchSuggestions', label: 'Search suggestions' },
            { id: 'signals-toggle', key: 'privacySignals', label: 'Do Not Track / GPC signals' },
            { id: 'referrer-toggle', key: 'trimReferrer', label: 'Referrer minimization' },
        ];
        privacyToggles.forEach(({ id, key, label }) => {
            const el = document.getElementById(id);
            if (!el)
                return;
            el.checked = settings[key] !== false; // every layer defaults on
            el.addEventListener('change', async () => {
                await save(key, el.checked);
                showToast(`${label} ${el.checked ? 'on' : 'off'}`);
            });
        });
        // Live "blocked this session" counter.
        const privacyCount = document.getElementById('privacy-count');
        async function refreshPrivacyStats() {
            try {
                const s = await window.northstarSettings.privacyStats();
                if (privacyCount && s && typeof s.blocked === 'number') {
                    privacyCount.textContent = s.blocked.toLocaleString();
                }
            }
            catch (e) { window.northstarLog?.debug('settings', 'refreshPrivacyStats: ' + e); }
        }
        refreshPrivacyStats();
        setInterval(refreshPrivacyStats, 2000);
        // ── Privacy: Clear browsing data ───────────────────────────────────────
        document.getElementById('btn-clear-data')?.addEventListener('click', async () => {
            const types = {
                history: document.getElementById('cbd-history').checked,
                cookies: document.getElementById('cbd-cookies').checked,
                cache: document.getElementById('cbd-cache').checked,
                downloads: document.getElementById('cbd-downloads').checked,
            };
            if (!Object.values(types).some(Boolean)) {
                showToast('Nothing selected');
                return;
            }
            const range = document.getElementById('cbd-range').value;
            const rangeLabel = document.querySelector('#cbd-range option:checked')?.textContent || '';
            if (!confirm(`Clear the selected data (${rangeLabel})? This cannot be undone.`))
                return;
            try {
                const res = await window.northstarSettings.clearBrowsingData({ range, types });
                showToast(res?.ok ? 'Browsing data cleared' : 'Failed to clear data');
            }
            catch {
                showToast('Failed to clear data');
            }
        });
        // ── Passwords ──────────────────────────────────────────────────────────
        const pwList = document.getElementById('pw-list');
        const pwEmpty = document.getElementById('pw-empty');
        async function refreshPasswords() {
            let items = [];
            try {
                items = await window.northstarPasswords.list();
            }
            catch (e) { window.northstarLog?.debug('settings', 'refreshPasswords: ' + e); }
            pwList.innerHTML = '';
            if (pwEmpty)
                pwEmpty.style.display = items.length ? 'none' : 'block';
            for (const entry of items) {
                const row = document.createElement('div');
                row.className = 'pw-row';
                const info = document.createElement('div');
                info.className = 'pw-info';
                let host = entry.origin;
                try {
                    host = new URL(entry.origin).host;
                }
                catch (e) { window.northstarLog?.debug('settings', 'refreshPasswords: ' + e); }
                const site = document.createElement('div');
                site.className = 'pw-site';
                site.textContent = host;
                const user = document.createElement('div');
                user.className = 'pw-user';
                user.textContent = entry.username || '(no username)';
                info.appendChild(site);
                info.appendChild(user);
                const secret = document.createElement('input');
                secret.type = 'password';
                secret.value = '••••••••';
                secret.readOnly = true;
                secret.className = 'pw-secret';
                const reveal = document.createElement('button');
                reveal.className = 'btn btn-sm';
                reveal.textContent = 'Show';
                let shown = false;
                reveal.addEventListener('click', async () => {
                    shown = !shown;
                    if (shown) {
                        const pw = await window.northstarPasswords.reveal(entry.id);
                        secret.type = 'text';
                        secret.value = pw || '';
                        reveal.textContent = 'Hide';
                    }
                    else {
                        secret.type = 'password';
                        secret.value = '••••••••';
                        reveal.textContent = 'Show';
                    }
                });
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'btn btn-danger btn-sm';
                deleteBtn.textContent = 'Remove';
                deleteBtn.addEventListener('click', async () => {
                    if (!confirm(`Remove the saved password for ${host}?`))
                        return;
                    await window.northstarPasswords.remove(entry.id);
                });
                const controls = document.createElement('div');
                controls.className = 'pw-controls';
                controls.appendChild(secret);
                controls.appendChild(reveal);
                controls.appendChild(deleteBtn);
                row.appendChild(info);
                row.appendChild(controls);
                pwList.appendChild(row);
            }
        }
        window.northstarPasswords?.onChanged(() => refreshPasswords());
        refreshPasswords();
        // ── Extensions ─────────────────────────────────────────────────────────
        const extList = document.getElementById('ext-list');
        const extEmpty = document.getElementById('ext-empty');
        const extError = document.getElementById('ext-error');
        function extShowError(msg) {
            extError.textContent = msg || '';
            extError.classList.toggle('show', !!msg);
        }
        const extCount = document.getElementById('ext-count');
        async function refreshExtensions() {
            let items = [];
            try {
                items = await window.northstarExtensions.list();
            }
            catch (e) { window.northstarLog?.debug('settings', 'refreshExtensions: ' + e); }
            extList.innerHTML = '';
            extEmpty.style.display = items.length ? 'none' : 'block';
            if (extCount)
                extCount.textContent = items.length ? `(${items.length})` : '';
            for (const ext of items) {
                const row = document.createElement('div');
                row.className = 'ext-row' + (ext.enabled ? '' : ' disabled');
                const icon = document.createElement('div');
                icon.className = 'ext-icon';
                if (ext.icon) {
                    const img = document.createElement('img');
                    img.alt = '';
                    img.src = ext.icon;
                    img.onerror = () => { icon.textContent = (ext.name || '?').charAt(0).toUpperCase(); };
                    icon.appendChild(img);
                }
                else {
                    icon.textContent = (ext.name || '?').charAt(0).toUpperCase();
                }
                const info = document.createElement('div');
                info.className = 'ext-info';
                const name = document.createElement('div');
                name.className = 'ext-name';
                name.textContent = ext.name;
                const meta = document.createElement('div');
                meta.className = 'ext-meta';
                meta.textContent = (ext.version ? 'v' + ext.version : '') + (ext.enabled ? '' : ' · disabled');
                info.appendChild(name);
                if (ext.description) {
                    const desc = document.createElement('div');
                    desc.className = 'ext-desc';
                    desc.textContent = ext.description;
                    info.appendChild(desc);
                }
                info.appendChild(meta);
                const controls = document.createElement('div');
                controls.className = 'ext-controls';
                if (ext.optionsUrl) {
                    const optBtn = document.createElement('button');
                    optBtn.className = 'btn btn-sm';
                    optBtn.textContent = 'Options';
                    optBtn.disabled = !ext.enabled;
                    optBtn.addEventListener('click', () => window.northstarExtensions.openOptions(ext.id));
                    controls.appendChild(optBtn);
                }
                const toggle = document.createElement('label');
                toggle.className = 'toggle';
                toggle.title = ext.enabled ? 'Disable' : 'Enable';
                toggle.innerHTML = `<input type="checkbox" ${ext.enabled ? 'checked' : ''}><span class="switch-track"></span>`;
                toggle.querySelector('input').addEventListener('change', async (e) => {
                    await window.northstarExtensions.setEnabled(ext.id, e.target.checked);
                    refreshExtensions();
                });
                controls.appendChild(toggle);
                const removeBtn = document.createElement('button');
                removeBtn.className = 'btn btn-danger btn-sm';
                removeBtn.textContent = 'Remove';
                removeBtn.addEventListener('click', async () => {
                    if (!confirm(`Remove "${ext.name}"?`))
                        return;
                    removeBtn.disabled = true;
                    try {
                        await window.northstarExtensions.remove(ext.id);
                        showToast(`Removed "${ext.name}"`);
                    }
                    catch (err) {
                        extShowError(`Could not remove "${ext.name}": ${err.message || err}`);
                    }
                    refreshExtensions();
                });
                controls.appendChild(removeBtn);
                row.appendChild(icon);
                row.appendChild(info);
                row.appendChild(controls);
                extList.appendChild(row);
            }
        }
        // Disable the install controls while an install is running so a slow store
        // download can't be fired twice.
        const extInstallBtns = ['btn-ext-store', 'btn-ext-unpacked', 'btn-ext-crx', 'btn-ext-install-id']
            .map(id => document.getElementById(id)).filter(Boolean);
        function setExtBusy(busy) { extInstallBtns.forEach(b => { b.disabled = busy; }); }
        async function addExtension(mode) {
            extShowError('');
            setExtBusy(true);
            try {
                const res = await window.northstarExtensions.add(mode);
                if (res?.canceled)
                    return;
                if (res?.ok)
                    showToast(`Added "${res.name}"`);
                else
                    extShowError(res?.error || 'Failed to add extension');
            }
            catch (err) {
                extShowError(err.message || 'Failed to add extension');
            }
            finally {
                setExtBusy(false);
            }
        }
        document.getElementById('btn-ext-store')?.addEventListener('click', () => window.northstarExtensions.openStore());
        document.getElementById('btn-ext-unpacked')?.addEventListener('click', () => addExtension('unpacked'));
        document.getElementById('btn-ext-crx')?.addEventListener('click', () => addExtension('crx'));
        const idInput = document.getElementById('ext-id-input');
        const installIdBtn = document.getElementById('btn-ext-install-id');
        installIdBtn?.addEventListener('click', async () => {
            const val = (idInput.value || '').trim();
            if (!val)
                return;
            extShowError('');
            setExtBusy(true);
            const label = installIdBtn.textContent;
            installIdBtn.textContent = 'Installing…';
            try {
                const res = await window.northstarExtensions.installId(val);
                if (res?.ok) {
                    showToast(`Installed "${res.name}"`);
                    idInput.value = '';
                }
                else
                    extShowError(res?.error || 'Install failed');
            }
            catch (err) {
                extShowError(err.message || 'Install failed');
            }
            finally {
                setExtBusy(false);
                installIdBtn.textContent = label;
            }
        });
        idInput?.addEventListener('keydown', (e) => { if (e.key === 'Enter')
            installIdBtn.click(); });
        window.northstarExtensions?.onChanged(() => refreshExtensions());
        // Coming back to this tab re-reads the list, so it can never sit stale.
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible')
                refreshExtensions();
        });
        refreshExtensions();
        // ── Data: import / export ─────────────────────────────────────────────
        const report = (res, verb, noun) => {
            if (!res || res.canceled)
                return;
            if (!res.ok) {
                showToast(res.error || `Could not ${verb} ${noun}`);
                return;
            }
            const n = res.added ?? res.count ?? 0;
            showToast(`${verb === 'import' ? 'Imported' : 'Exported'} ${n} ${noun}${n === 1 ? '' : 's'}`);
            if (res.path)
                window.userData.reveal(res.path);
        };
        document.getElementById('import-bookmarks')?.addEventListener('click', async () => {
            report(await window.userData.importBookmarks(), 'import', 'bookmark');
        });
        document.getElementById('export-bookmarks')?.addEventListener('click', async () => {
            report(await window.userData.exportBookmarks(), 'export', 'bookmark');
        });
        document.getElementById('import-passwords')?.addEventListener('click', async () => {
            report(await window.userData.importPasswords(), 'import', 'password');
        });
        document.getElementById('export-passwords')?.addEventListener('click', async () => {
            report(await window.userData.exportPasswords(), 'export', 'password');
        });
        document.getElementById('export-history')?.addEventListener('click', async () => {
            report(await window.userData.exportHistory(), 'export', 'history entry');
        });
        // ── Import from another browser (inline; was a popup window) ─────────
        // A "Select browser" dropdown that opens into the browsers found on
        // this computer; once one is picked, what to bring over as checkboxes
        // and the result in a status line. Each browser shows its own app icon
        // when the main process could read it, else a neutral globe (never a
        // bundled brand logo).
        (async () => {
            const api = window.northstarImport;
            const $ = (id) => document.getElementById(id);
            if (!api || !$('imp-card'))
                return;
            const GLOBE = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M2.82 12A9.18 9.18 0 1 0 21.18 12A9.18 9.18 0 1 0 2.82 12Z"/><path d="M2.82 12A9.18 9.18 0 1 0 21.18 12A9.18 9.18 0 1 0 2.82 12ZM3.36 12L20.64 12M12 2.82A4.54 9.18 0 0 0 12 21.18M12 2.82A4.54 9.18 0 0 1 12 21.18"/></svg>';
            let sources = [];
            let selected = null;
            const plural = (n, one, many) => n + ' ' + (n === 1 ? one : many);
            const summary = (src) => {
                const parts = [];
                if (src.bookmarks) parts.push(plural(src.bookmarks, 'bookmark', 'bookmarks'));
                if (src.history) parts.push('history');
                if (src.engines) parts.push('search engines');
                return parts.join(' · ') || 'Nothing to import';
            };
            const types = [['bm', 'bookmarks'], ['hist', 'history'], ['eng', 'engines']];
            const updateRun = () => {
                $('imp-run').disabled = !selected || !types.some(([k]) => { const b = $('imp-t-' + k); return !b.disabled && b.checked; });
            };
            // The dropdown: open/close the list under the trigger.
            const setOpen = (open) => {
                $('imp-list').hidden = !open;
                $('imp-trigger').setAttribute('aria-expanded', String(open));
                $('imp-picker').classList.toggle('open', open);
                if (open)
                    ($('imp-list').querySelector('.imp-row.sel') || $('imp-list').querySelector('.imp-row'))?.focus();
            };
            const select = (id) => {
                selected = sources.find(x => x.id === id) || null;
                for (const row of document.querySelectorAll('.imp-row')) {
                    const on = row.dataset.id === id;
                    row.classList.toggle('sel', on);
                    row.setAttribute('aria-selected', String(on));
                    // The trigger shows the choice: the same icon and lines.
                    if (on)
                        $('imp-trigger-main').replaceChildren(...[...row.children].map(n => n.cloneNode(true)));
                }
                $('imp-types').hidden = $('imp-actions').hidden = !selected;
                if (!selected) return;
                const avail = { bm: selected.bookmarks > 0, hist: !!selected.history, eng: !!selected.engines };
                for (const [k] of types) {
                    const box = $('imp-t-' + k);
                    box.disabled = !avail[k];
                    box.checked = avail[k];
                    box.closest('.imp-type').classList.toggle('disabled', !avail[k]);
                }
                $('imp-m-bm').textContent = selected.bookmarks ? String(selected.bookmarks) : 'none';
                $('imp-m-hist').textContent = selected.history ? '' : 'none';
                $('imp-m-eng').textContent = selected.engines ? '' : 'none';
                $('imp-status').textContent = '';
                updateRun();
            };
            for (const [k] of types) $('imp-t-' + k).addEventListener('change', updateRun);
            $('imp-run').addEventListener('click', async () => {
                if (!selected) return;
                const want = types.filter(([k]) => { const b = $('imp-t-' + k); return !b.disabled && b.checked; }).map(([, t]) => t);
                const btn = $('imp-run');
                btn.disabled = true;
                btn.textContent = 'Importing…';
                $('imp-status').textContent = '';
                let res = null;
                try { res = await api.run(selected.id, want); }
                catch (e) { window.northstarLog?.debug('settings', 'import run: ' + e); }
                btn.textContent = 'Import';
                updateRun();
                if (!res || !res.ok) {
                    $('imp-status').textContent = 'Could not read ' + selected.browser + '. Close it and try again.';
                    return;
                }
                const parts = [];
                if (typeof res.bookmarks === 'number') parts.push(plural(res.bookmarks, 'bookmark', 'bookmarks'));
                if (typeof res.history === 'number') parts.push(plural(res.history, 'history entry', 'history entries'));
                if (typeof res.engines === 'number' && res.engines) parts.push(plural(res.engines, 'search engine', 'search engines'));
                $('imp-status').textContent = parts.length ? 'Imported ' + parts.join(', ') + '.' : 'Nothing new to import.';
            });
            try { sources = (await api.sources()) || []; }
            catch (e) { window.northstarLog?.debug('settings', 'import sources: ' + e); }
            $('imp-loading').hidden = true;
            if (!sources.length) { $('imp-empty').hidden = false; return; }
            const list = $('imp-list');
            for (const src of sources) {
                const row = document.createElement('button');
                row.type = 'button';
                row.className = 'imp-row';
                row.setAttribute('role', 'option');
                row.setAttribute('aria-selected', 'false');
                row.dataset.id = src.id;
                const icon = document.createElement('span');
                icon.className = 'imp-icon';
                if (src.icon && /^data:image\//.test(src.icon)) {
                    const img = document.createElement('img');
                    img.src = src.icon; img.alt = ''; img.width = 24; img.height = 24;
                    icon.appendChild(img);
                }
                else icon.innerHTML = GLOBE;
                const main = document.createElement('span');
                main.className = 'imp-main';
                const name = document.createElement('span');
                name.className = 'imp-name';
                name.textContent = src.browser + (src.profile ? ' · ' + src.profile : '');
                const meta = document.createElement('span');
                meta.className = 'imp-meta';
                meta.textContent = summary(src);
                main.append(name, meta);
                row.append(icon, main);
                row.addEventListener('click', () => {
                    select(src.id);
                    setOpen(false);
                    $('imp-trigger').focus();
                });
                list.appendChild(row);
            }
            // Nothing is chosen for you: the dropdown starts on "Select browser".
            $('imp-picker').hidden = false;
            $('imp-trigger').addEventListener('click', () => setOpen($('imp-list').hidden));
            $('imp-picker').addEventListener('keydown', (e) => {
                if (e.key === 'Escape' && !$('imp-list').hidden) {
                    e.preventDefault();
                    setOpen(false);
                    $('imp-trigger').focus();
                    return;
                }
                if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp')
                    return;
                e.preventDefault();
                if ($('imp-list').hidden) {
                    setOpen(true);
                    return;
                }
                const rows = [...list.querySelectorAll('.imp-row')];
                const i = rows.indexOf(document.activeElement);
                rows[(i + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]?.focus();
            });
            // A press anywhere else closes it, like any dropdown.
            document.addEventListener('pointerdown', (e) => {
                if (!$('imp-list').hidden && !$('imp-picker').contains(e.target))
                    setOpen(false);
            });
        })();
        // How the saved-password key is protected — stated, not assumed.
        (async () => {
            const el = document.getElementById('key-protection');
            if (!el)
                return;
            try {
                const mode = await window.userData.keyProtection();
                if (mode === 'os-keychain') {
                    el.textContent = 'Saved passwords are encrypted with a key held in your operating system\u2019s secure store.';
                    el.classList.remove('notice', 'is-warn');
                }
                else if (mode === 'file') {
                    el.textContent = 'Your operating system\u2019s secure store is unavailable, so the encryption key is protected by file permissions only. Anyone with access to your user account could read saved passwords.';
                    el.classList.add('notice', 'is-warn'); // a warning notice, not red text
                }
                else {
                    el.textContent = 'The encryption key could not be read.';
                    el.classList.add('notice', 'is-warn'); // a warning notice, not red text
                }
            }
            catch {
                el.textContent = '';
            }
        })();
        // History retention
        const historyDays = document.getElementById('history-days');
        if (historyDays) {
            historyDays.value = String(settings.historyDays ?? 90);
            historyDays.addEventListener('change', async () => {
                await save('historyDays', parseInt(historyDays.value, 10) || 0);
                showToast('History retention updated');
            });
        }
        // Session restore fidelity
        const restoreHistoryToggle = document.getElementById('restore-tab-history');
        if (restoreHistoryToggle) {
            restoreHistoryToggle.checked = settings.restoreTabHistory !== false;
            restoreHistoryToggle.addEventListener('change', () => save('restoreTabHistory', restoreHistoryToggle.checked));
        }
        const restoreWindowsToggle = document.getElementById('restore-all-windows');
        if (restoreWindowsToggle) {
            restoreWindowsToggle.checked = settings.restoreAllWindows !== false;
            restoreWindowsToggle.addEventListener('change', () => save('restoreAllWindows', restoreWindowsToggle.checked));
        }
        // Per-site zoom
        const zoomList = document.getElementById('zoom-list');
        async function renderZoom() {
            if (!zoomList)
                return;
            const rows = await window.northstarZoom.list();
            zoomList.textContent = '';
            if (!rows.length) {
                const empty = document.createElement('div');
                empty.className = 'empty-note';
                empty.textContent = 'No sites zoomed yet.';
                zoomList.appendChild(empty);
                return;
            }
            for (const r of rows) {
                const row = document.createElement('div');
                row.className = 'zoom-row';
                const origin = document.createElement('span');
                origin.className = 'origin';
                origin.textContent = r.origin;
                const pct = document.createElement('span');
                pct.className = 'pct';
                pct.textContent = r.percent + '%';
                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'del';
                deleteBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4.98 4.98L19.02 19.02M19.02 4.98L4.98 19.02"/></svg>';
                deleteBtn.title = `Reset zoom for ${r.origin}`;
                deleteBtn.addEventListener('click', async () => {
                    await window.northstarZoom.clear(r.origin);
                    renderZoom();
                });
                row.append(origin, pct, deleteBtn);
                zoomList.appendChild(row);
            }
        }
        document.getElementById('clear-zoom')?.addEventListener('click', async () => {
            await window.northstarZoom.clear(null);
            showToast('Site zoom reset');
            renderZoom();
        });
        document.getElementById('clear-cert')?.addEventListener('click', async () => {
            await window.userData.clearCertExceptions();
            showToast('Certificate exceptions forgotten');
        });
        document.getElementById('open-log')?.addEventListener('click', () => window.userData.openLog());
        renderZoom();
        // ── About: version + updates ──────────────────────────────────────────
        if (settings._version) {
            document.getElementById('about-version').textContent = 'Version ' + settings._version;
        }
        (async () => {
            const grid = document.getElementById('version-grid');
            if (!grid)
                return;
            try {
                const v = await window.userData.versions();
                // Front-and-centre: which build this actually is.
                const versionEl = document.getElementById('about-version');
                if (versionEl && (v.commit || v.mode)) {
                    const bits = ['Version ' + (v.app || settings._version || '')];
                    if (v.commit && v.commit !== 'unknown') bits.push(v.commit);
                    if (v.mode) bits.push(v.mode);
                    versionEl.textContent = bits.join(' · ');
                }
                // Meaning, not data (ui-polish rule 4): readable labels and
                // values, and nothing said twice (a dev build has no build date).
                const OS_NAMES = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
                const LABELS = {
                    app: ['Version'], commit: ['Commit'],
                    builtAt: ['Built', (x) => (x && x !== 'dev' ? new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' }).format(new Date(x)) : null)],
                    mode: ['Build', (x) => (x === 'dev' ? 'Development' : x ? x[0].toUpperCase() + x.slice(1) : null)],
                    electron: ['Electron'], chrome: ['Engine'], node: ['Node.js'],
                    platform: ['Platform', (x) => { const [os, arch] = String(x).split(' '); return (OS_NAMES[os] || os) + (arch ? ' (' + arch + ')' : ''); }],
                };
                for (const [k, val] of Object.entries(v)) {
                    const [label, fmt] = LABELS[k] || [k];
                    let shown = val;
                    try { shown = fmt ? fmt(val) : val; }
                    catch (e) { window.northstarLog?.debug('settings', 'version label: ' + e); }
                    if (shown == null || shown === '' || shown === 'unknown')
                        continue;
                    const key = document.createElement('span');
                    key.className = 'k';
                    key.textContent = label;
                    const value = document.createElement('span');
                    value.className = 'v';
                    value.textContent = shown;
                    grid.append(key, value);
                }
            }
            catch (e) { window.northstarLog?.debug('settings', 'renderZoom: ' + e); }
        })();
        // ── Profiles (who a space is signed in as) ──────────────────────────
        // One list of profiles (Default first, built in) and one of spaces with
        // the profile each uses. Rename is inline; delete asks in the row, since
        // it signs you out of every site in that profile.
        const profList = document.getElementById('prof-list');
        const profSpaces = document.getElementById('prof-spaces');
        const profAdd = document.getElementById('prof-add');
        const profAddName = document.getElementById('prof-add-name');
        const profAddBtn = document.getElementById('prof-add-btn');
        const TRASH = '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path class="i-tint" fill="currentColor" stroke="none" fill-opacity=".22" fill-rule="evenodd" d="M5.67 9.13Q5.52 7.14 7.52 7.14L16.48 7.14Q18.48 7.14 18.33 9.13L17.55 19.19Q17.4 21.18 15.4 21.18L8.6 21.18Q6.6 21.18 6.45 19.19Z"/><path d="M5.67 9.13Q5.52 7.14 7.52 7.14L16.48 7.14Q18.48 7.14 18.33 9.13L17.55 19.19Q17.4 21.18 15.4 21.18L8.6 21.18Q6.6 21.18 6.45 19.19ZM3.36 7.14L20.64 7.14M8.76 7.14L8.76 5.09A1.84 1.84 0 0 1 10.6 3.25L13.4 3.25A1.84 1.84 0 0 1 15.24 5.09L15.24 7.14M10.06 10.92L10.06 16.86M13.94 10.92L13.94 16.86"/></svg>';
        const el = (tag, cls, text) => { const n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; };
        const spaceLabel = (s) => (s.emoji ? s.emoji + ' ' : '') + s.name;
        function usedByText(p) {
            if (!p.spaces.length) return 'Not used by any space';
            const names = p.spaces.map(s => s.name);
            return 'Used by ' + (names.length <= 3 ? names.join(', ') : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`);
        }
        let profData = [];
        function profileRow(p) {
            const row = el('div', 'prof-row'); row.setAttribute('role', 'listitem');
            const dot = el('span', 'prof-dot' + (p.builtin ? ' builtin' : ''), (p.name || '?').trim().charAt(0).toUpperCase());
            if (p.color) dot.style.setProperty('--prof-color', p.color);
            dot.setAttribute('aria-hidden', 'true');
            const info = el('div', 'prof-info');
            const name = el('div', 'prof-name', p.name);
            const desc = el('div', 'prof-desc', p.builtin ? `Built in. New spaces start here. ${usedByText(p)}.` : usedByText(p));
            info.append(name, desc);
            const controls = el('div', 'prof-controls');
            row.append(dot, info, controls);
            if (p.builtin) return row;
            const renameBtn = el('button', 'btn btn-sm btn-ghost', 'Rename');
            const delBtn = el('button', 'btn btn-sm btn-ghost prof-del');
            delBtn.innerHTML = TRASH;
            delBtn.setAttribute('aria-label', `Delete ${p.name}`);
            controls.append(renameBtn, delBtn);
            renameBtn.addEventListener('click', () => {
                const input = el('input', 'text-input prof-rename');
                input.value = p.name; input.maxLength = 32;
                input.setAttribute('aria-label', `Rename ${p.name}`);
                name.replaceWith(input); input.focus(); input.select();
                let done = false;
                const finish = async (commit) => {
                    if (done) return; done = true;
                    const v = input.value.trim();
                    if (commit && v && v !== p.name) {
                        await window.northstarLogins.update(p.id, { name: v });
                        showToast(`Renamed to “${v}”`);
                    }
                    renderProfiles(true);
                };
                input.addEventListener('keydown', (e) => {
                    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
                    if (e.key === 'Escape') { e.preventDefault(); finish(false); }
                });
                input.addEventListener('blur', () => finish(true));
            });
            delBtn.addEventListener('click', () => {
                row.classList.add('confirming');
                desc.textContent = p.spaces.length
                    ? `This signs you out of every site in it. ${p.spaces.map(s => s.name).join(', ')} will use Default.`
                    : 'This signs you out of every site in it.';
                controls.textContent = '';
                const yes = el('button', 'btn btn-sm btn-danger', 'Delete profile');
                const no = el('button', 'btn btn-sm btn-ghost', 'Cancel');
                controls.append(no, yes);
                no.addEventListener('click', () => renderProfiles(true));
                yes.addEventListener('click', async () => {
                    yes.disabled = true;
                    await window.northstarLogins.remove(p.id);
                    showToast(p.spaces.length ? `Deleted “${p.name}”. Its spaces now use Default.` : `Deleted “${p.name}”`);
                    renderProfiles(true);
                });
                no.focus();
            });
            return row;
        }
        function spaceRow(s, current) {
            const row = el('div', 'prof-space-row'); row.setAttribute('role', 'listitem');
            const label = el('div', 'prof-space-name', spaceLabel(s));
            const sel = el('select');
            sel.setAttribute('aria-label', `Profile for ${s.name}`);
            for (const p of profData) {
                const o = el('option', null, p.name); o.value = p.id;
                sel.appendChild(o);
            }
            sel.value = current;
            sel.addEventListener('change', async () => {
                const to = profData.find(p => p.id === sel.value);
                await window.northstarLogins.assign(s.id, sel.value);
                showToast(`${s.name} now signs in with ${to ? to.name : 'that profile'}`);
                renderProfiles(true);
            });
            row.append(label, sel);
            return row;
        }
        async function renderProfiles(force) {
            if (!profList || !window.northstarLogins) return;
            // A broadcast mid-rename or mid-confirm would pull the row out from
            // under you; only your own actions (force) redraw then.
            if (!force && profList.querySelector('.prof-rename, .prof-row.confirming')) return;
            try { profData = (await window.northstarLogins.list()) || []; }
            catch (e) { window.northstarLog?.warn('settings', 'profiles: ' + e); return; }
            profList.replaceChildren(...profData.map(profileRow));
            // In the order the spaces sit in the sidebar, not grouped by profile.
            const spaces = profData.flatMap(p => p.spaces.map(s => ({ s, current: p.id })))
                .sort((a, b) => (a.s.order ?? 0) - (b.s.order ?? 0));
            profSpaces.replaceChildren(...spaces.map(({ s, current }) => spaceRow(s, current)));
        }
        profAddName?.addEventListener('input', () => { profAddBtn.disabled = !profAddName.value.trim(); });
        profAdd?.addEventListener('submit', async (e) => {
            e.preventDefault();
            const name = profAddName.value.trim();
            if (!name) return;
            profAddBtn.disabled = true;
            const c = await window.northstarLogins.create(name);
            profAddName.value = '';
            showToast(`Added “${c?.name || name}”. Choose it for a space below.`);
            renderProfiles(true);
        });
        window.northstarLogins?.onChanged(() => renderProfiles());
        renderProfiles();

        // ── About: updates (features/updates.js) ───────────────────────────
        // One renderer for every state, fed live by 'update-state'.
        const updateState = document.getElementById('update-state');
        const updateDetail = document.getElementById('update-detail');
        const checkBtn = document.getElementById('check-update');
        const installBtn = document.getElementById('install-update');
        const releaseBtn = document.getElementById('open-release');
        const progress = document.getElementById('update-progress');
        const progressBar = document.getElementById('update-progress-bar');
        const autoToggle = document.getElementById('auto-update');
        let releaseUrl = '';
        const DEFAULT_DETAIL = updateDetail?.textContent || '';
        function renderUpdate(s) {
            if (!s || !updateState) return;
            const show = (el, on) => el?.classList.toggle('hidden', !on);
            releaseUrl = s.url || '';
            show(installBtn, s.status === 'ready');
            show(releaseBtn, s.status === 'available' && !!releaseUrl);
            show(checkBtn, s.status !== 'ready');
            checkBtn.disabled = s.status === 'checking' || s.status === 'downloading';
            show(progress, s.status === 'downloading');
            if (progressBar) progressBar.style.transform = `scaleX(${(s.percent || 0) / 100})`;
            updateDetail.textContent = DEFAULT_DETAIL;
            switch (s.status) {
                case 'checking': updateState.textContent = 'Checking for updates…'; break;
                case 'current': updateState.textContent = `Northstar ${s.current} is up to date.`; break;
                case 'downloading': updateState.textContent = `Downloading Northstar ${s.latest}… ${s.percent || 0}%`; break;
                case 'ready':
                    updateState.textContent = `Northstar ${s.latest} is ready to install.`;
                    updateDetail.textContent = 'Relaunch now, or it installs the next time you quit. Your tabs come back.';
                    break;
                case 'available':
                    updateState.textContent = `Version ${s.latest} is available. You have ${s.current}.`;
                    updateDetail.textContent = 'This build cannot update itself. Download the new version from the release page.';
                    break;
                case 'error': updateState.textContent = s.error || 'Could not check for updates.'; break;
                default: updateState.textContent = `Version ${s.current}.`;
            }
            if (autoToggle) autoToggle.checked = s.auto !== false;
        }
        checkBtn?.addEventListener('click', async () => renderUpdate(await window.userData.checkUpdate(true)));
        installBtn?.addEventListener('click', () => window.userData.installUpdate());
        releaseBtn?.addEventListener('click', () => { if (releaseUrl) window.userData.openRelease(releaseUrl); });
        document.getElementById('open-privacy')?.addEventListener('click', () =>
            window.userData.openRelease('https://github.com/Milad-exe/The-Northstar-Browser/blob/main/PRIVACY.md'));
        document.getElementById('open-notices')?.addEventListener('click', () => window.userData.openNotices());
        autoToggle?.addEventListener('change', async () => {
            await save('autoUpdate', autoToggle.checked);
            showToast(autoToggle.checked ? 'Northstar will update automatically' : 'Automatic updates are off');
        });
        window.userData.onUpdateState?.(renderUpdate);
        window.userData.updateState?.().then(renderUpdate).catch((e) => window.northstarLog?.debug('settings', 'update state: ' + e));

        // ── Shortcuts (features/commands.js shortcutSheet / customShortcuts) ──
        initShortcuts();
        function initShortcuts() {
            const list = document.getElementById('sc-list');
            const search = document.getElementById('sc-search');
            if (!list || !window.northstarSettings.shortcutSheet)
                return;
            const isMac = /Mac/i.test(navigator.platform);
            let sheet = [];
            let recording = null; // { id, index, button }
            const formatShortcut = (a) => String(a).split('+').map((p) => ({
                CmdOrCtrl: isMac ? '⌘' : 'Ctrl', Cmd: '⌘', Ctrl: 'Ctrl', Alt: isMac ? '⌥' : 'Alt', Shift: isMac ? '⇧' : 'Shift',
                Plus: '+', Escape: 'Esc', Left: '←', Right: '→', Up: '↑', Down: '↓', Delete: 'Del',
            }[p] || p)).join(isMac ? '' : '+');
            const normalizeShortcut = (a) => String(a).split('+').map((p) => p.toLowerCase()).map((p) => (p === 'cmdorctrl' ? 'ctrl' : p)).sort().join('+');
            const customShortcuts = () => ({ ...(settings.customShortcuts || {}) });
            async function load() {
                try { sheet = await window.northstarSettings.shortcutSheet(); }
                catch (e) { window.northstarLog?.warn('settings', 'shortcut sheet: ' + e); sheet = []; }
                render();
            }
            async function store(next) {
                settings.customShortcuts = next;
                await save('customShortcuts', next);
                await load();
            }
            function setKeys(id, keys) {
                const o = customShortcuts();
                o[id] = keys;
                return store(o);
            }
            function resetOne(id) {
                const o = customShortcuts();
                delete o[id];
                return store(o);
            }
            /** Keyboard event → accelerator ('CmdOrCtrl+Shift+K'), or null for a bare modifier. */
            function acceleratorFrom(e) {
                const k = e.key;
                if (['Control', 'Shift', 'Alt', 'Meta', 'OS'].includes(k))
                    return null;
                const code = e.code || '';
                let key = /^Key[A-Z]$/.test(code) ? code.slice(3) : /^Digit\d$/.test(code) ? code.slice(5)
                    : /^F\d{1,2}$/.test(k) ? k
                    : ({ ArrowLeft: 'Left', ArrowRight: 'Right', ArrowUp: 'Up', ArrowDown: 'Down', ' ': 'Space', '+': 'Plus', '=': '=' }[k] || k);
                if (key.length === 1) key = key.toUpperCase();
                const mods = [];
                if (e.ctrlKey || e.metaKey) mods.push('CmdOrCtrl');
                if (e.altKey) mods.push('Alt');
                if (e.shiftKey) mods.push('Shift');
                return [...mods, key].join('+');
            }
            function stopRecording() {
                if (!recording)
                    return;
                recording.button.classList.remove('recording');
                recording = null;
                window.northstarSettings.shortcutRecording?.(false);
                render();
            }
            function startRecording(id, index, button) {
                stopRecording();
                recording = { id, index, button };
                button.classList.add('recording');
                button.textContent = 'Press keys…';
                window.northstarSettings.shortcutRecording?.(true);
                button.focus();
            }
            document.addEventListener('keydown', async (e) => {
                if (!recording)
                    return;
                e.preventDefault();
                e.stopPropagation();
                const { id, index } = recording;
                if (e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
                    stopRecording();
                    return;
                }
                const row = sheet.find((r) => r.id === id);
                const keys = [...(row?.keys || [])];
                if (e.key === 'Backspace' && !e.ctrlKey && !e.altKey && !e.metaKey) {
                    keys.splice(index, 1);
                    stopRecording();
                    await setKeys(id, keys);
                    showToast('Shortcut removed');
                    return;
                }
                const a = acceleratorFrom(e);
                if (!a)
                    return; // still holding modifiers
                const plain = !(e.ctrlKey || e.metaKey || e.altKey) && !/^F\d{1,2}$/.test(e.key);
                if (plain) {
                    recording.button.textContent = 'Add Ctrl or Alt';
                    return;
                }
                keys[index] = a;
                const other = sheet.find((r) => r.id !== id && r.keys.some((k) => normalizeShortcut(k) === normalizeShortcut(a)));
                stopRecording();
                await setKeys(id, [...new Set(keys)]);
                showToast(other ? `${formatShortcut(a)} now does "${row?.label}" instead of "${other.label}"` : `${row?.label}: ${formatShortcut(a)}`);
            }, true);
            function keyButton(row, key, index) {
                const b = document.createElement('button');
                b.type = 'button';
                b.className = 'sc-key' + (key ? '' : ' none');
                b.textContent = key ? formatShortcut(key) : 'Add key';
                b.setAttribute('aria-label', key ? `${row.label}: ${formatShortcut(key)}. Change` : `Add a key for ${row.label}`);
                b.addEventListener('click', () => startRecording(row.id, index, b));
                return b;
            }
            function render() {
                const q = (search.value || '').trim().toLowerCase();
                list.textContent = '';
                const rows = sheet.filter((r) => !q || r.label.toLowerCase().includes(q) ||
                    r.keys.some((k) => formatShortcut(k).toLowerCase().includes(q) || k.toLowerCase().includes(q)));
                if (!rows.length) {
                    const empty = document.createElement('div');
                    empty.className = 'sc-note';
                    empty.textContent = q ? 'No shortcut matches that.' : 'No shortcuts.';
                    list.append(empty);
                    return;
                }
                const groups = new Map();
                for (const r of rows) {
                    if (!groups.has(r.group)) groups.set(r.group, []);
                    groups.get(r.group).push(r);
                }
                for (const [name, items] of groups) {
                    const g = document.createElement('div');
                    g.className = 'sc-group';
                    const t = document.createElement('div');
                    t.className = 'sc-group-title';
                    t.textContent = name;
                    g.append(t);
                    for (const r of items) {
                        const el = document.createElement('div');
                        el.className = 'sc-row';
                        const label = document.createElement('span');
                        label.className = 'sc-label';
                        label.textContent = r.label;
                        const keys = document.createElement('span');
                        keys.className = 'sc-keys';
                        r.keys.forEach((k, i) => keys.append(keyButton(r, k, i)));
                        if (r.keys.length < 3) {
                            const add = keyButton(r, '', r.keys.length);
                            if (!r.keys.length) add.classList.add('only');
                            keys.append(add);
                        }
                        const reset = document.createElement('button');
                        reset.type = 'button';
                        reset.className = 'sc-reset';
                        reset.hidden = !r.custom;
                        reset.setAttribute('aria-label', `Reset ${r.label}`);
                        reset.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2.82 12A9.18 9.18 0 1 0 5.09 5.95L3.07 7.65M2.82 2.93L2.82 6.9Q2.82 7.9 3.82 7.9L7.79 7.9"/></svg>';
                        reset.addEventListener('click', async () => { await resetOne(r.id); showToast(`${r.label}: back to its usual key`); });
                        el.append(label, keys, reset);
                        g.append(el);
                    }
                    list.append(g);
                }
            }
            search.addEventListener('input', render);
            document.getElementById('sc-reset-all')?.addEventListener('click', async () => {
                await store({});
                showToast('Every shortcut is back to its usual key');
            });
            load();
        }
    });
})();
