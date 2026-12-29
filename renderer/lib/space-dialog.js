// used for new and existing spaces, nothing is saved until Create or Save
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createSpaceDialog = function createSpaceDialog(ctx) {
        const { openCtxMenu, profilePickerRows, loginProfiles, setLoginProfiles, refreshContainers } = ctx;
        let openSpaceDialog = () => { };
        function init() {
            const modal = document.getElementById('profile-rename-modal');
            const input = document.getElementById('prf-input');
            const emojiBtn = document.getElementById('prf-emoji');
            const picker = document.getElementById('prf-emoji-picker');
            const titleEl = document.getElementById('prf-title');
            const saveBtn = document.getElementById('prf-save');
            const profileBtn = document.getElementById('prf-profile');
            const profileVal = document.getElementById('prf-profile-val');
            if (!modal || !input)
                return;
            // the saved value is the icon's key (an emoji), not the drawing
            const glyphs = window.Northstar?.spaceGlyphs;
            const setEmojiField = (val) => {
                emojiBtn.dataset.emoji = val || '';
                if (glyphs) glyphs.render(emojiBtn, val || '');
                else emojiBtn.textContent = val || '';
                emojiBtn.classList.toggle('is-dot', !val);
            };
            // only built once
            if (picker && !picker.dataset.built) {
                picker.dataset.built = '1';
                const none = document.createElement('button');
                none.type = 'button'; none.className = 'emoji-opt emoji-none';
                none.setAttribute('aria-label', 'No icon (dot)'); none.tabIndex = -1;
                none.addEventListener('click', () => { setEmojiField(''); picker.classList.add('hidden'); });
                picker.appendChild(none);
                for (const [e] of (glyphs ? glyphs.CHOICES : [])) {
                    const b = document.createElement('button');
                    b.type = 'button'; b.className = 'emoji-opt'; b.tabIndex = -1;
                    glyphs.render(b, e);
                    b.setAttribute('aria-label', glyphs.labelFor(e));
                    b.addEventListener('click', () => { setEmojiField(e); picker.classList.add('hidden'); });
                    picker.appendChild(b);
                }
                // one tab stop for the whole grid, arrow keys move inside it
                window.Northstar?.keys?.rows(picker, {
                    selector: '.emoji-opt',
                    typeahead: false,
                    onEscape: () => { picker.classList.add('hidden'); emojiBtn.focus(); },
                });
            }
            emojiBtn?.addEventListener('click', (e) => { e.stopPropagation(); picker?.classList.toggle('hidden'); });
            // only applied on Save
            let profileId = 'default';
            const setProfile = (id, name) => {
                profileId = id || 'default';
                const known = loginProfiles().find(p => String(p.id) === String(profileId));
                profileVal.textContent = name || known?.name || 'Default';
            };
            profileBtn?.addEventListener('click', async (e) => {
                e.stopPropagation();
                // currentTarget is gone after the event, so read it now
                const r = e.currentTarget.getBoundingClientRect();
                try { const p = await window.containers.profiles(); if (Array.isArray(p) && p.length) setLoginProfiles(p); }
                catch (err) { window.northstarLog?.debug('renderer', 'space profile picker: ' + err); }
                openCtxMenu(r.right - 8, r.bottom + 4, profilePickerRows(profileId, setProfile));
            });
            let editing = null;   // null = creating a new one
            let startProfile = 'default';
            const isOpen = () => !modal.classList.contains('hidden');
            const close = () => {
                if (!isOpen())
                    return;
                modal.classList.add('hidden');
                picker?.classList.add('hidden');
                modal.dataset.editId = '';
                editing = null;
                try { window.focusMode.overlayClose(); }
                catch (e) { window.northstarLog?.debug('renderer', 'space dialog close: ' + e); }
            };
            const save = async () => {
                const name = input.value.trim();
                const emoji = emojiBtn?.dataset.emoji || '';
                const id = editing;
                close();
                try {
                    if (id) {
                        const patch = { name, emoji };   // no emoji = a colored dot
                        if (String(profileId) !== String(startProfile)) patch.container = profileId;
                        await window.profiles.update(id, patch);
                        if (patch.container) refreshContainers();
                        return;
                    }
                    const p = await window.profiles.create();
                    if (!p?.id) return;
                    const patch = { container: profileId, emoji };
                    if (name) patch.name = name;
                    await window.profiles.update(p.id, patch);
                    refreshContainers();
                    window.profiles.switch(p.id);
                }
                catch (e) { window.northstarLog?.warn?.('renderer', 'space dialog save: ' + e); }
            };
            // id: null = new space
            openSpaceDialog = async (id) => {
                editing = id == null ? null : String(id);
                modal.dataset.editId = editing || '';
                let p = null;
                if (editing) {
                    try { p = ((await window.profiles.list()) || []).find(x => String(x.id) === editing); }
                    catch (e) { window.northstarLog?.debug('renderer', 'space dialog: ' + e); }
                }
                titleEl.textContent = editing ? 'Edit space' : 'New space';
                saveBtn.textContent = editing ? 'Save' : 'Create';
                input.value = p?.name || '';
                setEmojiField(p?.emoji || '');
                startProfile = p?.container || 'default';
                setProfile(startProfile);
                picker?.classList.add('hidden');
                modal.classList.remove('hidden');
                // the page would cover the dialog, so hide it. take the focus too so Esc works
                try { window.focusMode.overlayOpen(); }
                catch (e) { window.northstarLog?.debug('renderer', 'space dialog: ' + e); }
                try { window.tabsUI.focusChrome(); }
                catch (e) { window.northstarLog?.debug('renderer', 'space dialog focus: ' + e); }
                input.focus(); input.select();
            };
            try { window.profiles.onRename((id) => openSpaceDialog(id)); }
            catch (e) { window.northstarLog?.debug('renderer', 'space dialog: ' + e); }
            saveBtn?.addEventListener('click', save);
            document.getElementById('prf-cancel')?.addEventListener('click', close);
            input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); save(); } });
            // closes the icon grid first if it's open
            document.addEventListener('keydown', (e) => {
                if (e.key !== 'Escape' || !isOpen())
                    return;
                e.preventDefault();
                e.stopPropagation();
                if (picker && !picker.classList.contains('hidden')) { picker.classList.add('hidden'); emojiBtn.focus(); }
                else close();
            }, true);
            modal.addEventListener('click', (e) => { if (e.target === modal) close(); });
            // clicking elsewhere in the dialog closes the grid
            modal.querySelector('.ri-card')?.addEventListener('click', (e) => {
                if (e.target !== emojiBtn && !e.target.closest('#prf-emoji-picker'))
                    picker?.classList.add('hidden');
            });
        }

        return { init, edit: (id) => openSpaceDialog(id), create: () => openSpaceDialog(null) };
    };
})(window);
