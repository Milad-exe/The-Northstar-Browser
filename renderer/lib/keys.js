// keyboard navigation for the panels: arrows, Home/End, Enter, Escape and jumping
// to a row by its first letter
// the whole list is one tab stop
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports)
        module.exports = api;
    root.Northstar = root.Northstar || {};
    root.Northstar.keys = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const visible = (el) => el.offsetParent !== null && !el.hasAttribute('disabled');

    // selector: which elements are rows, typeahead is on by default
    function rows(root, opts) {
        if (!root)
            return;
        const { selector, onEscape, focusFirst = false, typeahead = true } = opts || {};
        const list = () => [...root.querySelectorAll(selector)].filter(visible);

        const focusAt = (items, i) => {
            const next = items[(i + items.length) % items.length];
            if (!next)
                return;
            for (const el of items)
                el.tabIndex = -1;
            next.tabIndex = 0;
            next.focus();
        };
        const sync = () => {
            const items = list();
            if (!items.length)
                return items;
            const focused = items.findIndex(el => el === document.activeElement);
            for (const el of items)
                el.tabIndex = -1;
            items[focused === -1 ? 0 : focused].tabIndex = 0;
            return items;
        };

        root.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') {
                if (onEscape) {
                    e.preventDefault();
                    onEscape();
                }
                return;
            }
            const items = list();
            if (!items.length)
                return;
            const i = items.findIndex(el => el === document.activeElement || el.contains(document.activeElement));
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault();
                focusAt(items, i === -1 ? 0 : i + (e.key === 'ArrowDown' ? 1 : -1));
            }
            else if (e.key === 'Home' || e.key === 'End') {
                e.preventDefault();
                focusAt(items, e.key === 'Home' ? 0 : items.length - 1);
            }
            else if (typeahead && e.key.length === 1 && /\S/.test(e.key) && !e.metaKey && !e.ctrlKey && !e.altKey) {
                const ch = e.key.toLowerCase();
                const from = (i === -1 ? 0 : i + 1);
                const order = [...items.slice(from), ...items.slice(0, from)];
                // skip the emoji in the icon column
                const labelOf = (el) => (el.querySelector('.row-title') || el).textContent || '';
                const hit = order.find(el => labelOf(el).trim().toLowerCase().startsWith(ch));
                if (hit) {
                    e.preventDefault();
                    focusAt(items, items.indexOf(hit));
                }
            }
        });

        const items = sync();
        if (focusFirst && items.length)
            focusAt(items, 0);
    }

    // 'CmdOrCtrl+Shift+N' -> "Ctrl+Shift+N", or "⇧⌘N" on macOS
    // only for display, features/shortcuts.js does the binding
    const KEY_NAMES = { plus: '+', left: '←', right: '→', up: '↑', down: '↓', return: 'Enter', enter: 'Enter', esc: 'Esc', escape: 'Esc', space: 'Space', delete: 'Del', tab: 'Tab', pageup: 'PgUp', pagedown: 'PgDn' };
    function formatAccelerator(accelerator, platform) {
        const parts = String(accelerator || '').split('+').map(p => p.trim());
        // "Ctrl++" splits into an empty part, that's the + key
        if (parts.length > 1 && parts[parts.length - 1] === '' ) { parts.pop(); parts[parts.length - 1] = 'Plus'; }
        if (!parts.length || !parts[0])
            return '';
        const isMac = platform === 'darwin';
        const mods = { ctrl: false, alt: false, shift: false, cmd: false };
        let key = '';
        for (const raw of parts) {
            const p = raw.toLowerCase();
            if (p === 'cmdorctrl' || p === 'commandorcontrol') isMac ? (mods.cmd = true) : (mods.ctrl = true);
            else if (p === 'cmd' || p === 'command' || p === 'meta' || p === 'super') mods.cmd = true;
            else if (p === 'ctrl' || p === 'control') mods.ctrl = true;
            else if (p === 'alt' || p === 'option' || p === 'altgr') mods.alt = true;
            else if (p === 'shift') mods.shift = true;
            else key = KEY_NAMES[p] || (raw.length === 1 ? raw.toUpperCase() : raw);
        }
        if (isMac)
            return (mods.ctrl ? '⌃' : '') + (mods.alt ? '⌥' : '') + (mods.shift ? '⇧' : '') + (mods.cmd ? '⌘' : '') + key;
        return [mods.ctrl && 'Ctrl', mods.cmd && 'Win', mods.alt && 'Alt', mods.shift && 'Shift', key].filter(Boolean).join('+');
    }

    return { rows, formatAccelerator };
});
