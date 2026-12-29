'use strict';
// chrome.* APIs that electron-chrome-extensions doesn't have, see
// preload/ext-polyfill.js for the other half
// service workers have their own IPC router so handlers get attached to each worker as it starts,
// extension pages use the global ipcMain
const log = require('../../features/log');
const dnr = require('../../features/dnr');
const extEvents = require('../../features/ext-events');
const extIdentity = require('../../features/ext-identity');
const extLibrary = require('../../features/ext-library');
const extPerms = require('../../features/ext-permissions');
const extProxy = require('../../features/ext-proxy');
const spaces = require('../../features/spaces');
const sidePanel = require('../../features/side-panel');

const APIS = [require('./windows'), require('./tab-capture'), require('./history'), require('./bookmarks'), require('./devtools')];

// logged when an extension asks for one of these, with an alternative if there is one
const GAP_HINTS = {
    'chrome.identity.getAuthToken': 'use chrome.identity.launchWebAuthFlow, which is implemented',
    'chrome.tabCapture.capture': 'use chrome.tabCapture.getMediaStreamId with getUserMedia',
};
const seenGaps = new Set();
function logMissingApi({ id, api } = {}) {
    const key = `${id}:${api}`;
    if (seenGaps.has(key))
        return;
    seenGaps.add(key);
    const hint = GAP_HINTS[api];
    console.warn(`[extensions] ${id} needs ${api}, which this browser does not implement`
        + (hint ? ` — ${hint}` : ''));
}

// one log line per extension and event, w/o the message since it can quote a page
const seenErrors = new Set();
function logListenerError(id, { channel, name } = {}) {
    const event = String(channel).replace(/[^\w.:-]/g, '').slice(0, 60);
    if (seenErrors.has(`${id}:${event}`))
        return;
    seenErrors.add(`${id}:${event}`);
    log.warn('extensions', `${id}: its listener for ${event} threw ${String(name).replace(/\W/g, '').slice(0, 40)}`);
}

function install({ handle, extIdOf, spaceIdOf, sessionOf, windowManager }) {
    const requireId = (e) => {
        const id = extIdOf(e);
        if (!id)
            throw new Error('cannot identify the calling extension');
        return id;
    };
    // returns the extension id, or throws if the manifest doesn't declare `perm`
    // the library only checks permissions for its own APIs
    const requirePermission = (e, perm) => {
        const id = requireId(e);
        extPerms.requirePermission(id, perm, sessionOf(e));
        return id;
    };
    // service workers don't have a window
    const focusedWindow = () => windowManager.getMostRecentlyFocusedWindow?.() || windowManager.getPrimaryWindow?.() || null;
    for (const api of APIS)
        api({ handle, needId: requireId, needPerm: requirePermission, focusedWindow, spaceIdOf, windowManager });

    handle('ext:contextMenus.update', (_e, { id, changes } = {}) => {
        const library = extLibrary.of(sessionOf(_e));
        library?.updateMenuItem(requirePermission(_e, 'contextMenus'), id, changes);
        return true;
    });

    const DNR = 'declarativeNetRequest';
    const DNR_FEEDBACK = 'declarativeNetRequestFeedback';
    handle('ext:dnr.updateRules', (_e, { kind, removeRuleIds, addRules } = {}) => dnr.updateRules(requirePermission(_e, DNR), { removeRuleIds, addRules }, kind === 'session' ? 'session' : 'dynamic'));
    handle('ext:dnr.getRules', (_e, { kind } = {}) => dnr.getRules(requirePermission(_e, DNR), kind === 'session' ? 'session' : 'dynamic'));
    handle('ext:dnr.updateEnabledRulesets', (_e, o = {}) => dnr.updateEnabledRulesets(requirePermission(_e, DNR), o));
    handle('ext:dnr.getEnabledRulesets', (_e) => dnr.getEnabledRulesets(requirePermission(_e, DNR)));
    handle('ext:dnr.getAvailableStaticRuleCount', (_e) => dnr.getAvailableStaticRuleCount(requirePermission(_e, DNR)));
    handle('ext:dnr.getMatchedRules', (_e, { filter } = {}) => dnr.getMatchedRules(requirePermission(_e, DNR_FEEDBACK), filter));
    handle('ext:dnr.testMatchOutcome', (_e, { request } = {}) => dnr.testMatchOutcome(requirePermission(_e, DNR_FEEDBACK), request || {}));
    handle('ext:dnr.isRegexSupported', (_e, { regex, isCaseSensitive } = {}) => {
        requirePermission(_e, DNR);
        return dnr.isRegexSupported(regex, isCaseSensitive);
    });

    const spaceSession = (e) => {
        try { return spaces.sessionFor(spaceIdOf(e)); }
        catch (err) {
            log.debug('extensions', 'space session', err);
            return null;
        }
    };
    handle('ext:identity.launchWebAuthFlow', (_e, { url, interactive } = {}) => extIdentity
        .launchWebAuthFlow(requirePermission(_e, 'identity'), { url, interactive }, focusedWindow()?.window || null, spaceSession(_e)));
    handle('ext:proxy.set', (_e, { value } = {}) => extProxy.set(requirePermission(_e, 'proxy'), spaceSession(_e), { value }));
    handle('ext:proxy.get', (_e) => extProxy.get(requirePermission(_e, 'proxy'), spaceSession(_e)));
    handle('ext:proxy.clear', (_e) => extProxy.clear(requirePermission(_e, 'proxy'), spaceSession(_e)));

    handle('ext:sidePanel.setOptions', (_e, o = {}) => sidePanel.setOptions(requirePermission(_e, 'sidePanel'), o));
    handle('ext:sidePanel.getOptions', (_e, o = {}) => sidePanel.getOptions(requirePermission(_e, 'sidePanel'), o));
    handle('ext:sidePanel.setPanelBehavior', (_e, o = {}) => sidePanel.setPanelBehavior(requirePermission(_e, 'sidePanel'), o));
    handle('ext:sidePanel.open', (_e, o = {}) => sidePanel.open(requirePermission(_e, 'sidePanel'), o, windowManager));
}

