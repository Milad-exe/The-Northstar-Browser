// the File/Edit/… bar that shows up when you tap Alt, Windows only
// each menu opens as a normal overlay menu under its label
(function (root) {
    'use strict';
    root.Northstar = root.Northstar || {};
    root.Northstar.createMenuBar = function createMenuBar(ctx) {
        function init() {
            const bar = document.getElementById('menu-bar');
            if (!bar || !window.appMenuBar)
                return;
            let built = false;
            let selected = 0;
            const isShown = () => !bar.classList.contains('hidden');
            const items = () => Array.from(bar.querySelectorAll('.menu-bar-item'));
            async function build() {
                // from features/menu-bar.js, which also handles the keys, so the
                // underlined letter always matches
                // { label, keyIndex, key }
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
                        // text nodes, so a label is never parsed as html
                        if (keyIndex > 0) btn.appendChild(document.createTextNode(label.slice(0, keyIndex)));
                        const u = document.createElement('u');
                        u.textContent = label[keyIndex];
                        btn.appendChild(u);
                        btn.appendChild(document.createTextNode(label.slice(keyIndex + 1)));
                    }
                    else {
                        btn.textContent = label;
                    }
                    // the menu works on the focused field, so don't take the focus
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
                // just a class, real focus left focus rings on other buttons.
                // main handles the keys anyway
                list.forEach((el, n) => el.classList.toggle('is-selected', n === selected));
            }
            async function show() {
                if (!built)
                    await build();
                bar.classList.remove('hidden');
                // the extra row only exists while the bar is open, see [data-menubar] in styles.css
                document.documentElement.dataset.menubar = 'on';
                ctx.reportChromeHeight();
                // from now on main sends the keys here
                try { window.appMenuBar.setOpen(true); }
                catch (e) { window.northstarLog?.debug('renderer', 'menubar setOpen: ' + e); }
                // -1 = nothing selected yet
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
            // picking something closes the bar too, otherwise it stays open for another menu
            window.appMenuBar.onClosed((info) => {
                clearExpanded();
                if (info && info.picked)
                    hide();
                else if (isShown() && info && Number.isInteger(info.index))
                    highlight(info.index);
            });
            // comes from main, so it works while a page has focus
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
            try { window.contentInteraction.onClicked(() => hide()); }
            catch (e) { window.northstarLog?.debug('renderer', 'menubar onClicked: ' + e); }
            // only for the bar w/o an open menu, the menu's own view catches clicks
            document.addEventListener('mousedown', (e) => {
                if (isShown() && !e.target.closest('#menu-bar'))
                    hide();
            }, true);
        }
        return { init };
    };
})(typeof window !== 'undefined' ? window : globalThis);
