// opens the right-click menu and the emoji picker, features/ draws them in their own view
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createCtxMenu = function createCtxMenu() {
        // handlers get no arguments, so the theme panel reads the click position from here
        let lastCtxPoint = null;
        let pending = null;
        let isEmoji = false;
        try {
            window.ctxMenu?.onPicked((result) => {
                const fn = pending;
                pending = null;
                for (const el of document.querySelectorAll('#space-header, #profile-btn, #sb-workspaces, #sb-workspaces .sb-ws'))
                    if (el.getAttribute('aria-expanded') === 'true') el.setAttribute('aria-expanded', 'false');
                // a menu opened from the space dialog gives the focus back to it, so
                // Esc still closes the dialog
                // only if the dialog was already open, "New space…" opens it from fn() below
                const dlg = document.getElementById('profile-rename-modal');
                const fromDialog = !!dlg && !dlg.classList.contains('hidden');
                if (fn) fn(result);
                // closing the menu moves the focus first
                if (fromDialog) setTimeout(() => {
                    if (dlg.classList.contains('hidden')) return;
                    try { window.tabsUI.focusChrome(); }
                    catch (e) { window.northstarLog?.debug('renderer', 'space dialog refocus: ' + e); }
                    document.getElementById('prf-profile')?.focus();
                }, 60);
            });
        }
        catch (e) { window.northstarLog?.debug('renderer', 'onKey: ' + e); }
        // rows: [label, fn, className?] or ['sep']
        function openCtxMenu(x, y, rows) {
            lastCtxPoint = { x, y };
            const serialize = (rows) => rows.map((r) => {
                if (r[0] === 'sep') return { sep: true };
                const sub = Array.isArray(r[1]) ? r[1] : null;
                // r[3] = { checked, disabled, accelerator, icon (emoji), glyph (see menu-glyphs.js) }
                const f = r[3] || {};
                return {
                    label: r[0], cls: r[2] || '',
                    ...(f.checked ? { checked: true } : {}),
                    ...(f.disabled ? { disabled: true } : {}),
                    ...(typeof f.accelerator === 'string' ? { accelerator: f.accelerator } : {}),
                    ...(typeof f.icon === 'string' && f.icon ? { icon: f.icon } : {}),
                    ...(typeof f.glyph === 'string' && f.glyph ? { glyph: f.glyph } : {}),
                    ...(sub ? { sub: serialize(sub) } : {}),
                };
            });
            const resolve = (rows, path) => {
                let cur = rows;
                for (let i = 0; i < path.length; i++) {
                    const row = cur[path[i]];
                    if (!row) return null;
                    if (i === path.length - 1) return typeof row[1] === 'function' ? row[1] : null;
                    cur = Array.isArray(row[1]) ? row[1] : [];
                }
                return null;
            };
            isEmoji = false;
            pending = (result) => {
                if (!Array.isArray(result)) return;
                const fn = resolve(rows, result);
                if (fn) fn();
            };
            try { window.ctxMenu.open({ kind: 'menu', x, y, rows: serialize(rows) }); }
            catch (e) { window.northstarLog?.debug('renderer', 'resolve: ' + e); }
        }
        function emojiSet() {
            return [
                ['📁', 'folder file'], ['📂', 'folder open file'], ['🗂️', 'folder tabs files'], ['🗃️', 'box files archive'],
                ['💼', 'work briefcase business job'], ['🏠', 'home house'], ['🏢', 'office building work'], ['🏦', 'bank money'],
                ['🎨', 'art design paint creative'], ['🚀', 'rocket launch ship space'], ['🎮', 'game gaming play'], ['🎧', 'music audio headphones'],
                ['📚', 'books study read library'], ['📖', 'book read'], ['💡', 'idea light bulb'], ['🔧', 'tools fix wrench settings'],
                ['🔨', 'hammer build tools'], ['⚙️', 'settings gear config'], ['🧪', 'science lab test experiment'], ['🔬', 'science microscope research'],
                ['🛒', 'shopping cart buy store'], ['💰', 'money finance cash bank'], ['💳', 'card payment money'], ['📈', 'chart growth stats finance'],
                ['📊', 'chart stats data'], ['✈️', 'travel plane flight'], ['🌍', 'world earth globe travel'], ['🗺️', 'map travel'],
                ['🏝️', 'island beach holiday travel'], ['🌙', 'moon night dark sleep'], ['☀️', 'sun day light'], ['🔥', 'fire hot trending'],
                ['🌈', 'rainbow pride color'], ['🍀', 'luck clover green'], ['🌸', 'flower blossom spring'], ['🌊', 'wave water sea ocean'],
                ['🌲', 'tree nature forest'], ['⭐', 'star favorite'], ['✨', 'sparkles magic new'], ['⚡', 'lightning fast power energy'],
                ['❄️', 'snow cold winter'], ['🐱', 'cat pet animal'], ['🐶', 'dog pet animal'], ['🦊', 'fox animal'],
                ['🐢', 'turtle animal slow'], ['🐝', 'bee animal busy'], ['🦉', 'owl animal night bird'], ['🐧', 'penguin animal bird'],
                ['🙂', 'face smile happy'], ['😎', 'cool face sunglasses'], ['🤓', 'nerd face study geek'], ['🥳', 'party face celebrate'],
                ['👤', 'person user profile'], ['👥', 'people users team group'], ['🧑‍💻', 'developer coding work person'], ['🫀', 'heart organ health'],
                ['❤️', 'heart love red'], ['💙', 'heart blue'], ['💚', 'heart green'], ['💜', 'heart purple'],
                ['🧡', 'heart orange'], ['🖤', 'heart black'], ['🎬', 'movie film video'], ['📺', 'tv video watch'],
                ['🎵', 'music note song'], ['🎸', 'guitar music'], ['⚽', 'football soccer sport'], ['🏀', 'basketball sport'],
                ['🏃', 'run sport fitness'], ['🧘', 'yoga calm meditate health'], ['🍕', 'pizza food'], ['🍔', 'burger food'],
                ['🍎', 'apple fruit food health'], ['☕', 'coffee drink cafe'], ['🍺', 'beer drink'], ['🎂', 'cake birthday'],
                ['🛰️', 'satellite space tech'], ['📷', 'camera photo'], ['🖥️', 'computer desktop work'], ['📱', 'phone mobile'],
                ['⌨️', 'keyboard typing work'], ['🖨️', 'printer office'], ['💾', 'save disk storage'], ['🗄️', 'archive cabinet files'],
                ['📝', 'note write notes'], ['📌', 'pin pinned'], ['🔖', 'bookmark tag'], ['🏷️', 'label tag'],
                ['🔒', 'lock private secure'], ['🔑', 'key password secure'], ['🛡️', 'shield security safe'], ['🕵️', 'private detective spy'],
                ['🎯', 'target goal focus'], ['🧭', 'compass explore navigate'], ['⏰', 'clock time alarm'], ['📅', 'calendar date'],
                ['✅', 'check done complete task'], ['📮', 'mail post inbox'], ['✉️', 'mail email message'], ['💬', 'chat message talk'],
            ];
        }
        // icons = true shows the line icons used for spaces, but still returns the icon's emoji key
        // since that's what gets saved
        function openEmojiPicker(x, y, onPick, allowNone, icons) {
            isEmoji = true;
            pending = (result) => {
                if (result && typeof result.emoji === 'string') onPick(result.emoji);
            };
            const choices = icons && window.Northstar?.spaceGlyphs?.CHOICES;
            try { window.ctxMenu.open({ kind: 'emoji', x, y, emojis: choices ? choices.map(c => [...c]) : emojiSet(), icons: !!choices, allowNone: !!allowNone }); }
            catch (e) { window.northstarLog?.debug('renderer', 'openEmojiPicker: ' + e); }
        }
        // main has already closed the menu, this only forgets its rows
        function close() {
            if (!isEmoji) pending = null;
        }
        return { open: openCtxMenu, pickEmoji: openEmojiPicker, close, lastPoint: () => lastCtxPoint };
    };
})(window);
