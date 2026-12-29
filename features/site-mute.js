'use strict';
// "Always mute this site"
// leaving the site only unmutes if we muted it, not if you did
const log = require('./log');

let persistence = null;
let windowManager = null;

function hostKey(url) {
    try {
        const u = new URL(String(url || ''));
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return '';
        return u.hostname.toLowerCase().replace(/^www\./, '');
    }
    catch { return ''; }
}
const list = () => {
    const v = persistence?.get('mutedSites');
    return Array.isArray(v) ? v.filter((h) => typeof h === 'string') : [];
};
const isMutedSite = (url) => {
    const h = hostKey(url);
    return !!h && list().includes(h);
};

function apply(tabs, wc, url) {
    if (!wc || wc.isDestroyed?.())
        return;
    const want = isMutedSite(url ?? wc.getURL());
    if (want && !wc.isAudioMuted()) {
        wc.setAudioMuted(true);
        wc.__nsSiteMuted = true;
    }
    else if (!want && wc.__nsSiteMuted) {
        wc.setAudioMuted(false);
        wc.__nsSiteMuted = false;
    }
    else
        return;
    // updates the speaker icon
    try {
        for (const [i, { view: tab }] of tabs.records) {
            if (tab.webContents === wc) {
                tabs.sendMediaIndicators(i, tab);
                break;
            }
        }
    }
    catch (e) { log.debug('site-mute', 'indicator', e); }
}

// also applies to tabs that are already open
function set(url, on) {
    const h = hostKey(url);
    if (!h || !persistence)
        return false;
    const rest = list().filter((x) => x !== h);
    persistence.set('mutedSites', on ? [...rest, h].slice(-500) : rest);
    for (const windowRecord of windowManager?.getAllWindows?.() || []) {
        if (!windowRecord.tabs)
            continue;
        for (const { view: tab } of windowRecord.tabs.records.values()) {
            try {
                const wc = tab.webContents;
                if (wc && !wc.isDestroyed() && hostKey(wc.getURL()) === h) {
                    // turning it off unmutes what it muted
                    if (!on && wc.isAudioMuted() && !wc.__nsSiteMuted)
                        wc.__nsSiteMuted = true;
                    apply(windowRecord.tabs, wc);
                }
            }
            catch (e) { log.debug('site-mute', 'apply open tab', e); }
        }
    }
    return true;
}

function bind(manager) {
    windowManager = manager;
    persistence = manager?.persistence || null;
}
function _reset(p) { persistence = p || null; windowManager = null; }

module.exports = { hostKey, isMutedSite, apply, set, bind, list, _reset };
