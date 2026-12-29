// importing from another browser or a file, exporting, and how saved passwords are protected
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initImportSettings = function initImportSettings({ showToast }) {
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
        // on the Data page and on Import & export
        for (const button of document.querySelectorAll('.export-history')) {
            button.addEventListener('click', async () => {
                report(await window.userData.exportHistory(), 'export', 'history entry');
            });
        }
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
            // nothing is picked at first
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
            document.addEventListener('pointerdown', (e) => {
                if (!$('imp-list').hidden && !$('imp-picker').contains(e.target))
                    setOpen(false);
            });
        })();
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
                    el.classList.add('notice', 'is-warn');
                }
                else {
                    el.textContent = 'The encryption key could not be read.';
                    el.classList.add('notice', 'is-warn');
                }
            }
            catch {
                el.textContent = '';
            }
        })();
    };
})(window);
