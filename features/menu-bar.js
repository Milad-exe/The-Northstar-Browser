'use strict';
// the Alt menu bar on Windows. the window has no frame there, so the OS can't draw one
// same menus and handlers as app-menu.js, the bar itself is part of the chrome page
// and its dropdowns are our normal menu overlay
const log = require('./log');
const appMenu = require('./app-menu');
const overlayMenu = require('./overlay-menu');

// macOS and Linux have a native one
const ENABLED = process.platform === 'win32';

// does nothing if the window is gone
function toggle(windowRecord) {
    if (!ENABLED || !windowRecord || !windowRecord.window || windowRecord.window.isDestroyed())
        return;
    try { windowRecord.window.webContents.send('menubar-toggle'); }
    catch (e) { log.debug('menu-bar', 'toggle', e); }
}

// the access key is the first letter not taken by an item to the left,
// so History = H and Help = L
// also used to underline the letter
function items() {
    let labels;
    try { labels = appMenu.barMenus().map(m => m.label); }
    catch (e) { log.debug('menu-bar', 'items', e); return []; }
    const used = new Set();
    return labels.map(label => {
        let keyIndex = -1;
        for (let i = 0; i < label.length; i++) {
            const c = label[i].toLowerCase();
            if (/[a-z0-9]/.test(c) && !used.has(c)) { used.add(c); keyIndex = i; break; }
        }
        return { label, keyIndex, key: keyIndex >= 0 ? label[keyIndex].toLowerCase() : null };
    });
}

// -1 if there isn't one
function indexForKey(key) {
    if (!key)
        return -1;
    const k = String(key).toLowerCase();
    return items().findIndex(it => it.key === k);
}

// `anchor` is the label's rect in window coordinates. returns whether it opened
function openDropdown(windowRecord, index, anchor) {
    if (!windowRecord)
        return false;
    let menus;
    try { menus = appMenu.barMenus(); }
    catch (e) { log.debug('menu-bar', 'openDropdown build', e); return false; }
    const menu = menus[index];
    if (!menu || !menu.submenu || !menu.submenu.length)
        return false;
    const x = Math.round((anchor && (anchor.left ?? anchor.x)) || 0);
    const y = Math.round((anchor && anchor.bottom) || 0);
    // so the item isn't drawn pressed anymore, and the bar hides if something was picked
    const onClose = (picked) => {
        try {
            if (windowRecord.window && !windowRecord.window.isDestroyed())
                windowRecord.window.webContents.send('menubar-closed', { index, picked: !!picked });
        }
        catch (e) { log.debug('menu-bar', 'onClose', e); }
    };
    // underlines the access keys and lets the keyboard use the dropdown too
    return overlayMenu.popup(windowRecord, menu.submenu, x, y, onClose, { mnemonics: true });
}

module.exports = { toggle, items, indexForKey, openDropdown, get enabled() { return ENABLED; } };
