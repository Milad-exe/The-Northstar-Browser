// tab views sit on top of the chrome, so a menu drawn in the chrome would end up behind the page
// callbacks can't cross IPC: the chrome sends labels and gets back the path of the picked row
const log = require('../features/log');
const { createOverlayView } = require('../features/overlay-view');
const popupDismiss = require('../features/popup-dismiss');

async function ensureMenu(windowRecord) {
    if (windowRecord.ctxMenu) {
        if (windowRecord.ctxMenuReady)
            await windowRecord.ctxMenuReady;
        return windowRecord.ctxMenu;
    }
    // size it before the page loads, place() clamps to the viewport and at 0x0 the first menu
    // opened in the top-left corner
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
    // the menu can't take a click while its window is inactive, so close it when the window loses focus
    // opening it also blurs the window for a moment, hence the 250 ms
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
        // the card gets measured before it's shown
        webPreferences: { transparent: true, backgroundThrottling: false },
        logTag: 'ctxmenu',
    });
    windowRecord.ctxSubs[i] = view;
    // clicking a submenu (or just creating one) moves the focus to it, so give it back to the menu
    // has to wait a tick, it gets lost if the submenu is still taking focus
    const keepOnMenu = () => setImmediate(() => {
        try { if (windowRecord.ctxMenuOpen) windowRecord.ctxMenu?.webContents.focus(); }
        catch (e) { log.debug('ctxmenu', 'refocus menu', e); }
    });
    view.webContents.on('focus', keepOnMenu);
    keepOnMenu(); // creating it may already have taken the focus
    windowRecord.ctxSubReady[i] = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await windowRecord.ctxSubReady[i];
    return view;
}

// the submenu's view is cropped to its card, so there's no room for a shadow
// the main menu covers the whole window and draws it instead
function subShadow(windowRecord, msg) {
    try { windowRecord.ctxMenu?.webContents.send('ctxmenu:relay', { shadow: msg }); }
    catch (e) { log.debug('ctxmenu', 'submenu shadow', e); }
}

// hides level `from` and everything deeper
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

// returns 1 or 2, or 0 if it's not a submenu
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
        // turned off in open()
        try { windowRecord.window.webContents.send('menu-capture', false); }
        catch (e) { log.debug('ctxmenu', 'menu-capture off', e); }
        try { require('../features/focus-return').handBack(windowRecord, windowRecord.ctxMenu); }
        catch (e) { log.debug('ctxmenu', 'hideMenu', e); }
    }
    catch (e) { log.debug('ctxmenu', 'hideMenu', e); }
}

popupDismiss.add({
    name: 'ctxmenu',
    isOpen: windowRecord => !!windowRecord.ctxMenuOpen,
    view: windowRecord => windowRecord.ctxMenu,
    // a click in a submenu counts as inside the menu
    extraViews: windowRecord => windowRecord.ctxSubs || [],
    close: hideMenu,
});

function register(ipcMain, { windowManager }) {
    async function openMenu(windowRecord, data) {
        if (!windowRecord)
            return false;
        // set this before creating the view, the page asks for it while loading and the
        // first menu would open empty
        windowRecord.ctxMenuSeq = (windowRecord.ctxMenuSeq || 0) + 1;
        data = { ...data, seq: windowRecord.ctxMenuSeq };
        windowRecord.ctxMenuPending = data;
        hideSubs(windowRecord, 1);
        try {
            const view = await ensureMenu(windowRecord);
            const b = windowRecord.window.getContentBounds();
            // covers the whole window so it can catch clicks outside the menu
            view.setBounds({ x: 0, y: 0, width: b.width, height: b.height });
            // it's only created once, so newer tabs end up above it
            try {
                windowRecord.window.contentView.removeChildView(view);
                windowRecord.window.contentView.addChildView(view);
            }
            catch (e) { log.debug('ctxmenu', 'ctxmenu:open', e); }
            view.setVisible(true);
            windowRecord.ctxMenuOpen = true;
            popupDismiss.arm(windowRecord);
            windowRecord.ctxMenuShownAt = Date.now();
            // on Windows a click on a drag region goes to the OS even with this on top,
            // so the menu would stay open
            try { windowRecord.window.webContents.send('menu-capture', true); }
            catch (e) { log.debug('ctxmenu', 'menu-capture on', e); }
            // if the page already loaded it won't ask again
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
        // no owner means the chrome handles the pick
        if (windowRecord) windowRecord.ctxMenuOwner = null;
        return openMenu(windowRecord, data);
    });
    // null when nothing is open, so a reload doesn't bring back the last menu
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

    // level N opens beside a row in level N-1, deeper ones close
    // the rect is relative to the sender's view, which starts at its card's corner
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
            // another row was hovered or the menu closed while this loaded
            if (windowRecord.ctxSubData[level - 1] !== data || !windowRecord.ctxMenuOpen)
                return;
            // laid out against the full window first, ctxmenu:sub-fit crops it
            view.setBounds({ x: 0, y: 0, width: cb.width, height: cb.height });
            view.webContents.send('ctxmenu:data', data);
        }
        catch (err) {
            log.error('ctxmenu', 'could not open a submenu', err);
        }
    });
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
    ipcMain.on('ctxmenu:sub-close', (_e, level) => {
        const windowRecord = windowManager.getWindowByWebContents(_e.sender);
        if (windowRecord)
            hideSubs(windowRecord, Math.max(1, Number(level) | 0));
    });
    // picks and Escape in a submenu go to the main menu, held keys go to the submenu that has focus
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

    // menus opened by main keep their callback here, the rest go back to the chrome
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

    // lets the main process open this same menu, see overlay-menu.js
    require('../features/overlay-menu').setMenuHandlers((windowRecord, data, onPick) => {
        windowRecord.ctxMenuOwner = onPick;
        openMenu(windowRecord, data);
    }, (windowRecord) => hideMenu(windowRecord));
}

module.exports = { register, hideMenu };
