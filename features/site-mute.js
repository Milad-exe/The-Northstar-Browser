'use strict';
/**
 * Per-site mute: "Always mute this site" from a tab's menu. Every tab on that
 * site (now and later) starts muted; leaving the site lifts the mute only if
 * this rule put it there, so a tab you muted by hand stays muted.
 * Stored under `mutedSites` (hosts, without www). Never set from private.
 */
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

/** Bring one tab in line with the rule for the page it shows. */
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
    // Flip the row's speaker icon.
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

/** Turn the rule on/off for a URL's site and apply it to every open tab. */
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
                    // Turning the rule off unmutes what it muted; turning it
                    // on mutes now.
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
