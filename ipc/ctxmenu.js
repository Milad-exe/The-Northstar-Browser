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

async function ensureMenu(windowRecord) {
    if (windowRecord.ctxMenu) {
        if (windowRecord.ctxMenuReady)
            await windowRecord.ctxMenuReady;
        return windowRecord.ctxMenu;
    }
    // Size it BEFORE the page loads. The first right-click of a session is what
    // creates this view, and the page asks for its data while loading — with a
    // 0x0 viewport, every "keep it on screen" clamp in place() collapsed to the
    // 6px margin and the first menu opened in the window's top-left corner
    // instead of under the cursor.
    let bounds;
    try {
        const b0 = windowRecord.window.getContentBounds();
        bounds = { x: 0, y: 0, width: b0.width, height: b0.height };
    }
    catch (e) { log.debug('ctxmenu', 'ensureMenu bounds', e); }
    const view = createOverlayView(windowRecord.window, {
        preload: 'ctxmenu-preload.js',
        page: 'renderer/CtxMenu/index.html',
        hidden: true,
        bounds,
        webPreferences: { transparent: true },
        logTag: 'ctxmenu',
    });
    windowRecord.ctxMenu = view;
    // Close the menu when its WINDOW goes inactive — an app switch, or a system
    // notification (macOS "Software Update", …) stealing focus. The menu is a
    // separate overlay view that cannot take first-mouse while its window is not
    // key, so a menu left open across a deactivation just sat there looking
    // frozen: the click that should pick a row instead spent itself reactivating
    // the window. Hooked once, here, when the view is first created. Guarded by
    // the same 250ms the renderer's own blur guard uses, so the focus churn as
    // the menu opens (which briefly blurs the window) can't self-close it.
    if (!windowRecord._ctxBlurHooked) {
        windowRecord._ctxBlurHooked = true;
        windowRecord.window.on('blur', () => {
            if (windowRecord.ctxMenuOpen && Date.now() - (windowRecord.ctxMenuShownAt || 0) > 250)
                hideMenu(windowRecord);
        });
    }
    windowRecord.ctxMenuReady = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await windowRecord.ctxMenuReady;
    return view;
}

/* ── Submenus ────────────────────────────────────────────────────────────────
   Each level of a menu below the first is a view of its own (`#sub1`,
   `#sub2` — the CEF build's overlays.rs SUBMENUS): the menu's own view stays
   full-window for its click-outside, and a submenu's view is cut to its card,
   so the pointer still reaches the menu beside it. A submenu never keeps the
   keyboard: the menu holds it and relays keys on (renderer/CtxMenu). */
const SUB_LEVELS = 2;

async function ensureSub(windowRecord, level) {
    windowRecord.ctxSubs = windowRecord.ctxSubs || [];
    windowRecord.ctxSubReady = windowRecord.ctxSubReady || [];
    const i = level - 1;
    if (windowRecord.ctxSubs[i]) {
        await windowRecord.ctxSubReady[i];
        return windowRecord.ctxSubs[i];
    }
    const view = createOverlayView(windowRecord.window, {
        preload: 'ctxmenu-preload.js',
        page: 'renderer/CtxMenu/index.html',
        loadOptions: { hash: 'sub' + level },
        hidden: true,
        // Laid out while hidden (the card is measured before it shows).
        webPreferences: { transparent: true, backgroundThrottling: false },
        logTag: 'ctxmenu',
    });
    windowRecord.ctxSubs[i] = view;
    // A press in a submenu focuses its view; the menu keeps the keyboard. So
    // does being made: the menu took that for you leaving, and closed.
    // A moment later: given back while it is still being taken, it is lost.
    const keepOnMenu = () => setImmediate(() => {
        try { if (windowRecord.ctxMenuOpen) windowRecord.ctxMenu?.webContents.focus(); }
        catch (e) { log.debug('ctxmenu', 'refocus menu', e); }
    });
    view.webContents.on('focus', keepOnMenu);
    keepOnMenu(); // it took it while being made, before this listened
    windowRecord.ctxSubReady[i] = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await windowRecord.ctxSubReady[i];
    return view;
}

/* A submenu's view is cut to its card so the pointer reaches the menu beside
   it, which leaves no room for a shadow. The menu's own view covers the whole
   window, so it draws the submenu's shadow, underneath it. */
function subShadow(windowRecord, msg) {
    try { windowRecord.ctxMenu?.webContents.send('ctxmenu:relay', { shadow: msg }); }
    catch (e) { log.debug('ctxmenu', 'submenu shadow', e); }
}

/** Hide submenu level `from` and every deeper one. */
function hideSubs(windowRecord, from = 1) {
    for (let level = Math.max(1, from); level <= SUB_LEVELS; level++) {
        const i = level - 1;
        if (windowRecord.ctxSubData) windowRecord.ctxSubData[i] = null;
        const v = windowRecord.ctxSubs?.[i];
        if (!v)
            continue;
        try { v.setVisible(false); }
        catch (e) { log.debug('ctxmenu', 'hide submenu', e); }
    }
    subShadow(windowRecord, { from });
}

