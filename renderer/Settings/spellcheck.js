// spell check languages and the words you added
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initSpellcheckSettings = function initSpellcheckSettings({ showToast }) {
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
            // "en-GB" -> "English (United Kingdom)"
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
                // macOS picks the language itself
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
                // start from the languages automatic was using, otherwise adding one drops the rest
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
    };
})(window);
