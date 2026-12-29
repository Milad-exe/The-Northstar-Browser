'use strict';
// the classic menu bar, hidden until Alt on Windows/Linux
// accelerators are display only (registerAccelerator: false), shortcuts.js handles the keys
// on before-input-event. binding them here too would fire everything twice
// macOS sends clipboard keys and Cmd+1-9 through the menu, so those do register
// rows come from commands.js and run on the last focused window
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
// clicking the in-page menu bar gives the menu itself focus, so Copy copied nothing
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

// `live` = built as the menu opens, so rows can be greyed out
// the native bar is built once and can't know
const commandRow = (id, live) => ({
    ...commands.menuItem(id, { tabs: live ? focusedRecord()?.tabs : null }),
    glyph: undefined,
    click: () => {
        const windowRecord = focusedRecord();
        if (windowRecord)
            commands.run(id, { tabs: windowRecord.tabs });
        else if (id === 'newWindow' || id === 'newPrivateWindow') // macOS with every window closed
            windowManager?.createWindow(...(id === 'newPrivateWindow' ? [800, 600, { private: true }] : []));
    },
});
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
    // macOS needs the role for clipboard keys, elsewhere fields handle them already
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
        // before-input-event doesn't reliably get Cmd+1-9 on macOS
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

// the same menus for the in-page Alt bar (menu-bar.js), since a frameless window has no native one
// built on every call so checkmarks and greyed rows are current
function barMenus() {
    return template({ live: true })
        .map(m => ({
            label: m.label || (m.role === 'help' ? 'Help' : (m.role || '')),
            submenu: Array.isArray(m.submenu) ? m.submenu : (m.submenu && m.submenu.items) || [],
        }))
        .filter(m => m.label && m.submenu.length);
}

// no native menu on Windows: the window is frameless so it can't be drawn,
// and an invisible one still lets Alt steal focus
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

// the Spaces list is a snapshot, call this when spaces or the focused window change
function refresh() {
    if (windowManager)
        install(windowManager);
}

module.exports = { install, refresh, build: template, barMenus };
