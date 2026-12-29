"use strict";
// Context-menu overlay. Runs in its own WebContentsView so menus paint ABOVE the
// page (chrome DOM cannot: the page view is composited over it).
//
// Each level of a menu is a window of its own: this page with no hash is the
// menu, `#sub1` / `#sub2` its submenus (overlays.rs SUBMENUS). One window shows
// one box, so a submenu drawn beside the menu in the menu's window brought the
// empty corner between them along as a panel. The menu keeps the keyboard and
// owns the pick; a submenu reports both back to it (`relay`).
//
// Rows arrive as plain data — functions can't cross IPC — and a pick is reported
// back as a path of indices ([2] or [4, 1]) that the chrome maps to its handler.
(() => {
    const surface = document.getElementById('surface');
    const LEVEL = ({ '#sub1': 1, '#sub2': 2 })[location.hash] || 0;
    const MAX_LEVEL = 2;          // deeper than this draws in the last window
    const IS_SUB = LEVEL > 0;
    document.documentElement.classList.toggle('is-sub', IS_SUB);
    let basePath = [];            // a submenu's rows sit at this path in the menu
    let subRow = null;            // the row whose submenu window is open
    let kbdLevel = 0;             // the menu: which level the keyboard is in
    let hoverTimer = 0;
    // A submenu lays out against the WINDOW (data.view), not its own view: its
    // view is cut to the card once placed (ipc/ctxmenu.js), and a clamp or a
    // flip measured against that small view would move the card off its row.
    let VIEW = null;
    // Shortcut hints are formatted per platform (renderer/lib/keys.js).
    const IS_MAC = /Mac/i.test(navigator.platform || navigator.userAgent || '');
    let chain = []; // menu elements, root first
    // The in-chrome menu bar opens its dropdowns with mnemonics on: each row gets
    // an underlined access-key letter and the keyboard drives the whole chain
    // (see features/menu-bar.js). Right-click menus leave this off and keep the
    // plain roving-focus keys. Set per open().
    let useMnemonics = false;

    // The shadows of the submenus standing in their own windows, by level. Those
    // windows are cut to the card, so this full-window one draws them.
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

    // Give each row in ONE menu level a unique access key: its first letter/digit
    // not already claimed by a row above it. Mutates the rows with __ki (index of
    // the character in the label) and __key (that character, lowercased).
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
        // Submenus flip to the parent's left edge when they'd leave the window.
        if (parentRect && left + w > vw - 6) left = parentRect.left - w + 2;
        // A degenerate viewport must not clamp, or every bound collapses to the
        // margin and the menu lands in the corner instead of under the cursor.
        menu.style.left = (vw > w ? Math.max(6, Math.min(left, vw - w - 6)) : Math.max(6, left)) + 'px';
        menu.style.top = (vh > h ? Math.max(6, Math.min(y, vh - h - 6)) : Math.max(6, y)) + 'px';
    };

    const place = (menu, x, y, parentRect) => {
        surface.appendChild(menu);
        clampInto(menu, x, y, parentRect);
        /* The first menu of a session is measured before the web font has
           loaded, so it is shorter than it will be — and a clamp computed from
           that height let it hang off the bottom of the window with its last
           row cut off. Re-run once layout has settled. */
        const reclamp = () => { if (menu.isConnected) clampInto(menu, x, y, parentRect); };
        requestAnimationFrame(reclamp);
        /* The overlay view is resized to the window as it opens, and the page
           can still report the OLD (even zero) viewport at this point — a zero
           viewport skips the clamp, so a wide menu opened near the right edge
           ran off the window. Re-clamp when the viewport catches up; don't rely
           on the frame above alone (a just-shown view's frames can lag). */
        window.addEventListener('resize', reclamp, { once: true });
        try { document.fonts?.ready.then(reclamp); }
        catch (e) { /* re-clamp is best effort; the first pass already placed it */ }
    };

    // The pointer's recent path, for submenu aim (see the row mouseenter).
    const pointerPath = [];
    document.addEventListener('mousemove', (e) => {
        pointerPath.push({ x: e.screenX, y: e.screenY, t: performance.now() });
        if (pointerPath.length > 6) pointerPath.shift();
    }, { passive: true });
    document.addEventListener('mouseleave', () => clearTimeout(hoverTimer));
    const aimingSideways = () => {
        const now = performance.now();
        const recent = pointerPath.filter(p => now - p.t < 120);
        if (recent.length < 2) return false; // still: it has settled
        const a = recent[0], z = recent[recent.length - 1];
        const dx = Math.abs(z.x - a.x), dy = Math.abs(z.y - a.y);
        return dx > 2 && dx >= dy * 0.6;
    };

    const closeFrom = (depth) => { while (chain.length > depth) chain.pop().remove(); };

    // The submenu window this level opened closes (with any deeper one).
    const closeSubWindow = () => {
        clearTimeout(hoverTimer);
        if (!subRow) return;
        subRow.classList.remove('sub-open');
        subRow = null;
        window.overlayMenu.subClose(LEVEL + 1);
        if (!IS_SUB && kbdLevel > 0) kbdLevel = 0;
    };

    // A row's submenu: in the next level's window, or drawn here past the last.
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

    // A leaf was chosen: the menu reports it (a submenu hands it to the menu).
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
            /* One row anatomy for every menu (ui-polish U1-1), shared with the
               app menu via .surface-row.menu-row:
                 [ icon column, always reserved ][ label ][ ONE trailing item ]
               The trailing item is a check, a submenu chevron or a shortcut hint
               — never more than one. `disabled` and `checked` come from Electron
               templates routed through features/overlay-menu.js — a page or
               bookmark menu can have a greyed row or a tick, and dropping them
               would have made those menus lie. */
            b.className = 'surface-row menu-row ctx-menu-item' + (r.cls ? ' ' + r.cls : '')
                + (r.sub ? ' has-sub' : '') + (r.checked ? ' is-checked' : '');
            if (r.disabled)
                b.disabled = true;
            // Icon column: reserved even when empty, so every label shares one
            // left edge. `icon` is TEXT (an emoji), never markup.
            const iconEl = document.createElement('span');
            iconEl.className = 'ctx-icon';
            iconEl.setAttribute('aria-hidden', 'true');
            // No icon named: the label picks one (menu-glyphs forLabel), so every
            // right-click menu carries icons — template menus included. The
            // menu bar's File/Edit/… dropdowns stay text, as menu bars are.
            const glyph = r.glyph || (!r.icon && !useMnemonics
                ? window.Northstar?.menuGlyphs?.forLabel?.(r.label) : null);
            if (r.iconUrl && /^data:image\//.test(r.iconUrl)) {
                // A site's favicon (recently closed): data: images only.
                const img = document.createElement('img');
                img.className = 'ctx-icon-img';
                img.alt = '';
                img.src = r.iconUrl;
                iconEl.appendChild(img);
            }
            else if (glyph && window.Northstar?.menuGlyphs?.[glyph]) {
                // A named Iconaut icon (renderer/lib/menu-glyphs.js), drawn
                // from the map so the row's data never becomes markup.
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
                // An emoji (a space, a container): drawn as its line icon when
                // one exists (renderer/lib/space-glyphs.js), else monochrome text
                // — a colour emoji beside line icons read as clip-art.
                if (window.Northstar?.spaceGlyphs) window.Northstar.spaceGlyphs.render(iconEl, r.icon);
                else iconEl.textContent = r.icon;
            }
            b.appendChild(iconEl);
            const label = document.createElement('span');
            label.className = 'row-title ctx-label';
            if (useMnemonics && r.__ki >= 0) {
                // Underline the access-key letter, built from text nodes so the
                // label is never treated as markup.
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
                // Iconaut `check`, 14px — an icon, never a text glyph.
                trail.classList.add('ctx-check');
                trail.innerHTML = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M3.9 12.54L8.59 17.23Q9.3 17.94 9.97 17.2L20.1 6.06"/></svg>';
                b.setAttribute('aria-checked', 'true');
            }
            else if (r.sub) {
                // Iconaut `chevron-right`, 12px.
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
                // Leaving an open submenu's row for another waits a moment: a
                // pointer on its way into the submenu crosses the rows between.
                clearTimeout(hoverTimer);
                if (depth === 0 && subRow && subRow !== b) {
                    // Aim, not just delay: a pointer still moving more sideways
                    // than down is on its way into the open submenu, so the
                    // switch waits until it settles on this row (Chrome's
                    // safe triangle). Leaving this window for the submenu's
                    // cancels it outright (the document mouseleave below).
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
                    // Enter on the row (a click with no pointer) takes the
                    // keyboard into the submenu.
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

    // Emoji picker shares the overlay so it also paints above the page.
    const buildEmoji = (data) => {
        const menu = document.createElement('div');
        // `icons`: a space's picker — drawn Iconaut icons (space-glyphs.js),
        // keyed by the emoji the space model stores. Otherwise plain emoji.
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

    let shownAt = 0;   // when the current menu went up, for the blur guard
    let shownSeq = 0;  // which open it was, so push and pull don't both build it

    const open = (data) => {
        if (!data)
            return;
        // The push and the pull below can both deliver the FIRST menu. Building
        // it twice is not just wasted work: the rebuild moves keyboard focus
        // back to the first row under a user who has already pressed Down.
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
            // The surface keeps the window's size (and, being transformed, is
            // what the fixed-position card is laid out in), so cutting the view
            // down to the card neither squeezes nor moves it.
            surface.style.cssText = `right:auto;bottom:auto;width:${VIEW.w}px;height:${VIEW.h}px;transform:translate(0px,0px)`;
        }
        const root = data.kind === 'emoji' ? buildEmoji(data) : build(data.rows || [], 0, basePath);
        chain.push(root);
        // A submenu sits beside its row, flipping to the row's left near an edge.
        place(root, data.x, data.y, IS_SUB ? data.rect : undefined);
        shownAt = Date.now();
        if (IS_SUB) {
            if (data.select) selectIn(root, 0);
            if (VIEW) fitView(root, shownSeq);
            return;   // the menu holds the keyboard, not a submenu
        }
        armKeys();
        // No pre-selection — opening a dropdown should not highlight a row. The
        // arrows start from an end (ArrowDown → first) and mnemonics activate a
        // row directly, neither of which needs an initial selection.
    };

    // A submenu's view is cut to its card: once the card is placed (after the
    // web font, which changes its size), shift the surface so the card sits at
    // the view's corner and tell main the card's box in window coordinates.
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
    /* …and ask what is already pending. This view is created BY the first
       right-click, so that click's data can be sent before this script is
       listening — which is why the first right-click of a session opened an
       empty menu and the second one worked. */
    try { window.overlayMenu.ready?.().then(open); }
    catch (e) { /* the push above is the normal path */ }

    // Clear the chain as well as telling main to hide us, so the view never
    // holds a stale menu that could flash on the next open.
    const dismiss = () => {
        clear();
        if (IS_SUB) window.overlayMenu.relay(0, { dismiss: true });
        else window.overlayMenu.dismiss();
    };
    // A press anywhere outside the open menu chain closes it. Listen on the
    // document in CAPTURE so it fires whichever element takes the event — the
    // bare surface, a submenu gutter, the search field — rather than relying on
    // the press landing on #surface specifically (a left-click just outside a
    // menu was landing on nothing the surface listener saw, so it never closed).
    // pointerdown covers mouse, pen and touch in one.
    document.addEventListener('pointerdown', (e) => {
        if (!chain.some(m => m.contains(e.target))) dismiss();
    }, true);
    // A context menu you can only click is half a menu: arrows move, Enter
    // activates, Escape closes, and typing jumps by first letter. Re-armed on
    // every open because the rows are rebuilt each time.
    const armKeys = () => {
        // Menu-bar dropdowns drive their own keyboard (mnemonics + full chain nav,
        // below), so the generic roving-focus/type-ahead helper would fight it.
        if (useMnemonics)
            return;
        const top = chain[chain.length - 1];
        // No focusFirst: opening a menu with the mouse should not pre-select a
        // row (right-clicking the sidebar highlighting the first item read as a
        // stray selection). Arrow keys still start from the top/bottom.
        window.Northstar?.keys?.rows(top || document, { selector: '.ctx-menu-item', onEscape: dismiss });
    };

    // ── Mnemonic / keyboard navigation for menu-bar dropdowns ────────────────
    const itemsOf = (menu) => menu ? [...menu.querySelectorAll('.ctx-menu-item')].filter(b => !b.disabled) : [];
    function selectIn(menu, i) {
        const items = itemsOf(menu);
        if (!items.length)
            return;
        const idx = (i + items.length) % items.length;
        // Class-only selection — no .focus(). The overlay view already holds the
        // keyboard, and focusing individual rows left stray focus rings around.
        items.forEach(b => b.classList.remove('kbd-sel'));
        items[idx].classList.add('kbd-sel');
    }
    /** Open the submenu of `button` (reusing the same builder the mouse uses) and
     *  select its first row. */
    function openSubOf(button, menu) {
        // In the next level's window: the keyboard follows it there.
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

    // ── Keys across the levels ──────────────────────────────────────────────
    // The menu's window has the keyboard. While it is in a submenu, the menu
    // hands each key to that level's window; Left and Escape step back out.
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
            // A menu opened by a click has no row focused, and the row keys
            // listen on the menu: the first arrow steps into it from an end.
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

    // A submenu driven by keys the menu passed on.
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
            // From a submenu: its pick, its dismissal, or the keyboard going deeper.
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
            // Step back out of a submenu; at the root there is nowhere to go.
            if (chain.length > 1) { e.preventDefault(); closeFrom(chain.length - 1); }
            return;
        }
        if (k === 'Enter' || k === ' ') {
            if (selected) { e.preventDefault(); selected.classList.contains('has-sub') ? openSubOf(selected, menu) : selected.click(); }
            return;
        }
        // The access key: open a submenu row, or activate a leaf.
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
    /* The window losing focus should not leave a menu stranded on screen, but
       two kinds of blur are not the user leaving, and acting on either told main
       to hide the menu that had since taken this one's place — which is why
       every other right-click drew nothing. One: opening focuses this view, and
       raising it churns focus for a frame. Two: main hands focus back to the
       chrome when it hides us, so every dismissal echoes back here. A click on
       the surface is different — that one always dismisses, or a full-window
       overlay would be left eating clicks. */
    window.addEventListener('blur', () => {
        // A submenu never has the keyboard: its window's blur means nothing.
        if (IS_SUB || !chain.length || Date.now() - shownAt < 250)
            return;
        // A press in a submenu's view takes the focus for a moment and main
        // hands it straight back (ipc/ctxmenu.js): only a blur that lasts is
        // the user leaving.
        setTimeout(() => { if (chain.length && !document.hasFocus()) dismiss(); }, 80);
    });
})();
