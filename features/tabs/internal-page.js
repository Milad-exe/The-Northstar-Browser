'use strict';
// our own pages: northstar:// url <-> file:// url <-> token stored for the tab
// separate file because tabs.js and listeners.js both need it
const log = require('../log');

// e.g. northstar://settings/appearance
const INTERNAL_PAGES = {
    settings: { file: 'renderer/Settings/index.html', title: 'Settings' },
    history: { file: 'renderer/History/index.html', title: 'History' },
    bookmarks: { file: 'renderer/Bookmarks/index.html', title: 'Bookmarks' },
    // 'home' and not 'newtab', that one means a blank tab
    home: { file: 'renderer/NewTab/index.html', title: 'New tab' },
};
const SETTINGS_SECTIONS = ['general', 'appearance', 'focus', 'privacy', 'profiles', 'passwords', 'extensions', 'shortcuts', 'data', 'import', 'about'];

// { type, section }, only Settings has sections. null if it isn't one of ours
function parseNorthstarUrl(raw) {
    const m = /^northstar:\/\/([a-z]+)(?:\/([a-z]+))?\/?$/i.exec((raw || '').trim());
    if (!m)
        return null;
    const type = m[1].toLowerCase();
    if (!INTERNAL_PAGES[type])
        return null;
    let section = m[2] ? m[2].toLowerCase() : null;
    if (!(type === 'settings' && section && SETTINGS_SECTIONS.includes(section)))
        section = null;
    return { type, section };
}

// same for a stored token, e.g. 'history' or 'settings/appearance'
// a restore returns these, and loading one as a url gives a 404
function parseInternalToken(raw) {
    const m = /^([a-z]+)(?:\/([a-z]+))?$/i.exec((raw || '').trim());
    if (!m)
        return null;
    const type = m[1].toLowerCase();
    if (!INTERNAL_PAGES[type])
        return null;
    let section = m[2] ? m[2].toLowerCase() : null;
    if (!(type === 'settings' && section && SETTINGS_SECTIONS.includes(section)))
        section = null;
    return { type, section };
}

// e.g. 'settings' or 'settings/appearance'
function internalTokenFor(fileUrl) {
    let type = null;
    if (fileUrl.includes('/Settings/index.html'))
        type = 'settings';
    else if (fileUrl.includes('/Bookmarks/index.html'))
        type = 'bookmarks';
    else if (fileUrl.includes('/History/index.html'))
        type = 'history';
    else if (fileUrl.includes('/NewTab/index.html'))
        type = 'home';
    if (!type)
        return null;
    let section = '';
    if (type === 'settings') {
        try {
            section = new URL(fileUrl).hash.replace(/^#/, '').toLowerCase();
        }
        catch (e) { log.debug('tabs', 'settings section', e); }
        // general is the default, so leave it out
        if (!SETTINGS_SECTIONS.includes(section) || section === 'general')
            section = '';
    }
    return section ? `${type}/${section}` : type;
}

// { type, section, file, inPlace }, or null for a normal url
// inPlace = any tab can load it. Settings can't, its preload is set when the tab is made
function internalHistoryEntry(raw) {
    const p = parseNorthstarUrl(raw) || parseInternalToken(raw);
    if (!p)
        return null;
    return { ...p, file: INTERNAL_PAGES[p.type].file, inPlace: p.type !== 'settings' };
}

module.exports = { INTERNAL_PAGES, SETTINGS_SECTIONS, parseNorthstarUrl, parseInternalToken, internalTokenFor, internalHistoryEntry };
