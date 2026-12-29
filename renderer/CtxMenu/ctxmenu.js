"use strict";
// context menus get their own view so they show up above the page
// submenus use this same page in views of their own (#sub1, #sub2), the main menu keeps the
// focus and reports the pick
// callbacks can't cross IPC, so a pick goes back as a path of row indexes, e.g. [2] or [4, 1]
(() => {
    const surface = document.getElementById('surface');
    const LEVEL = ({ '#sub1': 1, '#sub2': 2 })[location.hash] || 0;
    const MAX_LEVEL = 2;          // anything deeper gets drawn in the last view
    const IS_SUB = LEVEL > 0;
    document.documentElement.classList.toggle('is-sub', IS_SUB);
    let basePath = [];            // path of the row this submenu belongs to
    let subRow = null;
    let kbdLevel = 0;             // main menu only, the level that gets the keys
    let hoverTimer = 0;
    // a submenu's view gets cropped to its card, so use the window's size to position it
    let VIEW = null;
    const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent || '');
    let chain = []; // open menus, outermost first
    // on for the menu bar's menus: underlined letters, and the keys work across all levels
    let useMnemonics = false;

    // level -> shadow. submenu views are cropped to the card, so the main menu draws their shadows
    const subShadows = new Map();
    const setShadow = ({ from = 1, level, x, y, width, height }) => {
        for (const [l, el] of subShadows)
            if (l >= from) { el.remove(); subShadows.delete(l); }
        if (!level || !chain.length)
            return;
        const el = document.createElement('div');
        el.className = 'ctx-sub-shadow';
        el.style.cssText = `left:${x}px;top:${y}px;width:${width}px;height:${height}px`;
        surface.appendChild(el);
        subShadows.set(level, el);
    };

    const clear = () => { chain.forEach(m => m.remove()); chain = []; setShadow({}); };

    // first letter or digit that no row above is using
    // sets __ki (index in the label) and __key (lowercase)
    const assignRowKeys = (rows) => {
        const used = new Set();
        for (const r of rows) {
            r.__ki = -1;
            r.__key = null;
            if (r.sep || r.disabled || !r.label)
                continue;
            for (let i = 0; i < r.label.length; i++) {
                const c = r.label[i].toLowerCase();
                if (/[a-z0-9]/.test(c) && !used.has(c)) { used.add(c); r.__ki = i; r.__key = c; break; }
            }
        }
    };

    const clampInto = (menu, x, y, parentRect) => {
        const w = menu.offsetWidth, h = menu.offsetHeight;
        const vw = VIEW ? VIEW.w : window.innerWidth, vh = VIEW ? VIEW.h : window.innerHeight;
        let left = x;
        if (parentRect && left + w > vw - 6) left = parentRect.left - w + 2;
        // don't clamp while the viewport is 0, the menu would end up in the corner
        menu.style.left = (vw > w ? Math.max(6, Math.min(left, vw - w - 6)) : Math.max(6, left)) + 'px';
        menu.style.top = (vh > h ? Math.max(6, Math.min(y, vh - h - 6)) : Math.max(6, y)) + 'px';
    };

    const place = (menu, x, y, parentRect) => {
        surface.appendChild(menu);
        clampInto(menu, x, y, parentRect);
        // the first menu gets measured before the font has loaded and ends up too short, so check again
        const reclamp = () => { if (menu.isConnected) clampInto(menu, x, y, parentRect); };
        requestAnimationFrame(reclamp);
        // the viewport can still have its old size (even 0) right after opening
        window.addEventListener('resize', reclamp, { once: true });
        try { document.fonts?.ready.then(reclamp); }
        catch (e) { /* it's already placed, this is just a correction */ }
    };

    // used to tell if the pointer is heading for the submenu
    const pointerPath = [];
    document.addEventListener('mousemove', (e) => {
        pointerPath.push({ x: e.screenX, y: e.screenY, t: performance.now() });
        if (pointerPath.length > 6) pointerPath.shift();
    }, { passive: true });
    document.addEventListener('mouseleave', () => clearTimeout(hoverTimer));
    const aimingSideways = () => {
        const now = performance.now();
        const recent = pointerPath.filter(p => now - p.t < 120);
        if (recent.length < 2) return false; // not moving
        const a = recent[0], z = recent[recent.length - 1];
        const dx = Math.abs(z.x - a.x), dy = Math.abs(z.y - a.y);
        return dx > 2 && dx >= dy * 0.6;
    };

    const closeFrom = (depth) => { while (chain.length > depth) chain.pop().remove(); };

    // closes deeper ones too
    const closeSubWindow = () => {
        clearTimeout(hoverTimer);
        if (!subRow) return;
        subRow.classList.remove('sub-open');
        subRow = null;
        window.overlayMenu.subClose(LEVEL + 1);
        if (!IS_SUB && kbdLevel > 0) kbdLevel = 0;
    };

    // past MAX_LEVEL it's drawn in here
    const openSub = (b, r, depth, here, viaKeys) => {
        clearTimeout(hoverTimer);
        closeFrom(depth + 1);
        const own = LEVEL + depth;
        if (!r.sub || !r.sub.length) { if (depth === 0) closeSubWindow(); return; }
        if (depth === 0 && own < MAX_LEVEL) {
            if (subRow === b) {
                if (viaKeys) window.overlayMenu.relay(own + 1, { selectFirst: true });
                return;
            }
            if (subRow) subRow.classList.remove('sub-open');
            subRow = b;
            b.classList.add('sub-open');
            const rc = b.getBoundingClientRect();
            window.overlayMenu.sub({
                level: own + 1, rows: r.sub, path: here, mnemonics: useMnemonics, select: !!viaKeys,
                rect: { left: rc.left, right: rc.right, top: rc.top, bottom: rc.bottom },
            });
            return;
        }
        const rc = b.getBoundingClientRect();
        const child = build(r.sub, depth + 1, here);
        chain.push(child);
        place(child, rc.right - 2, rc.top - 5, rc);
    };

    // a submenu passes it on to the main menu
    const finishPick = (path) => {
        clear();
        if (IS_SUB) window.overlayMenu.relay(0, { pick: path });
        else window.overlayMenu.pick(path);
    };

    const build = (rows, depth, path) => {
        const menu = document.createElement('div');
        menu.className = 'ctx-menu';
        if (useMnemonics)
            assignRowKeys(rows);
        rows.forEach((r, i) => {
            if (r.sep) {
                const s = document.createElement('div');
                s.className = 'ctx-menu-sep';
                menu.appendChild(s);
                return;
            }
            const here = path.concat(i);
            const b = document.createElement('button');
            // icon column, label, and one item at the end (check, arrow or shortcut)
            b.className = 'surface-row menu-row ctx-menu-item' + (r.cls ? ' ' + r.cls : '')
                + (r.sub ? ' has-sub' : '') + (r.checked ? ' is-checked' : '');
            if (r.disabled)
                b.disabled = true;
            // kept when empty so the labels line up. `icon` is text, never markup
            const iconEl = document.createElement('span');
            iconEl.className = 'ctx-icon';
            iconEl.setAttribute('aria-hidden', 'true');
            // no icon set, so pick one from the label. menu bar menus have none
            const glyph = r.glyph || (!r.icon && !useMnemonics
                ? window.Northstar?.menuGlyphs?.forLabel?.(r.label) : null);
            if (r.iconUrl && /^data:image\//.test(r.iconUrl)) {
                // data: urls only
                const img = document.createElement('img');
                img.className = 'ctx-icon-img';
                img.alt = '';
                img.src = r.iconUrl;
                iconEl.appendChild(img);
            }
            else if (glyph && window.Northstar?.menuGlyphs?.[glyph]) {
                // built with DOM calls, so row data can't inject markup
                const SVG_NS = 'http://www.w3.org/2000/svg';
                const svg = document.createElementNS(SVG_NS, 'svg');
                svg.setAttribute('viewBox', '0 0 24 24');
                svg.setAttribute('fill', 'none');
                svg.setAttribute('stroke', 'currentColor');
                svg.setAttribute('stroke-width', '1.75');
                svg.setAttribute('stroke-linecap', 'round');
                svg.setAttribute('stroke-linejoin', 'round');
                const [line, tint] = window.Northstar.menuGlyphs[glyph];
                for (const [d, attrs] of [[tint, window.Northstar.menuGlyphs.TINT], [line, {}]]) {
                    if (!d) continue;
                    const p = document.createElementNS(SVG_NS, 'path');
                    for (const k in attrs) p.setAttribute(k, attrs[k]);
                    p.setAttribute('d', d);
                    svg.appendChild(p);
                }
                iconEl.appendChild(svg);
            }
            else if (r.icon) {
                // show the line icon if there is one, otherwise the emoji as plain text
                if (window.Northstar?.spaceGlyphs) window.Northstar.spaceGlyphs.render(iconEl, r.icon);
                else iconEl.textContent = r.icon;
            }
            b.appendChild(iconEl);
            const label = document.createElement('span');
            label.className = 'row-title ctx-label';
            if (useMnemonics && r.__ki >= 0) {
                // text nodes, so the label is never parsed as html
                b.dataset.key = r.__key;
                if (r.__ki > 0) label.appendChild(document.createTextNode(r.label.slice(0, r.__ki)));
                const u = document.createElement('u');
                u.textContent = r.label[r.__ki];
                label.appendChild(u);
                label.appendChild(document.createTextNode(r.label.slice(r.__ki + 1)));
            }
            else {
                label.textContent = r.label;
            }
            b.appendChild(label);
            const trail = document.createElement('span');
            trail.className = 'ctx-trail';
            trail.setAttribute('aria-hidden', 'true');
            if (r.checked) {
                trail.classList.add('ctx-check');
                trail.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3.9 12.54L8.59 17.23Q9.3 17.94 9.97 17.2L20.1 6.06"/></svg>';
                b.setAttribute('aria-checked', 'true');
            }
            else if (r.sub) {
                trail.classList.add('ctx-sub-arrow');
                trail.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M8.22 5.52L15.02 11.35Q15.78 12 15.02 12.65L8.22 18.48"/></svg>';
            }
            else if (r.accelerator && window.Northstar?.keys?.formatAccelerator) {
                trail.classList.add('surface-kbd');
                trail.textContent = window.Northstar.keys.formatAccelerator(r.accelerator, IS_MAC ? 'darwin' : 'win32');
            }
            if (trail.className !== 'ctx-trail') b.appendChild(trail);
            b.__open = (viaKeys) => openSub(b, r, depth, here, viaKeys);
            b.addEventListener('mouseenter', () => {
                // wait a moment, the pointer may just be crossing this row on its way to the submenu
                clearTimeout(hoverTimer);
                if (depth === 0 && subRow && subRow !== b) {
                    // still moving mostly sideways means it's heading for the
                    // submenu, so wait until it stops
                    const settle = () => {
                        if (aimingSideways())
                            hoverTimer = setTimeout(settle, 90);
                        else
                            openSub(b, r, depth, here, false);
                    };
                    hoverTimer = setTimeout(settle, 160);
                }
                else
                    openSub(b, r, depth, here, false);
            });
            b.addEventListener('click', (e) => {
                if (r.sub) {
                    e.stopPropagation();
                    // detail is 0 when Enter triggered the click
                    const viaKeys = e.detail === 0;
                    openSub(b, r, depth, here, viaKeys);
                    if (viaKeys && !IS_SUB && depth === 0) kbdLevel = 1;
                    return;
                }
                finishPick(here);
            });
            menu.appendChild(b);
        });
        return menu;
    };

    const buildEmoji = (data) => {
        const menu = document.createElement('div');
        // icons = true shows the line icons used for spaces
        const glyphs = data.icons ? window.Northstar?.spaceGlyphs : null;
        menu.className = 'ctx-menu emoji-pop' + (glyphs ? ' icon-pop' : '');
        const search = document.createElement('input');
        search.className = 'emoji-search';
        search.type = 'text';
        search.placeholder = glyphs ? 'Search icons' : 'Search emojis';
        const grid = document.createElement('div');
        grid.className = 'emoji-pop-grid';
        const paint = (q) => {
            grid.innerHTML = '';
            const needle = (q || '').trim().toLowerCase();
            if (data.allowNone && !needle) {
                const none = document.createElement('button');
                none.className = 'emoji-opt emoji-none';
                none.title = glyphs ? 'No icon (dot)' : 'No emoji (dot)';
                none.addEventListener('click', () => { clear(); window.overlayMenu.pick({ emoji: '' }); });
                grid.appendChild(none);
            }
            for (const [e, keywords] of data.emojis) {
                if (needle && !keywords.includes(needle)) continue;
                const b = document.createElement('button');
                b.className = 'emoji-opt';
                if (glyphs) {
                    glyphs.render(b, e);
                    b.title = glyphs.labelFor(e);
                    b.setAttribute('aria-label', b.title);
                }
                else {
                    b.textContent = e;
                    b.title = keywords.split(' ')[0];
                }
                b.addEventListener('click', () => { clear(); window.overlayMenu.pick({ emoji: e }); });
                grid.appendChild(b);
            }
        };
        paint('');
        search.addEventListener('input', () => paint(search.value));
        search.addEventListener('keydown', (e) => {
            if (e.key === 'Escape') { clear(); window.overlayMenu.dismiss(); }
            if (e.key === 'Enter') grid.querySelector('.emoji-opt')?.click();
        });
        menu.appendChild(search);
        menu.appendChild(grid);
        setTimeout(() => search.focus(), 0);
        return menu;
    };

    let shownAt = 0;   // used by the blur check
    let shownSeq = 0;  // so push and pull don't both build the same menu

    const open = (data) => {
        if (!data)
            return;
        // already open, building it again would move the selection back to the first row
        if (data.seq && data.seq === shownSeq)
            return;
        shownSeq = data.seq || 0;
        useMnemonics = !!data.mnemonics && data.kind !== 'emoji';
        clear();
        clearTimeout(hoverTimer);
        subRow = null;
        kbdLevel = 0;
        basePath = IS_SUB && Array.isArray(data.path) ? data.path : [];
        VIEW = IS_SUB && data.view && data.view.w > 0 && data.view.h > 0 ? data.view : null;
        if (VIEW) {
            // keep the window's size, so cropping the view doesn't move or squeeze the card
            surface.style.cssText = `right:auto;bottom:auto;width:${VIEW.w}px;height:${VIEW.h}px;transform:translate(0px,0px)`;
        }
        const root = data.kind === 'emoji' ? buildEmoji(data) : build(data.rows || [], 0, basePath);
        chain.push(root);
        // flips to the left if there's no room
        place(root, data.x, data.y, IS_SUB ? data.rect : undefined);
        shownAt = Date.now();
        if (IS_SUB) {
            if (data.select) selectIn(root, 0);
            if (VIEW) fitView(root, shownSeq);
            return;   // the main menu has the focus
        }
        armKeys();
        // nothing selected at first, the arrows start from either end
    };

    // move the card into the corner of the view and send main its position in the window
    // has to wait for the font, that changes the size
    const fitView = (root, seq) => {
        const go = () => {
            if (!root.isConnected || shownSeq !== seq || !VIEW)
                return;
            const x = Math.round(parseFloat(root.style.left) || 0);
            const y = Math.round(parseFloat(root.style.top) || 0);
            root.style.left = x + 'px';
            root.style.top = y + 'px';
            const r = root.getBoundingClientRect();
            surface.style.transform = `translate(${-x}px, ${-y}px)`;
            window.overlayMenu.fit?.({ seq, x, y, w: Math.ceil(r.width), h: Math.ceil(root.offsetHeight) });
        };
        try { (document.fonts ? document.fonts.ready : Promise.resolve()).then(go, go); }
        catch (e) { go(); }
    };

    window.overlayMenu.onOpen(open);
    // the first right-click creates this view, so its data may have been sent before we were listening
    try { window.overlayMenu.ready?.().then(open); }
    catch (e) { /* the push above normally does it */ }

    // clear it too, otherwise the old menu flashes the next time this opens
    const dismiss = () => {
        clear();
        if (IS_SUB) window.overlayMenu.relay(0, { dismiss: true });
        else window.overlayMenu.dismiss();
    };
    // capture on the document, a listener on #surface missed some clicks right next to the menu
    document.addEventListener('pointerdown', (e) => {
        if (!chain.some(m => m.contains(e.target))) dismiss();
    }, true);
    // the rows are new every time, so this has to run on every open
    const armKeys = () => {
        // menu bar menus handle their own keys below
        if (useMnemonics)
            return;
        const top = chain[chain.length - 1];
        // no focusFirst, a highlighted first row looks like it was picked
        window.Northstar?.keys?.rows(top || document, { selector: '.ctx-menu-item', onEscape: dismiss });
    };

    const itemsOf = (menu) => menu ? [...menu.querySelectorAll('.ctx-menu-item')].filter(b => !b.disabled) : [];
    function selectIn(menu, i) {
        const items = itemsOf(menu);
        if (!items.length)
            return;
        const idx = (i + items.length) % items.length;
        // just a class, real focus left focus rings behind
        items.forEach(b => b.classList.remove('kbd-sel'));
        items[idx].classList.add('kbd-sel');
    }
    function openSubOf(button, menu) {
        // opens in its own view and gets the keys from now on
        if (LEVEL < MAX_LEVEL && menu === chain[0]) {
            button.__open?.(true);
            if (IS_SUB) window.overlayMenu.relay(0, { kbd: LEVEL + 1 });
            else kbdLevel = 1;
            return;
        }
        button.dispatchEvent(new MouseEvent('mouseenter'));
        const deep = chain[chain.length - 1];
        if (deep && deep !== menu)
            selectIn(deep, 0);
    }

    if (!IS_SUB) {
        window.addEventListener('keydown', (e) => {
            if (!chain.length)
                return;
            if (kbdLevel > 0) {
                e.preventDefault();
                e.stopImmediatePropagation();
                if (e.key === 'ArrowLeft' || e.key === 'Escape') {
                    window.overlayMenu.subClose(kbdLevel);
                    kbdLevel -= 1;
                    if (kbdLevel === 0) {
                        subRow?.classList.remove('sub-open');
                        subRow = null;
                    }
                    else {
                        window.overlayMenu.relay(kbdLevel, { unmark: true });
                    }
                    return;
                }
                window.overlayMenu.relay(kbdLevel, { key: e.key });
                return;
            }
            // nothing is focused after a click, so the first arrow key goes to the first or last row
            if (!useMnemonics && !chain[0].contains(document.activeElement)
                && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                const items = itemsOf(chain[0]);
                if (items.length) {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    items[e.key === 'ArrowDown' ? 0 : items.length - 1].focus();
                }
                return;
            }
            if (e.key !== 'ArrowRight')
                return;
            const row = chain[0].querySelector('.ctx-menu-item.kbd-sel')
                || document.activeElement?.closest?.('.ctx-menu-item');
            if (row && row.classList.contains('has-sub') && chain[0].contains(row)) {
                e.preventDefault();
                e.stopImmediatePropagation();
                openSubOf(row, chain[0]);
            }
        }, true);
    }

    // keys passed on by the main menu
    const subKey = (k) => {
        const menu = chain[0];
        const items = itemsOf(menu);
        const selectedIndex = items.findIndex(b => b.classList.contains('kbd-sel'));
        const selected = selectedIndex >= 0 ? items[selectedIndex] : null;
        if (k === 'ArrowDown') return selectIn(menu, selectedIndex === -1 ? 0 : selectedIndex + 1);
        if (k === 'ArrowUp') return selectIn(menu, selectedIndex === -1 ? items.length - 1 : selectedIndex - 1);
        if (k === 'Home') return selectIn(menu, 0);
        if (k === 'End') return selectIn(menu, items.length - 1);
        const go = (b) => (b.classList.contains('has-sub') ? openSubOf(b, menu) : b.click());
        if (k === 'ArrowRight') {
            if (selected && selected.classList.contains('has-sub')) openSubOf(selected, menu);
            return;
        }
        if (k === 'Enter' || k === ' ') {
            if (selected) go(selected);
            return;
        }
        if (k.length === 1) {
            const c = k.toLowerCase();
            const hit = useMnemonics
                ? items.find(b => b.dataset.key === c)
                : items.find(b => (b.textContent || '').trim().toLowerCase().startsWith(c));
            if (!hit) return;
            if (useMnemonics) go(hit);
            else selectIn(menu, items.indexOf(hit));
        }
    };

    window.overlayMenu.onRelay?.((m) => {
        if (m?.shadow) { if (!IS_SUB) setShadow(m.shadow); return; }
        if (!m || !chain.length) return;
        if (!IS_SUB) {
            if (m.pick) finishPick(m.pick);
            else if (m.dismiss) dismiss();
            else if (typeof m.kbd === 'number') kbdLevel = m.kbd;
            return;
        }
        if (typeof m.key === 'string') subKey(m.key);
        else if (m.selectFirst) selectIn(chain[0], 0);
        else if (m.unmark) { subRow?.classList.remove('sub-open'); subRow = null; }
    });
    document.addEventListener('keydown', (e) => {
        if (!useMnemonics || !chain.length)
            return;
        const menu = chain[chain.length - 1];
        const items = itemsOf(menu);
        const selectedIndex = items.findIndex(b => b.classList.contains('kbd-sel'));
        const selected = selectedIndex >= 0 ? items[selectedIndex] : null;
        const k = e.key;
        if (k === 'ArrowDown') { e.preventDefault(); selectIn(menu, selectedIndex === -1 ? 0 : selectedIndex + 1); return; }
        if (k === 'ArrowUp') { e.preventDefault(); selectIn(menu, selectedIndex === -1 ? items.length - 1 : selectedIndex - 1); return; }
        if (k === 'ArrowRight') {
            if (selected && selected.classList.contains('has-sub')) { e.preventDefault(); openSubOf(selected, menu); }
            return;
        }
        if (k === 'ArrowLeft') {
            if (chain.length > 1) { e.preventDefault(); closeFrom(chain.length - 1); }
            return;
        }
        if (k === 'Enter' || k === ' ') {
            if (selected) { e.preventDefault(); selected.classList.contains('has-sub') ? openSubOf(selected, menu) : selected.click(); }
            return;
        }
        // opens a submenu or runs the row
        if (k.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
            const hit = items.find(b => b.dataset.key === k.toLowerCase());
            if (hit) {
                e.preventDefault();
                hit.classList.contains('has-sub') ? openSubOf(hit, menu) : hit.click();
            }
        }
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') dismiss();
    });
    // ignore the blur right after opening, showing the view moves the focus around
    // and the one after closing, that would hide whatever menu opened since
    window.addEventListener('blur', () => {
        // submenus never have the focus
        if (IS_SUB || !chain.length || Date.now() - shownAt < 250)
            return;
        // clicking in a submenu blurs this for a moment, main gives the focus right back
        setTimeout(() => { if (chain.length && !document.hasFocus()) dismiss(); }, 80);
    });
})();
