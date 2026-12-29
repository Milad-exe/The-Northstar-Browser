'use strict';
// shows an Electron menu template as our own themed menu
// functions can't cross IPC, so send the labels, get back the path of indices that was picked
// and call that item's click() here. falls back to the native menu if it can't be shown
const log = require('./log');

let showFn = null;   // set by ipc/ctxmenu, features/ can't require ipc/
let hideFn = null;

function setMenuHandlers(fn, hide) {
    showFn = typeof fn === 'function' ? fn : null;
    if (typeof hide === 'function')
        hideFn = hide;
}

function hide(windowRecord) {
    try { if (hideFn && windowRecord) hideFn(windowRecord); }
    catch (e) { log.debug('overlay-menu', 'hide', e); }
}

function toRows(template) {
    const rows = [];
    for (const item of template || []) {
        if (!item || item.visible === false)
            continue;
        if (item.type === 'separator') {
            rows.push({ sep: true });
            continue;
        }
        const row = { label: String(item.label || '') };
        if (item.enabled === false)
            row.disabled = true;
        if (item.type === 'checkbox' || item.type === 'radio')
            row.checked = !!item.checked;
        // keys.js formats it per platform
        if (typeof item.accelerator === 'string' && item.accelerator)
            row.accelerator = item.accelerator;
        // data: only, so a menu can't be made to fetch something
        if (typeof item.iconUrl === 'string' && /^data:image\//.test(item.iconUrl))
            row.iconUrl = item.iconUrl;
        // for rows named after a page, the title shouldn't decide the icon
        if (typeof item.glyph === 'string' && /^[a-zA-Z]+$/.test(item.glyph))
            row.glyph = item.glyph;
        const sub = item.submenu && (Array.isArray(item.submenu) ? item.submenu : item.submenu.items);
        if (sub && sub.length)
            row.sub = toRows(sub);
        rows.push(row);
    }
    return rows;
}

function itemAt(template, path) {
    let list = (template || []).filter(i => i && i.visible !== false);
    let item = null;
    for (const idx of path) {
        item = list[idx];
        if (!item)
            return null;
        const sub = item.submenu && (Array.isArray(item.submenu) ? item.submenu : item.submenu.items);
        list = (sub || []).filter(i => i && i.visible !== false);
    }
    return item;
}

// false = couldn't show it, use the native popup() instead
// onClose(picked) runs once when it closes
// opts.mnemonics underlines an access key per row, only the menu bar uses it
function popup(windowRecord, template, x, y, onClose, opts) {
    if (!showFn || !windowRecord || !Array.isArray(template) || !template.length)
        return false;
    const rows = toRows(template);
    if (!rows.length)
        return false;
    // 0, 0 = at the pointer
    if (!x && !y) {
        try {
            const { screen } = require('electron');
            const p = screen.getCursorScreenPoint(), cb = windowRecord.window.getContentBounds();
            x = p.x - cb.x; y = p.y - cb.y;
        }
        catch (e) { log.debug('overlay-menu', 'cursor point', e); }
    }
    try {
        showFn(windowRecord, { rows, x: Math.round(x || 0), y: Math.round(y || 0), mnemonics: !!(opts && opts.mnemonics) }, (path) => {
            const picked = Array.isArray(path);
            try {
                if (picked) {
                    const item = itemAt(template, path);
                    if (item && typeof item.click === 'function')
                        item.click(item);
                }
            }
            catch (e) { log.warn('overlay-menu', 'menu item threw', e); }
            finally { try { if (typeof onClose === 'function') onClose(picked); } catch (e) { log.debug('overlay-menu', 'onClose', e); } }
        });
        return true;
    }
    catch (e) {
        log.debug('overlay-menu', 'popup', e);
        return false;
    }
}

module.exports = { popup, setMenuHandlers, hide, toRows, itemAt };
