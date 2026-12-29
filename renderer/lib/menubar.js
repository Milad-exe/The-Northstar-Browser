/**
 * Browser chrome — the menu bar.
 *
 * The Firefox-style File/Edit/… strip that drops from the top when Alt is
 * tapped. Windows only: mac has the system menu bar and Linux the native
 * (framed) one, so main only ever sends 'menubar-toggle' there
 * (features/menu-bar.js). The bar's rows come from the same eight menus as the
 * native bar; clicking one opens its dropdown through the themed overlay menu,
 * anchored under the label.
 *
 * Split out of renderer/renderer.js. Classic script, no bundler: it registers
 * a factory on `window.Northstar` that renderer.js calls before its init
 * sequence (CLAUDE.md invariant 2); `init()` runs in that sequence.
 *
 * `ctx` (from renderer.js):
 *   reportChromeHeight()   re-measure the chrome so the page view moves
 *                          when the bar opens or closes
 */
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createMenuBar = function createMenuBar(ctx) {
        function init() {
            const bar = document.getElementById('menu-bar');
            if (!bar || !window.appMenuBar)
                return;
            let built = false;
            let selected = 0; // index the arrow keys act on
            const isShown = () => !bar.classList.contains('hidden');
            const items = () => Array.from(bar.querySelectorAll('.menu-bar-item'));
            async function build() {
                // Item specs come from main (menu-bar.js) — the SAME source that
                // matches keypresses — so the underlined letter and the key that
                // fires always agree. Each spec is { label, keyIndex, key }.
                let specs = [];
                try { specs = await window.appMenuBar.labels(); }
                catch (e) { window.northstarLog?.debug('renderer', 'menubar labels: ' + e); }
                bar.innerHTML = '';
                specs.forEach((spec, index) => {
                    const label = (spec && spec.label) || '';
                    const keyIndex = (spec && Number.isInteger(spec.keyIndex)) ? spec.keyIndex : -1;
                    const btn = document.createElement('button');
                    btn.className = 'menu-bar-item';
                    btn.type = 'button';
                    btn.setAttribute('aria-haspopup', 'menu');
                    btn.dataset.index = String(index);
                    if (keyIndex >= 0) {
                        btn.dataset.key = label[keyIndex].toLowerCase();
                        // The mnemonic letter, underlined — built from text nodes so
                        // the label is never treated as markup.
                        if (keyIndex > 0) btn.appendChild(document.createTextNode(label.slice(0, keyIndex)));
                        const u = document.createElement('u');
                        u.textContent = label[keyIndex];
                        btn.appendChild(u);
                        btn.appendChild(document.createTextNode(label.slice(keyIndex + 1)));
                    }
                    else {
                        btn.textContent = label;
                    }
                    // No focus on press: the field the menu acts on keeps it.
                    btn.addEventListener('mousedown', (e) => e.preventDefault());
                    btn.addEventListener('click', (e) => { e.stopPropagation(); openMenu(index); });
                    bar.appendChild(btn);
                });
                built = true;
            }
            function openMenu(index) {
                const btn = items()[index];
                if (!btn)
                    return;
                selected = index;
                items().forEach(el => el.setAttribute('aria-expanded', el === btn ? 'true' : 'false'));
                let anchor = null;
                try {
                    const r = btn.getBoundingClientRect();
                    anchor = { left: Math.round(r.left), right: Math.round(r.right), top: Math.round(r.top), bottom: Math.round(r.bottom) };
                }
                catch (e) { window.northstarLog?.debug('renderer', 'menubar anchor: ' + e); }
                try { window.appMenuBar.open(index, anchor); }
                catch (e) { window.northstarLog?.debug('renderer', 'menubar open: ' + e); }
            }
            function clearExpanded() {
                bar.querySelectorAll('.menu-bar-item[aria-expanded="true"]').forEach(el => el.setAttribute('aria-expanded', 'false'));
            }
            function highlight(i) {
                const list = items();
                if (!list.length)
                    return;
                selected = (i + list.length) % list.length;
                // Selection is a class only — never DOM focus. Moving focus to bar
                // items (or the chrome) left stray focus rings on toolbar buttons
                // and tabs ("random stuff selected"). The keyboard is driven from
                // main (before-input-event), so no element needs real focus here.
                list.forEach((el, n) => el.classList.toggle('is-selected', n === selected));
            }
            async function show() {
                if (!built)
                    await build();
                bar.classList.remove('hidden');
                // Gate the layout change (the extra top grid row in side mode) to
                // while the bar is actually open, so the default chrome layout is
                // never touched — see styles.css [data-menubar].
                document.documentElement.dataset.menubar = 'on';
                ctx.reportChromeHeight();
                // Tell main the bar is open so it can drive the keyboard (mnemonics
                // and arrows) from before-input-event, which reaches it regardless of
                // which surface holds OS focus — no need to move OS focus here.
                try { window.appMenuBar.setOpen(true); }
                catch (e) { window.northstarLog?.debug('renderer', 'menubar setOpen: ' + e); }
                // No pre-selection: opening the bar should not highlight an item.
                // -1 means "nothing yet"; the first arrow lands on an end, and
                // mnemonics don't need a selection at all.
                selected = -1;
            }
            function hide() {
                clearExpanded();
                bar.querySelectorAll('.is-selected').forEach(el => el.classList.remove('is-selected'));
                if (!isShown())
                    return;
                bar.classList.add('hidden');
                document.documentElement.dataset.menubar = 'off';
                ctx.reportChromeHeight();
                try { window.appMenuBar.setOpen(false); }
                catch (e) { window.northstarLog?.debug('renderer', 'menubar setOpen: ' + e); }
            }
            window.appMenuBar.onToggle(() => { isShown() ? hide() : show(); });
            // The dropdown closed: un-press its top-level item. If an item was
            // actually chosen the whole bar goes away (the action is done); a plain
            // dismiss keeps the bar so another menu can be opened.
            window.appMenuBar.onClosed((info) => {
                clearExpanded();
                if (info && info.picked)
                    hide();
                else if (isShown() && info && Number.isInteger(info.index))
                    highlight(info.index);
            });
            // Keyboard, driven from main (Shortcuts._routeMenuBarKey) so it works
            // even when a page's native view holds OS focus.
            window.appMenuBar.onKey((msg) => {
                if (!isShown() || !msg)
                    return;
                switch (msg.action) {
                    case 'hide': hide(); break;
                    case 'open': if (Number.isInteger(msg.index)) openMenu(msg.index); break;
                    case 'ArrowRight': highlight(selected + 1); break;
                    case 'ArrowLeft': highlight(selected - 1); break;
                    case 'ArrowDown': case 'ArrowUp': case 'Enter': openMenu(selected); break;
                }
            });
            // Clicking a page (its native view) dismisses the bar, like any menu.
            try { window.contentInteraction.onClicked(() => hide()); }
            catch (e) { window.northstarLog?.debug('renderer', 'menubar onClicked: ' + e); }
            // A press anywhere in the chrome outside the bar dismisses it too. (While
            // a dropdown is open the full-window overlay is what receives clicks, so
            // this only fires for the bar-shown-but-no-dropdown case.)
            document.addEventListener('mousedown', (e) => {
                if (isShown() && !e.target.closest('#menu-bar'))
                    hide();
            }, true);
        }
        return { init };
    };
})(typeof window !== 'undefined' ? window : globalThis);
