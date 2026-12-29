// the keyboard shortcuts and recording new ones
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.initShortcutSettings = function initShortcutSettings({ settings, save, showToast }) {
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
        // 'CmdOrCtrl+Shift+K', or null if only modifiers are held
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
                return; // only modifiers so far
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
    };
})(window);
