/**
 * IPC handlers — the context-menu overlay.
 *
 * Chrome context menus are chrome DOM, but every tab is a WebContentsView
 * composited OVER the chrome, so a chrome-drawn menu is hidden behind the page.
 * This hosts them in their own view instead (same pattern as the downloads
 * panel and folder dropdown), sized to the whole window so the menu chain and
 * its click-outside handling all live in one place.
 *
 * Handlers can't cross IPC, so the chrome sends row *labels* and gets back the
 * path of indices that was picked; it owns the actual callbacks.
 */
const log = require('../features/log');
const { createOverlayView } = require('../features/overlay-view');
const popupDismiss = require('../features/popup-dismiss');

async function ensureMenu(wd) {
    if (wd.ctxMenu) {
        if (wd.ctxMenuReady)
            await wd.ctxMenuReady;
        return wd.ctxMenu;
    }
    // Size it BEFORE the page loads. The first right-click of a session is what
    // creates this view, and the page asks for its data while loading — with a
    // 0x0 viewport, every "keep it on screen" clamp in place() collapsed to the
    // 6px margin and the first menu opened in the window's top-left corner
    // instead of under the cursor.
    let bounds;
    try {
        const b0 = wd.window.getContentBounds();
        bounds = { x: 0, y: 0, width: b0.width, height: b0.height };
    }
    catch (e) { log.debug('ctxmenu', 'ensureMenu bounds', e); }
    const view = createOverlayView(wd.window, {
        preload: 'ctxmenu-preload.js',
        page: 'renderer/CtxMenu/index.html',
        hidden: true,
        bounds,
        webPreferences: { transparent: true },
        logTag: 'ctxmenu',
    });
    wd.ctxMenu = view;
    // Close the menu when its WINDOW goes inactive — an app switch, or a system
    // notification (macOS "Software Update", …) stealing focus. The menu is a
    // separate overlay view that cannot take first-mouse while its window is not
    // key, so a menu left open across a deactivation just sat there looking
    // frozen: the click that should pick a row instead spent itself reactivating
    // the window. Hooked once, here, when the view is first created. Guarded by
    // the same 250ms the renderer's own blur guard uses, so the focus churn as
    // the menu opens (which briefly blurs the window) can't self-close it.
    if (!wd._ctxBlurHooked) {
        wd._ctxBlurHooked = true;
        wd.window.on('blur', () => {
            if (wd.ctxMenuOpen && Date.now() - (wd.ctxMenuShownAt || 0) > 250)
                hideMenu(wd);
        });
    }
    wd.ctxMenuReady = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await wd.ctxMenuReady;
    return view;
}

/* ── Submenus ────────────────────────────────────────────────────────────────
   Each level of a menu below the first is a view of its own (`#sub1`,
   `#sub2` — the CEF build's overlays.rs SUBMENUS): the menu's own view stays
   full-window for its click-outside, and a submenu's view is cut to its card,
   so the pointer still reaches the menu beside it. A submenu never keeps the
   keyboard: the menu holds it and relays keys on (renderer/CtxMenu). */
const SUB_LEVELS = 2;

async function ensureSub(wd, level) {
    wd.ctxSubs = wd.ctxSubs || [];
    wd.ctxSubReady = wd.ctxSubReady || [];
    const i = level - 1;
    if (wd.ctxSubs[i]) {
        await wd.ctxSubReady[i];
        return wd.ctxSubs[i];
    }
    const view = createOverlayView(wd.window, {
        preload: 'ctxmenu-preload.js',
        page: 'renderer/CtxMenu/index.html',
        loadOptions: { hash: 'sub' + level },
        hidden: true,
        // Laid out while hidden (the card is measured before it shows).
        webPreferences: { transparent: true, backgroundThrottling: false },
        logTag: 'ctxmenu',
    });
    wd.ctxSubs[i] = view;
    // A press in a submenu focuses its view; the menu keeps the keyboard. So
    // does being made: the menu took that for you leaving, and closed.
    // A moment later: given back while it is still being taken, it is lost.
    const keepOnMenu = () => setImmediate(() => {
        try { if (wd.ctxMenuOpen) wd.ctxMenu?.webContents.focus(); }
        catch (e) { log.debug('ctxmenu', 'refocus menu', e); }
    });
    view.webContents.on('focus', keepOnMenu);
    keepOnMenu(); // it took it while being made, before this listened
    wd.ctxSubReady[i] = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await wd.ctxSubReady[i];
    return view;
}

/* A submenu's view is cut to its card so the pointer reaches the menu beside
   it, which leaves no room for a shadow. The menu's own view covers the whole
   window, so it draws the submenu's shadow, underneath it. */
function subShadow(wd, msg) {
    try { wd.ctxMenu?.webContents.send('ctxmenu:relay', { shadow: msg }); }
    catch (e) { log.debug('ctxmenu', 'submenu shadow', e); }
}

