'use strict';
/**
 * The classic menu bar — File / Edit / View / History / Bookmarks / Spaces /
 * Tools / Help — as a Firefox-style bar: hidden on Windows/Linux until Alt is
 * pressed (window-manager.js sets autoHideMenuBar), and the system menu bar on
 * macOS.
 *
 * KEY RULE — the accelerators are DISPLAY ONLY on Windows/Linux
 * (`registerAccelerator: false`). Every keyboard shortcut in this browser is
 * handled by Shortcuts.handleInput on `before-input-event`, which acts on the
 * ACTIVE TAB rather than whichever webContents holds focus. If the menu also
 * bound these keys they would fire twice — the exact reason the app shipped with
 * no menu bar on those platforms. The menu still shows the shortcut next to each
 * item (so it is discoverable) and still runs the action when CLICKED; it just
 * does not own the key.
 *
 * macOS is the exception: the OS delivers standard shortcuts THROUGH the menu's
 * key-equivalents, so the appMenu/editMenu roles and the Cmd+1-9 tab items
 * register normally there — but the browser actions (Cmd+T/W/R/zoom) still stay
 * on before-input-event, so they carry `registerAccelerator: false` too and are
 * not double-bound.
 *
 * Every action runs against the MOST-RECENTLY-FOCUSED window, resolved fresh on
 * each click, so the menu drives whatever window you are looking at. What a row
 * is called, shows and does comes from the command list (features/commands.js).
 */
const { Menu, app, webContents } = require('electron');
const log = require('./log');
const commands = require('./commands');

let windowManager = null;
const isMac = process.platform === 'darwin';

function focusedRecord() {
    if (!windowManager)
        return null;
    try { return (windowManager.getMostRecentlyFocusedWindow?.() || windowManager.getPrimaryWindow?.()) || null; }
    catch { return null; }
}
const activeTabWc = () => {
    const windowRecord = focusedRecord();
    const t = windowRecord?.tabs;
    const tab = t && t.tab(t.activeTabIndex)?.view;
    return (tab && tab.webContents && !tab.webContents.isDestroyed()) ? tab.webContents : null;
};
/** What Edit → Undo/Cut/Copy/Paste act on: the page or chrome you were editing.
 *  Not simply the focused webContents — clicking an item in the in-chrome menu
 *  bar's dropdown (an overlay) gives THE MENU focus, so Copy copied nothing. */
const focusedWc = () => {
    const windowRecord = focusedRecord();
    let f = null;
    try { f = webContents.getFocusedWebContents(); } catch { f = null; }
    const live = (wc) => wc && !wc.isDestroyed?.();
    const isContent = (wc) => windowRecord && (wc === windowRecord.window?.webContents
        || [...(windowRecord.tabs?.records?.values() || [])].some(r => r.view?.webContents === wc));
    if (live(f) && (!windowRecord || isContent(f)))
        return f;
    if (live(windowRecord?.lastEditTarget))
        return windowRecord.lastEditTarget;
    return activeTabWc();
};

/** A command's row, run in the focused window. `live`: built as the menu opens,
 *  so it shows whether the command can be used now. The native bar is built
 *  once and would go on showing that moment's answer, so it shows none. No
 *  icons either way: a menu bar's rows carry an access key instead. */
const commandRow = (id, live) => ({
    ...commands.menuItem(id, { tabs: live ? focusedRecord()?.tabs : null }),
    glyph: undefined,
    click: () => {
        const windowRecord = focusedRecord();
        if (windowRecord)
            commands.run(id, { tabs: windowRecord.tabs });
        else if (id === 'newWindow' || id === 'newPrivateWindow') // macOS, every window closed
            windowManager?.createWindow(...(id === 'newPrivateWindow' ? [800, 600, { private: true }] : []));
    },
});
/** An editing row, run on what you were editing (focusedWc). */
const editRow = (id) => ({ ...commands.menuItem(id), click: () => focusedWc()?.[id]() });
const SEPARATOR = { type: 'separator' };

function spacesSubmenu() {
    let list = [];
    let currentId = null;
    try {
        list = require('./spaces').list() || [];
        currentId = focusedRecord()?.spaceId ?? null;
    }
    catch (e) { log.debug('app-menu', 'profiles', e); }
    const items = list.map(p => ({
        label: String(p.name || ('Space ' + p.id)),
        type: 'radio',
        checked: String(p.id) === String(currentId),
        click: () => { const windowRecord = focusedRecord(); if (windowRecord) { try { windowManager.switchSpace(windowRecord, p.id); } catch (e) { log.debug('app-menu', 'switch', e); } } },
    }));
    items.push({ type: 'separator' });
    items.push({
        label: 'New space',
        click: () => {
            const windowRecord = focusedRecord();
            try { const p = require('./spaces').create(); if (windowRecord && p) windowManager.switchSpace(windowRecord, p.id); refresh(); }
            catch (e) { log.debug('app-menu', 'new space', e); }
        },
    });
    return items;
}

