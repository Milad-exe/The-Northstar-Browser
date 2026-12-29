'use strict';
/**
 * The chrome.* APIs this browser adds for extensions: the gap between what
 * electron-chrome-extensions implements and what extensions ask for (see
 * preload/ext-polyfill.js). One file each for the larger ones; those that only
 * pass a call on to features/ are here.
 *
 * These serve TWO kinds of caller and the difference matters:
 *   - extension service workers, whose IPC router is their own (a worker's
 *     messages never reach the global ipcMain), so handlers are attached per
 *     worker as it starts;
 *   - extension PAGES (popups, options, MV2 backgrounds), which are ordinary
 *     renderers on the global ipcMain. A content blocker's popup toggling
 *     per-site rules goes through this path.
 *
 * One set of handlers covers both: each API gets the same small context.
 */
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

// One line per missing API, so the next gap is named in the log rather than
// surfacing as a mystery failure inside the extension. Where a working
// alternative exists, name it — the developer reading this log is the person
// who can act on it.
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

/** Once per extension and event: whose listener failed (preload/ext-polyfill.js). Not the message, which can quote a page. */
const seenErrors = new Set();
function logListenerError(id, { channel, name } = {}) {
    const event = String(channel).replace(/[^\w.:-]/g, '').slice(0, 60);
    if (seenErrors.has(`${id}:${event}`))
        return;
    seenErrors.add(`${id}:${event}`);
    log.warn('extensions', `${id}: its listener for ${event} threw ${String(name).replace(/\W/g, '').slice(0, 40)}`);
}

/** Install every API onto one transport ({ handle, extIdOf, spaceIdOf, sessionOf, windowManager }). */
function install({ handle, extIdOf, spaceIdOf, sessionOf, windowManager }) {
    const requireId = (e) => {
        const id = extIdOf(e);
        if (!id)
            throw new Error('cannot identify the calling extension');
        return id;
    };
    // The calling extension, after checking its manifest declares `perm`.
    // Every API this layer adds is gated here — the library enforces
    // permissions only for the APIs it implements itself.
    const requirePermission = (e, perm) => {
        const id = requireId(e);
        extPerms.requirePermission(id, perm, sessionOf(e));
        return id;
    };
    // For a caller with no window of its own (a service worker).
    const focusedWindow = () => windowManager.getMostRecentlyFocusedWindow?.() || windowManager.getPrimaryWindow?.() || null;
    for (const api of APIS)
        api({ handle, needId: requireId, needPerm: requirePermission, focusedWindow, spaceIdOf, windowManager });

    // ── chrome.contextMenus.update ───────────────────────────────────────────
    handle('ext:contextMenus.update', (_e, { id, changes } = {}) => {
        const library = extLibrary.of(sessionOf(_e));
        library?.updateMenuItem(requirePermission(_e, 'contextMenus'), id, changes);
        return true;
    });

    // ── chrome.declarativeNetRequest ─────────────────────────────────────────
    // The engine exposes DNR inside Electron but never enforces it (see the note
    // in preload/ext-polyfill.js), so the polyfill overrides the native surface
    // and every call lands here instead.
    // getMatchedRules / testMatchOutcome reveal which URLs the user loaded, so
    // they are behind the separate feedback permission.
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

    // ── chrome.identity and chrome.proxy ─────────────────────────────────────
    // Per session, so an extension in one space cannot reroute the others.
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

    // ── chrome.sidePanel ─────────────────────────────────────────────────────
    handle('ext:sidePanel.setOptions', (_e, o = {}) => sidePanel.setOptions(requirePermission(_e, 'sidePanel'), o));
    handle('ext:sidePanel.getOptions', (_e, o = {}) => sidePanel.getOptions(requirePermission(_e, 'sidePanel'), o));
    handle('ext:sidePanel.setPanelBehavior', (_e, o = {}) => sidePanel.setPanelBehavior(requirePermission(_e, 'sidePanel'), o));
    handle('ext:sidePanel.open', (_e, o = {}) => sidePanel.open(requirePermission(_e, 'sidePanel'), o, windowManager));
}

/**
 * Per-service-worker wiring. Called as each extension worker starts, because a
 * worker's IPC router is separate from the global ipcMain.
 */
function attachGapHandlers(sw, windowManager) {
    const router = sw.ipc;
    // A service-worker IPC event carries no .sender, so the calling extension is
    // identified by its scope (chrome-extension://<id>/).
    const extIdOf = () => {
        try { return new URL(sw.scope).hostname; }
        catch { return null; }
    };
    // Which space this worker belongs to — its session is the space's session,
    // and history/bookmarks are per-space stores. Resolved once, up front, so
    // the event fan-out can route by space.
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
    // Establish the bookmark baseline now, so this worker's first real edit
    // does not arrive as a create event for every existing bookmark.
    extEvents.primeBookmarks(cachedSpaceId);
    install({
        handle: (channel, fn) => router.handle(channel, fn),
        extIdOf,
        spaceIdOf,
        sessionOf: () => sw.session,
        windowManager,
    });
    // One line per missing API, so the next gap is named in the log.
    router.on('ext:unsupported', (_e, payload = {}) => logMissingApi(payload));
    router.on('ext:listener-error', (_e, payload = {}) => logListenerError(extIdOf(), payload));
}

/**
 * Global wiring for extension PAGES (popup, options, MV2 background). Registered
 * once; the sending FRAME's origin identifies the extension. Not the
 * webContents' URL: that is the top document, so a web page framed inside an
 * extension page would have spoken with the extension's identity.
 */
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
            // Only extension pages may reach the gap layer.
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