/** Hide submenu level `from` and every deeper one. */
function hideSubs(wd, from = 1) {
    for (let level = Math.max(1, from); level <= SUB_LEVELS; level++) {
        const i = level - 1;
        if (wd.ctxSubData) wd.ctxSubData[i] = null;
        const v = wd.ctxSubs?.[i];
        if (!v)
            continue;
        try { v.setVisible(false); }
        catch (e) { log.debug('ctxmenu', 'hide submenu', e); }
    }
    subShadow(wd, { from });
}

/** The submenu level (1, 2) `wc` is the view of, or 0. */
function subLevelOf(wd, wc) {
    const i = (wd.ctxSubs || []).findIndex(v => v?.webContents === wc);
    return i < 0 ? 0 : i + 1;
}

function hideMenu(wd) {
    if (!wd?.ctxMenu)
        return;
    hideSubs(wd, 1);
    try {
        wd.ctxMenu.setVisible(false);
        wd.ctxMenuOpen = false;
        wd.ctxMenuPending = null;
        // Restore the window-drag regions the open() call neutralised.
        try { wd.window.webContents.send('menu-capture', false); }
        catch (e) { log.debug('ctxmenu', 'menu-capture off', e); }
        // The overlay took keyboard focus when it opened; hand it back to the
        // surface that had it (usually the page), as the CEF build does.
        try { require('../features/focus-return').handBack(wd, wd.ctxMenu); }
        catch (e) { log.debug('ctxmenu', 'hideMenu', e); }
    }
    catch (e) { log.debug('ctxmenu', 'hideMenu', e); }
}

popupDismiss.add({
    name: 'ctxmenu',
    isOpen: wd => !!wd.ctxMenuOpen,
    view: wd => wd.ctxMenu,
    // Its submenu levels are the same menu: a press in one is inside it.
    also: wd => wd.ctxSubs || [],
    close: hideMenu,
});