/** The submenu level (1, 2) `wc` is the view of, or 0. */
function subLevelOf(windowRecord, wc) {
    const i = (windowRecord.ctxSubs || []).findIndex(v => v?.webContents === wc);
    return i < 0 ? 0 : i + 1;
}

function hideMenu(windowRecord) {
    if (!windowRecord?.ctxMenu)
        return;
    hideSubs(windowRecord, 1);
    try {
        windowRecord.ctxMenu.setVisible(false);
        windowRecord.ctxMenuOpen = false;
        windowRecord.ctxMenuPending = null;
        // Restore the window-drag regions the open() call neutralised.
        try { windowRecord.window.webContents.send('menu-capture', false); }
        catch (e) { log.debug('ctxmenu', 'menu-capture off', e); }
        // The overlay took keyboard focus when it opened; hand it back to the
        // surface that had it (usually the page), as the CEF build does.
        try { require('../features/focus-return').handBack(windowRecord, windowRecord.ctxMenu); }
        catch (e) { log.debug('ctxmenu', 'hideMenu', e); }
    }
    catch (e) { log.debug('ctxmenu', 'hideMenu', e); }
}

popupDismiss.add({
    name: 'ctxmenu',
    isOpen: windowRecord => !!windowRecord.ctxMenuOpen,
    view: windowRecord => windowRecord.ctxMenu,
    // Its submenu levels are the same menu: a press in one is inside it.
    extraViews: windowRecord => windowRecord.ctxSubs || [],
    close: hideMenu,
});

