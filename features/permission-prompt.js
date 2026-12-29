'use strict';
// what happens when a page asks for a permission
// - ALLOWED: harmless, no question
// - camera, mic, location, notifications: ask, "Remember" stores it per site
// - PROMPT_ONCE (screen share, reading the clipboard, MIDI, opening apps): ask every time
// - the rest (USB, serial, Bluetooth etc.): denied
// first match wins: private tab override, stored decision, temporary decision, ask
// temporary ones end when the page navigates or you change the site's permission
// closing the prompt denies it w/o storing anything, so the site can ask again
const log = require('./log');
const { systemPreferences, webContents, desktopCapturer } = require('electron');
const sitePermissions = require('./site-permissions');
const permissionUI = require('./permission-ui');
// macOS has its own camera/mic permission on top of ours, this shows that prompt
// once it's been denied it won't ask again, that needs System Settings
// never blocks the grant, one of the two may still work
async function ensureOsMediaAccess(names) {
    if (process.platform !== 'darwin')
        return;
    for (const n of names) {
        const type = n === 'camera' ? 'camera' : (n === 'microphone' ? 'microphone' : null);
        if (!type)
            continue;
        try {
            if (systemPreferences.getMediaAccessStatus(type) === 'not-determined') {
                await systemPreferences.askForMediaAccess(type);
            }
        }
        catch (e) { log.debug('permission-prompt', 'macOS media access', e); }
    }
}
// harmless things pages need to work normally
const ALLOWED = new Set([
    'fullscreen',
    'pointerLock',
    'keyboardLock',
    'mediaKeySystem', // Widevine, for Netflix, Spotify etc.
    'clipboard-sanitized-write', // writing only, not reading
    'speaker-selection',
]);
// asked every time, never stored
// screen share normally goes through the display-media handler below
const PROMPT_ONCE = {
    'clipboard-read': 'read your clipboard contents',
    'display-capture': 'share your screen',
    'midi': 'use your MIDI devices',
    'midiSysex': 'use your MIDI devices',
};
const LABEL = {
    location: 'see your location',
    camera: 'use your camera',
    microphone: 'use your microphone',
    notifications: 'send you notifications',
};
// these keep running after you revoke them, so the page needs a reload
const LIVE_USE = new Set(['camera', 'microphone', 'location']);
function originOf(url) { try {
    return new URL(url).origin;
}
catch {
    return null;
} }
// null = not one of ours, [] = playback only, so nothing to ask
function managedNames(permission, details) {
    if (permission === 'geolocation')
        return ['location'];
    if (permission === 'notifications')
        return ['notifications'];
    if (permission === 'media') {
        const types = (details && (details.mediaTypes || (details.mediaType ? [details.mediaType] : []))) || [];
        const names = [];
        if (types.includes('video'))
            names.push('camera');
        if (types.includes('audio'))
            names.push('microphone');
        return names;
    }
    return null;
}
function labelFor(names) {
    if (names.includes('camera') && names.includes('microphone'))
        return 'use your camera and microphone';
    return LABEL[names[0]] || 'access this device';
}
function iconForNames(names) {
    if (names.includes('camera'))
        return 'camera';
    if (names.includes('microphone'))
        return 'microphone';
    if (names.includes('location'))
        return 'location';
    if (names.includes('notifications'))
        return 'notifications';
    return 'generic';
}
const ICON_FOR_PERM = {
    'clipboard-read': 'clipboard',
    'display-capture': 'screen',
    'midi': 'midi',
    'midiSysex': 'midi',
    'openExternal': 'external',
};
// a page that keeps calling getUserMedia shares one prompt
const pending = new Map();
function prompt(wc, origin, action, { checkbox = false, iconType = 'generic' } = {}) {
    const key = `${wc && !wc.isDestroyed() ? wc.id : 0}|${origin}|${action}`;
    if (pending.has(key))
        return pending.get(key);
    const p = permissionUI.request(wc, { origin, action, checkbox, iconType });
    p.finally(() => pending.delete(key));
    pending.set(key, p);
    return p;
}
const sessions = new Map();
function recordFor(sess) { return sessions.get(sess) || null; }
// override, then stored, then 'ask'
function stateOf(record, origin, name) {
    const o = record.override.get(`${origin}|${name}`);
    if (o)
        return o;
    return record.persist ? sitePermissions.state(origin, name) : 'ask';
}
function clearTempOrigin(record, origin) {
    for (const k of [...record.temp.keys()])
        if (k.split('|')[1] === origin)
            record.temp.delete(k);
}
// drop temporary grants, they'd win over the new choice
sitePermissions.on('change', (origin) => {
    for (const record of sessions.values())
        if (record.persist)
            clearTempOrigin(record, origin);
});
function setOverride(sess, origin, name, value) {
    const record = recordFor(sess);
    if (!record || !origin)
        return;
    if (value === 'allow' || value === 'block')
        record.override.set(`${origin}|${name}`, value);
    else
        record.override.delete(`${origin}|${name}`);
    clearTempOrigin(record, origin);
}
// what the request handler would see, for the site info panel
function effectiveState(sess, origin, name) {
    const record = recordFor(sess);
    return record ? stateOf(record, origin, name) : sitePermissions.state(origin, name);
}
function listStates(sess, origin) {
    return sitePermissions.MANAGED.map(p => ({ name: p.name, label: p.label, state: effectiveState(sess, origin, p.name) }));
}
// temporary allow or private tab override. the panel uses it to know if a reload is needed
function hasTempAllow(origin, name) {
    for (const record of sessions.values()) {
        for (const [k, allowed] of record.temp) {
            if (!allowed)
                continue;
            const parts = k.split('|');
            if (parts[1] === origin && parts[2].split(',').includes(name))
                return true;
        }
    }
    return false;
}
function usesLiveDevice(name) { return LIVE_USE.has(name); }
// private tab closed
function detach(sess) { sessions.delete(sess); }
// persist: false (private) never reads or writes stored decisions
function attach(sess, { persist = true } = {}) {
    const record = { persist, temp: new Map(), override: new Map() };
    sessions.set(sess, record);
    const temp = record.temp;
    const trackWc = (wc) => {
        if (!wc || wc._permPromptTracked)
            return;
        wc._permPromptTracked = true;
        const clear = () => { for (const k of [...temp.keys()])
            if (k.startsWith(wc.id + '|'))
                temp.delete(k); };
        wc.on('did-navigate', clear);
        wc.once('destroyed', clear);
    };
    sess.setPermissionRequestHandler(async (wc, permission, callback, details) => {
        try {
            const origin = originOf((details && details.requestingUrl) || wc?.getURL?.() || '');
            if (ALLOWED.has(permission))
                return callback(true);
            if (permission === 'openExternal') {
                const target = String((details && details.externalURL) || '').slice(0, 100);
                const { allowed } = await prompt(wc, origin, `open "${target}"`, { iconType: 'external' });
                return callback(allowed);
            }
            const names = managedNames(permission, details);
            if (names && names.length === 0)
                return callback(true); // only playback, or picking a speaker
            if (names && names.length) {
                if (!origin)
                    return callback(false);
                const grant = async (allowed) => {
                    if (allowed) {
                        await ensureOsMediaAccess(names);
                        // there's no event for when capture starts, so use the grant to show the
                        // recording indicator
                        if (names.includes('camera') || names.includes('microphone')) {
                            try {
                                wc?.emit('media-capture-started', names);
                            }
                            catch (e) { log.debug('permission-prompt', 'grant', e); }
                        }
                    }
                    callback(allowed);
                };
                // stored choices beat temporary ones. one blocked part blocks a camera + mic
                // request
                const states = names.map(n => stateOf(record, origin, n));
                if (states.some(s => s === 'block'))
                    return callback(false);
                if (states.every(s => s === 'allow'))
                    return grant(true);
                trackWc(wc);
                const tempKey = `${wc?.id ?? 0}|${origin}|${names.join()}`;
                if (temp.has(tempKey))
                    return grant(temp.get(tempKey));
                const { allowed, remember, dismissed } = await prompt(wc, origin, labelFor(names), { checkbox: persist, iconType: iconForNames(names) });
                if (remember && persist) {
                    for (const n of names)
                        sitePermissions.set(origin, n, allowed ? 'allow' : 'block');
                }
                else if (!dismissed) {
                    // only if they clicked Allow or Block
                    temp.set(tempKey, allowed);
                }
                return grant(allowed);
            }
            if (PROMPT_ONCE[permission]) {
                if (!origin)
                    return callback(false);
                trackWc(wc);
                const tempKey = `${wc?.id ?? 0}|${origin}|${permission}`;
                if (temp.has(tempKey))
                    return callback(temp.get(tempKey));
                const { allowed, dismissed } = await prompt(wc, origin, PROMPT_ONCE[permission], { iconType: ICON_FOR_PERM[permission] || 'generic' });
                if (!dismissed)
                    temp.set(tempKey, allowed);
                return callback(allowed);
            }
            // everything else
            callback(false);
        }
        catch {
            try {
                callback(false);
            }
            catch (e) { log.debug('permission-prompt', 'grant', e); }
        }
    });
    // sites check this before calling getUserMedia and give up if it says denied (Google Meet does)
    // so only say denied if it's blocked, the request handler still asks before anything is used
    sess.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
        if (ALLOWED.has(permission))
            return true;
        const names = managedNames(permission, details);
        if (names && names.length === 0)
            return true;
        if (names && names.length) {
            const origin = originOf(requestingOrigin || '');
            if (!origin)
                return true;
            return !names.some(n => stateOf(record, origin, n) === 'block');
        }
        return false;
    });
    // getDisplayMedia fails with NotSupportedError w/o this handler
    // shares the primary screen on Allow. macOS also needs its Screen Recording permission
    sess.setDisplayMediaRequestHandler(async (req, callback) => {
        const respond = (streams) => { try {
            callback(streams);
        }
        catch (e) { log.debug('permission-prompt', 'respond', e); } };
        try {
            const wc = req.frame ? webContents.fromFrame(req.frame) : null;
            const origin = originOf(req.securityOrigin || (req.frame && req.frame.url) || '');
            const { allowed } = await prompt(wc, origin, 'share your screen', { iconType: 'screen' });
            if (!allowed)
                return respond(null);
            const sources = await desktopCapturer.getSources({ types: ['screen'] });
            if (!sources.length)
                return respond(null);
            respond({ video: sources[0] });
        }
        catch {
            respond(null);
        }
    });
}

module.exports = { attach, detach, setOverride, effectiveState, listStates, hasTempAllow, liveUse: usesLiveDevice };