function register(ipcMain, { wm }) {
    async function openMenu(wd, data) {
        if (!wd)
            return false;
        /* Record what to show BEFORE the view exists. On the first right-click of
           a session this call is what creates the view, and the page asks for
           its data while it is loading — i.e. before this handler resumes past
           the await. Setting it afterwards meant the pull found nothing and the
           push had already gone out to a page that was not listening yet, so
           the first menu opened empty and the second worked. */
        wd.ctxMenuSeq = (wd.ctxMenuSeq || 0) + 1;
        data = { ...data, seq: wd.ctxMenuSeq };
        wd.ctxMenuPending = data;
        // A menu opening (again) starts with no submenu up.
        hideSubs(wd, 1);
        try {
            const view = await ensureMenu(wd);
            const b = wd.window.getContentBounds();
            // Full-window: the overlay owns the chain and the click-outside, so
            // it must cover everything the pointer might land on.
            view.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
            // Raise above the tab views — the overlay is created once and would
            // otherwise sink behind any tab added after it.
            try {
                wd.window.contentView.removeChildView(view);
                wd.window.contentView.addChildView(view);
            }
            catch (e) { log.debug('ctxmenu', 'ctxmenu:open', e); }
            view.setVisible(true);
            wd.ctxMenuOpen = true;
            popupDismiss.arm(wd); // watch for a press outside it
            wd.ctxMenuShownAt = Date.now();
            // Tell the chrome to drop its window-drag regions while the menu is up.
            // On Windows a drag region is hit-tested by the OS as the title-bar
            // caption even with this overlay on top, so a click there never reaches
            // the overlay's dismiss handler — the menu got stuck open. no-drag makes
            // the click land on the overlay, which closes it.
            try { wd.window.webContents.send('menu-capture', true); }
            catch (e) { log.debug('ctxmenu', 'menu-capture on', e); }
            /* Push as well: an already-loaded view is not going to pull again. */
            view.webContents.send('ctxmenu:data', data);
            try { view.webContents.focus(); }
            catch (e) { log.debug('ctxmenu', 'ctxmenu:open', e); }
            return true;
        }
        catch (err) {
            log.error('ctxmenu', 'could not open the menu', err);
            return false;
        }
    }
    ipcMain.handle('ctxmenu:open', (_e, data) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        // The chrome owns callbacks for menus it raises.
        if (wd) wd.ctxMenuOwner = null;
        return openMenu(wd, data);
    });
    /* What the menu should be showing, asked for by the page once it is ready.
       Returns null when nothing is pending, so a reload of an idle view draws
       nothing rather than re-opening the last menu. */
    ipcMain.handle('ctxmenu:ready', (_e) => {
        for (const wd of [...wm.getAllWindows(), ...(wm.satellites || [])]) {
            if (wd.ctxMenu?.webContents === _e.sender)
                return wd.ctxMenuPending || null;
            const level = subLevelOf(wd, _e.sender);
            if (level)
                return wd.ctxSubData?.[level - 1] || null;
        }
        return null;
    });

    /* A row with a submenu is hovered (or opened from the keyboard) in level
       `level - 1`: level `level` shows its rows beside the row, in its own
       view. Deeper levels close. The row's rect arrives in the sender's view
       coordinates; a submenu view sits at its card's corner, so add that. */
    ipcMain.on('ctxmenu:sub', async (_e, raw) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        const level = Number(raw?.level) | 0;
        if (!wd || level < 1 || level > SUB_LEVELS || !raw || typeof raw !== 'object')
            return;
        hideSubs(wd, level);
        if (!wd.ctxMenuOpen)
            return;
        let ox = 0, oy = 0;
        const from = subLevelOf(wd, _e.sender);
        if (from) {
            try { const b = wd.ctxSubs[from - 1].getBounds(); ox = b.x; oy = b.y; }
            catch (e) { log.debug('ctxmenu', 'submenu origin', e); }
        }
        const r = raw.rect || {};
        const num = (v) => (Number.isFinite(+v) ? +v : 0);
        const rect = { left: num(r.left) + ox, right: num(r.right) + ox, top: num(r.top) + oy, bottom: num(r.bottom) + oy };
        let cb;
        try { cb = wd.window.getContentBounds(); }
        catch (e) { log.debug('ctxmenu', 'submenu bounds', e); return; }
        wd.ctxMenuSeq = (wd.ctxMenuSeq || 0) + 1;
        const data = {
            level,
            rows: Array.isArray(raw.rows) ? raw.rows : [],
            path: Array.isArray(raw.path) ? raw.path : [],
            mnemonics: !!raw.mnemonics,
            select: !!raw.select,
            rect,
            x: rect.right - 2,
            y: rect.top - 5,
            view: { w: cb.width, h: cb.height },
            seq: wd.ctxMenuSeq,
        };
        wd.ctxSubData = wd.ctxSubData || [];
        wd.ctxSubData[level - 1] = data;
        try {
            const view = await ensureSub(wd, level);
            // Superseded (another row, a close) while the view was loading.
            if (wd.ctxSubData[level - 1] !== data || !wd.ctxMenuOpen)
                return;
            // Laid out against the whole window; ctxmenu:sub-fit cuts it down.
            view.setBounds({ x: 0, y: 0, width: cb.width, height: cb.height });
            view.webContents.send('ctxmenu:data', data);
        }
        catch (err) {
            log.error('ctxmenu', 'could not open a submenu', err);
        }
    });
    // The submenu's card is placed: cut its view to it, show it above the menu.
    ipcMain.on('ctxmenu:sub-fit', (_e, box) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        const level = wd ? subLevelOf(wd, _e.sender) : 0;
        if (!level || !wd.ctxMenuOpen || !box)
            return;
        const data = wd.ctxSubData?.[level - 1];
        if (!data || data.seq !== box.seq)
            return;
        const view = wd.ctxSubs[level - 1];
        const n = (v) => Math.round(Number.isFinite(+v) ? +v : 0);
        try {
            const at = { x: n(box.x), y: n(box.y), width: Math.max(1, n(box.w)), height: Math.max(1, n(box.h)) };
            view.setBounds(at);
            wd.window.contentView.removeChildView(view);
            wd.window.contentView.addChildView(view);
            view.setVisible(true);
            subShadow(wd, { from: level, level, ...at });
        }
        catch (e) { log.warn('ctxmenu', 'show submenu', e); }
    });
    // The pointer moved to a row without one: level `level` and deeper close.
    ipcMain.on('ctxmenu:sub-close', (_e, level) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd)
            hideSubs(wd, Math.max(1, Number(level) | 0));
    });
    /* Between the levels of one menu: a pick or Escape in a submenu goes to
       the menu (which owns the pick); keys the menu holds go to the submenu
       the keyboard is in. */
    ipcMain.on('ctxmenu:relay', (_e, to, msg) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd || !wd.ctxMenuOpen)
            return;
        const level = Number(to) | 0;
        let view = null;
        if (level === 0)
            view = wd.ctxMenu;
        else if (level <= SUB_LEVELS && wd.ctxSubData?.[level - 1])
            view = wd.ctxSubs?.[level - 1];
        if (!view)
            return;
        try { view.webContents.send('ctxmenu:relay', msg); }
        catch (e) { log.debug('ctxmenu', 'relay', e); }
    });

    /* A pick goes to whoever opened the menu. Normally that is the chrome, which
       owns the callbacks for menus it raised; when MAIN raised it (a page,
       bookmark or space menu going through features/overlay-menu) the callback
       is held here instead and the chrome is not involved. */
    const settle = (wd, result) => {
        hideMenu(wd);
        const own = wd.ctxMenuOwner;
        wd.ctxMenuOwner = null;
        if (own) {
            try { own(result); }
            catch (e) { log.warn('ctxmenu', 'menu callback threw', e); }
            return;
        }
        try { wd.window.webContents.send('ctxmenu:picked', result); }
        catch (e) { log.debug('ctxmenu', 'settle', e); }
    };
    ipcMain.on('ctxmenu:pick', (_e, result) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd) settle(wd, result);
    });
    ipcMain.on('ctxmenu:dismiss', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd) settle(wd, null);
    });

    /* Let main-process code raise this same menu (features/overlay-menu.js
       adapts an Electron template to it), so a right-click on a page looks like
       a right-click on the sidebar. */
    require('../features/overlay-menu').provide((wd, data, onPick) => {
        wd.ctxMenuOwner = onPick;
        openMenu(wd, data);
    }, (wd) => hideMenu(wd));
}

module.exports = { register, hideMenu };