function register(ipcMain, { windowManager }) {
    async function openMenu(windowRecord, data) {
        if (!windowRecord)
            return false;
        /* Record what to show BEFORE the view exists. On the first right-click of
           a session this call is what creates the view, and the page asks for
           its data while it is loading — i.e. before this handler resumes past
           the await. Setting it afterwards meant the pull found nothing and the
           push had already gone out to a page that was not listening yet, so
           the first menu opened empty and the second worked. */
        windowRecord.ctxMenuSeq = (windowRecord.ctxMenuSeq || 0) + 1;
        data = { ...data, seq: windowRecord.ctxMenuSeq };
        windowRecord.ctxMenuPending = data;
        // A menu opening (again) starts with no submenu up.
        hideSubs(windowRecord, 1);
        try {
            const view = await ensureMenu(windowRecord);
            const b = windowRecord.window.getContentBounds();
            // Full-window: the overlay owns the chain and the click-outside, so
            // it must cover everything the pointer might land on.
            view.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
            // Raise above the tab views — the overlay is created once and would
            // otherwise sink behind any tab added after it.
            try {
                windowRecord.window.contentView.removeChildView(view);
                windowRecord.window.contentView.addChildView(view);
            }
            catch (e) { log.debug('ctxmenu', 'ctxmenu:open', e); }
            view.setVisible(true);
            windowRecord.ctxMenuOpen = true;
            popupDismiss.arm(windowRecord); // watch for a press outside it
            windowRecord.ctxMenuShownAt = Date.now();
            // Tell the chrome to drop its window-drag regions while the menu is up.
            // On Windows a drag region is hit-tested by the OS as the title-bar
            // caption even with this overlay on top, so a click there never reaches
            // the overlay's dismiss handler — the menu got stuck open. no-drag makes
            // the click land on the overlay, which closes it.
            try { windowRecord.window.webContents.send('menu-capture', true); }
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
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        // The chrome owns callbacks for menus it raises.
        if (windowRecord) windowRecord.ctxMenuOwner = null;
        return openMenu(windowRecord, data);
    });
    /* What the menu should be showing, asked for by the page once it is ready.
       Returns null when nothing is pending, so a reload of an idle view draws
       nothing rather than re-opening the last menu. */
    ipcMain.handle('ctxmenu:ready', (_e) => {
        for (const windowRecord of [...windowManager.getAllWindows(), ...(windowManager.satellites || [])]) {
            if (windowRecord.ctxMenu?.webContents === _e.sender)
                return windowRecord.ctxMenuPending || null;
            const level = subLevelOf(windowRecord, _e.sender);
            if (level)
                return windowRecord.ctxSubData?.[level - 1] || null;
        }
        return null;
    });

    /* A row with a submenu is hovered (or opened from the keyboard) in level
       `level - 1`: level `level` shows its rows beside the row, in its own
       view. Deeper levels close. The row's rect arrives in the sender's view
       coordinates; a submenu view sits at its card's corner, so add that. */
    ipcMain.on('ctxmenu:sub', async (_e, raw) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        const level = Number(raw?.level) | 0;
        if (!windowRecord || level < 1 || level > SUB_LEVELS || !raw || typeof raw !== 'object')
            return;
        hideSubs(windowRecord, level);
        if (!windowRecord.ctxMenuOpen)
            return;
        let offsetX = 0, offsetY = 0;
        const from = subLevelOf(windowRecord, _e.sender);
        if (from) {
            try { const b = windowRecord.ctxSubs[from - 1].getBounds(); offsetX = b.x; offsetY = b.y; }
            catch (e) { log.debug('ctxmenu', 'submenu origin', e); }
        }
        const r = raw.rect || {};
        const toNumber = (v) => (Number.isFinite(+v) ? +v : 0);
        const rect = { left: toNumber(r.left) + offsetX, right: toNumber(r.right) + offsetX, top: toNumber(r.top) + offsetY, bottom: toNumber(r.bottom) + offsetY };
        let cb;
        try { cb = windowRecord.window.getContentBounds(); }
        catch (e) { log.debug('ctxmenu', 'submenu bounds', e); return; }
        windowRecord.ctxMenuSeq = (windowRecord.ctxMenuSeq || 0) + 1;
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
            seq: windowRecord.ctxMenuSeq,
        };
        windowRecord.ctxSubData = windowRecord.ctxSubData || [];
        windowRecord.ctxSubData[level - 1] = data;
        try {
            const view = await ensureSub(windowRecord, level);
            // Superseded (another row, a close) while the view was loading.
            if (windowRecord.ctxSubData[level - 1] !== data || !windowRecord.ctxMenuOpen)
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
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        const level = windowRecord ? subLevelOf(windowRecord, _e.sender) : 0;
        if (!level || !windowRecord.ctxMenuOpen || !box)
            return;
        const data = windowRecord.ctxSubData?.[level - 1];
        if (!data || data.seq !== box.seq)
            return;
        const view = windowRecord.ctxSubs[level - 1];
        const n = (v) => Math.round(Number.isFinite(+v) ? +v : 0);
        try {
            const at = { x: n(box.x), y: n(box.y), width: Math.max(1, n(box.w)), height: Math.max(1, n(box.h)) };
            view.setBounds(at);
            windowRecord.window.contentView.removeChildView(view);
            windowRecord.window.contentView.addChildView(view);
            view.setVisible(true);
            subShadow(windowRecord, { from: level, level, ...at });
        }
        catch (e) { log.warn('ctxmenu', 'show submenu', e); }
    });
    // The pointer moved to a row without one: level `level` and deeper close.
    ipcMain.on('ctxmenu:sub-close', (_e, level) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord)
            hideSubs(windowRecord, Math.max(1, Number(level) | 0));
    });
    /* Between the levels of one menu: a pick or Escape in a submenu goes to
       the menu (which owns the pick); keys the menu holds go to the submenu
       the keyboard is in. */
    ipcMain.on('ctxmenu:relay', (_e, to, msg) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (!windowRecord || !windowRecord.ctxMenuOpen)
            return;
        const level = Number(to) | 0;
        let view = null;
        if (level === 0)
            view = windowRecord.ctxMenu;
        else if (level <= SUB_LEVELS && windowRecord.ctxSubData?.[level - 1])
            view = windowRecord.ctxSubs?.[level - 1];
        if (!view)
            return;
        try { view.webContents.send('ctxmenu:relay', msg); }
        catch (e) { log.debug('ctxmenu', 'relay', e); }
    });

    /* A pick goes to whoever opened the menu. Normally that is the chrome, which
       owns the callbacks for menus it raised; when MAIN raised it (a page,
       bookmark or space menu going through features/overlay-menu) the callback
       is held here instead and the chrome is not involved. */
    const settle = (windowRecord, result) => {
        hideMenu(windowRecord);
        const own = windowRecord.ctxMenuOwner;
        windowRecord.ctxMenuOwner = null;
        if (own) {
            try { own(result); }
            catch (e) { log.warn('ctxmenu', 'menu callback threw', e); }
            return;
        }
        try { windowRecord.window.webContents.send('ctxmenu:picked', result); }
        catch (e) { log.debug('ctxmenu', 'settle', e); }
    };
    ipcMain.on('ctxmenu:pick', (_e, result) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord) settle(windowRecord, result);
    });
    ipcMain.on('ctxmenu:dismiss', (_e) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord) settle(windowRecord, null);
    });

    /* Let main-process code raise this same menu (features/overlay-menu.js
       adapts an Electron template to it), so a right-click on a page looks like
       a right-click on the sidebar. */
    require('../features/overlay-menu').setMenuHandlers((windowRecord, data, onPick) => {
        windowRecord.ctxMenuOwner = onPick;
        openMenu(windowRecord, data);
    }, (windowRecord) => hideMenu(windowRecord));
}

module.exports = { register, hideMenu };
