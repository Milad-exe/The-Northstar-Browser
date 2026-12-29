// login profiles and which space uses which
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initProfileSettings = function initProfileSettings({ showToast }) {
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
            // don't redraw while someone is renaming or confirming, unless they caused it (force)
            if (!force && profList.querySelector('.prof-rename, .prof-row.confirming')) return;
            try { profData = (await window.northstarLogins.list()) || []; }
            catch (e) { window.northstarLog?.warn('settings', 'profiles: ' + e); return; }
            profList.replaceChildren(...profData.map(profileRow));
            // same order as in the sidebar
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
    };
})(window);
