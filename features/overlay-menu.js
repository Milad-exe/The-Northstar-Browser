'use strict';
/**
 * Electron Menu templates, drawn as the app's own menu.
 *
 * The browser had TWO context-menu systems that looked nothing like each other.
 * Right-clicking the sidebar, a tab row or a space gave the themed overlay
 * (renderer/CtxMenu) — the UI face, Iconaut icons, the app's radii and colours.
 * Right-clicking a WEB PAGE, a bookmark, the folder dropdown or a glance gave a
 * native OS menu in the system font. Same gesture, two different products.
 *
 * The overlay is driven from the chrome renderer, which owns its own callbacks
 * (handlers cannot cross IPC — the view is sent row LABELS and returns the path
 * of indices that was picked). Main-process code has Electron templates with
 * inline click() functions instead, so this adapts one to the other: flatten a
 * template to labels, show the overlay, walk the returned path back to the item
 * and call its click().
 *
 * Falls back to the native menu if the overlay cannot be shown, so a menu is
 * never simply missing.
 */
const log = require('./log');

let showFn = null;   // injected by ipc/ctxmenu at registration (features/ does
                     // not require ipc/ directly — ipc/ already requires features/)
let hideFn = null;   // ditto, to dismiss the overlay from feature-layer code

function setMenuHandlers(fn, hide) {
    showFn = typeof fn === 'function' ? fn : null;
    if (typeof hide === 'function')
        hideFn = hide;
}

/** Dismiss the overlay context menu if one is up. A no-op otherwise. */
function hide(windowRecord) {
    try { if (hideFn && windowRecord) hideFn(windowRecord); }
    catch (e) { log.debug('overlay-menu', 'hide', e); }
}

/** Electron template -> the overlay's row shape. Keeps separators and submenus. */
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
        // The shortcut hint (U1-1). The overlay formats it per platform with
        // renderer/lib/keys.js formatAccelerator; only a string crosses IPC.
        if (typeof item.accelerator === 'string' && item.accelerator)
            row.accelerator = item.accelerator;
        // A site's favicon for the icon column — data: images only, so a menu
        // can never be made to fetch something.
        if (typeof item.iconUrl === 'string' && /^data:image\//.test(item.iconUrl))
            row.iconUrl = item.iconUrl;
        // A named Iconaut icon (renderer/lib/menu-glyphs.js), for a row whose
        // label is data (a page title) and must not pick one by its wording.
        if (typeof item.glyph === 'string' && /^[a-zA-Z]+$/.test(item.glyph))
            row.glyph = item.glyph;
        const sub = item.submenu && (Array.isArray(item.submenu) ? item.submenu : item.submenu.items);
        if (sub && sub.length)
            row.sub = toRows(sub);
        rows.push(row);
    }
    return rows;
}

/** Walk a picked index path back to the template item it names. */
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

/**
 * Show `template` as the app's menu at (x, y) in `windowRecord`'s window.
 * Returns true if the overlay took it; false means the caller should popup()
 * natively itself.
 *
 * `onClose(picked)` — if given — is called once when the menu session ends,
 * whether an item was picked (picked = true) or it was dismissed (false). The
 * menu bar uses it to clear the pressed top-level item and to hide the bar after
 * an action.
 *
 * `opts.mnemonics` — when true, the overlay underlines an access-key letter on
 * each row and lets a keypress activate it (opening submenus and following the
 * chain). Used by the in-chrome menu bar; right-click menus leave it off.
 */
function popup(windowRecord, template, x, y, onClose, opts) {
    if (!showFn || !windowRecord || !Array.isArray(template) || !template.length)
        return false;
    const rows = toRows(template);
    if (!rows.length)
        return false;
    // (0, 0) means "where the pointer is" — callers that only know a click
    // happened (a bookmark, a folder dropdown row) passed it, and the menu
    // opened in the window's top-left corner.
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