// a worker's messages never reach the global ipcMain
function attachGapHandlers(sw, windowManager) {
    const router = sw.ipc;
    // worker IPC events have no .sender, so take the id from its scope
    const extIdOf = () => {
        try { return new URL(sw.scope).hostname; }
        catch { return null; }
    };
    // looked up once, history and bookmarks are stored per space
    let cachedSpaceId = '1';
    try {
        for (const p of spaces.list() || []) {
            const id = String(p?.id ?? p);
            if (spaces.sessionFor(id) === sw.session) {
                cachedSpaceId = id;
                break;
            }
        }
    }
    catch (e) { log.debug('extensions', 'worker space', e); }
    const spaceIdOf = () => cachedSpaceId;
    extEvents.addWorker(sw, cachedSpaceId);
    // otherwise the first edit sends a create event for every existing bookmark
    extEvents.primeBookmarks(cachedSpaceId);
    install({
        handle: (channel, fn) => router.handle(channel, fn),
        extIdOf,
        spaceIdOf,
        sessionOf: () => sw.session,
        windowManager,
    });
    router.on('ext:unsupported', (_e, payload = {}) => logMissingApi(payload));
    router.on('ext:listener-error', (_e, payload = {}) => logListenerError(extIdOf(), payload));
}

// checks the frame's origin and not the webContents url, otherwise a web page framed in an
// extension page would pass as the extension
function registerFrameGapHandlers(ipcMain, windowManager) {
    const extIdOf = (e) => {
        try {
            const u = new URL(e.senderFrame?.origin || '');
            return u.protocol === 'chrome-extension:' ? u.hostname : null;
        }
        catch { return null; }
    };
    install({
        handle: (channel, fn) => ipcMain.handle(channel, (e, ...args) => {
            if (!extIdOf(e))
                throw new Error('not an extension context');
            return fn(e, ...args);
        }),
        extIdOf,
        spaceIdOf: (e) => windowManager.spaceIdOf(e.sender),
        sessionOf: (e) => e.sender?.session || null,
        windowManager,
    });
    ipcMain.on('ext:unsupported', (_e, payload = {}) => logMissingApi(payload));
}

module.exports = { attachGapHandlers, registerFrameGapHandlers };