function template({ live = false } = {}) {
    const commandRowFor = (id) => commandRow(id, live);
    const fileMenu = {
        label: 'File',
        submenu: [
            commandRowFor('newTab'), commandRowFor('newWindow'), commandRowFor('newPrivateWindow'),
            SEPARATOR,
            commandRowFor('reopenClosedTab'), commandRowFor('closeTab'),
            SEPARATOR,
            commandRowFor('print'),
            ...(isMac ? [] : [SEPARATOR, { label: 'Exit', click: () => app.quit() }]),
        ],
    };
    // Edit: on macOS the editMenu role gives the clipboard its key-equivalents
    // (needed there). On Windows/Linux Chromium already handles clipboard keys in
    // fields, so these are click-only (display-only accelerators) and act on the
    // focused webContents.
    const editMenu = isMac
        ? { role: 'editMenu' }
        : {
            label: 'Edit',
            submenu: [
                editRow('undo'), editRow('redo'),
                SEPARATOR,
                editRow('cut'), editRow('copy'), editRow('paste'), editRow('selectAll'),
                SEPARATOR,
                commandRowFor('find'),
            ],
        };
    const viewMenu = {
        label: 'View',
        submenu: [
            commandRowFor('reload'),
            SEPARATOR,
            commandRowFor('zoomIn'), commandRowFor('zoomOut'), commandRowFor('zoomReset'),
            SEPARATOR,
            commandRowFor('fullScreen'),
        ],
    };
    const historyMenu = { label: 'History', submenu: [commandRowFor('back'), commandRowFor('forward'), SEPARATOR, commandRowFor('history')] };
    const bookmarksMenu = { label: 'Bookmarks', submenu: [commandRowFor('bookmarksPage'), commandRowFor('toggleBookmarkBar')] };
    const toolsMenu = {
        label: 'Tools',
        submenu: [
            commandRowFor('settings'), commandRowFor('passwords'), commandRowFor('extensions'),
            SEPARATOR,
            commandRowFor('taskManager'), commandRowFor('devTools'),
        ],
    };
    const helpMenu = {
        role: 'help',
        submenu: [
            {
                label: 'About Northstar',
                click: () => {
                    try {
                        const { dialog } = require('electron');
                        dialog.showMessageBox({ type: 'info', title: 'Northstar', message: 'Northstar', detail: 'Version ' + app.getVersion() });
                    }
                    catch (e) { log.debug('app-menu', 'about', e); }
                },
            },
        ],
    };
    const spacesMenu = { label: 'Spaces', submenu: spacesSubmenu() };

    const browser = [fileMenu, editMenu, viewMenu, historyMenu, bookmarksMenu, spacesMenu, toolsMenu, helpMenu];
    if (isMac) {
        // The tab-switching Cmd+1-9 items DO register here — before-input-event
        // does not reliably receive them on macOS (the same reason the old menu
        // existed). Everything else in `browser` is display-only.
        const keyed = (id) => ({ ...commandRowFor(id), registerAccelerator: true });
        const tabsMenu = {
            label: 'Tabs',
            submenu: [
                ...[1, 2, 3, 4, 5, 6, 7, 8].map(n => keyed(`selectTab${n}`)),
                keyed('nextTab'), keyed('previousTab'),
            ],
        };
        return [{ role: 'appMenu' }, ...browser.slice(0, 6), tabsMenu, ...browser.slice(6)];
    }
    return browser;
}

/**
 * The eight menus — File … Help — for the in-chrome Alt menu bar
 * (features/menu-bar.js), used on the frameless Windows window where the OS
 * cannot draw a native bar. Same menus, same click handlers as the native bar;
 * only the presentation differs. Built fresh each call so the Spaces list, the
 * checkmarks and the greyed rows are current. Returns [{ label, submenu }] with every label
 * resolved — the Help menu is a role with no label of its own.
 */
function barMenus() {
    return template({ live: true })
        .map(m => ({
            label: m.label || (m.role === 'help' ? 'Help' : (m.role || '')),
            submenu: Array.isArray(m.submenu) ? m.submenu : (m.submenu && m.submenu.items) || [],
        }))
        .filter(m => m.label && m.submenu.length);
}

/** Build and install the menu. On macOS this is the system menu bar; on Linux
 *  window-manager hides the (framed) bar until Alt (autoHideMenuBar). Windows is
 *  frameless — the OS cannot draw a menu bar there, and a set-but-invisible menu
 *  only lets Alt steal focus to nothing, so no native menu is installed; the Alt
 *  menu is the in-chrome bar (features/menu-bar.js), which reuses barMenus(). */
function install(manager) {
    windowManager = manager || windowManager;
    if (process.platform === 'win32') {
        try { Menu.setApplicationMenu(null); }
        catch (e) { log.debug('app-menu', 'install win', e); }
        return;
    }
    try { Menu.setApplicationMenu(Menu.buildFromTemplate(template())); }
    catch (e) { log.warn('app-menu', 'install', e); }
}

/** Rebuild — the Spaces list and its checkmark are a snapshot at build time,
 *  so call this after spaces change or the focused window switches space. */
function refresh() {
    if (windowManager)
        install(windowManager);
}

module.exports = { install, refresh, build: template, barMenus };
