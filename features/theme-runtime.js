// puts the current theme on all our own pages and overlays
// injected with insertCSS from here because the preloads are sandboxed
// a space can have its own accent and look. websites are never touched
const { app, nativeTheme, webContents } = require('electron');
const halo = require('./theme-derive');
const log = require('./log');
const { isFrameAlive } = require('./wc-ready');

let bound = false;
let windowManager = null;
let spaces = null;

// wc.id -> { key, css }, so we can remove the old rule and skip a repaint that changes nothing
const applied = new Map();
const lastCss = new Map();

const persistence = () => windowManager?.persistence || null;

// null before the migration
function storedAppearance() {
    try { return persistence()?.get('appearance') ?? null; }
    catch (e) { log.warn('theme-runtime', 'reading appearance', e); return null; }
}

const appearance = () => halo.appearanceFromJson(storedAppearance());

// nativeTheme is forced to the focused window's mode, so it can't tell us what the system uses
let systemLightCache = null;
function readSystemLightSync() {
    try {
        if (process.platform === 'win32') {
            const out = require('child_process').execFileSync('reg', [
                'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
                '/v', 'AppsUseLightTheme',
            ], { encoding: 'utf8', windowsHide: true, timeout: 2000 });
            return parseRegLight(out);
        }
        if (process.platform === 'darwin') {
            const { systemPreferences } = require('electron');
            return systemPreferences.getUserDefault('AppleInterfaceStyle', 'string') !== 'Dark';
        }
    }
    catch (e) { log.debug('theme-runtime', 'system mode', e); }
    return false;
}
function parseRegLight(out) {
    const m = /AppsUseLightTheme\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(out || '');
    return !!m && parseInt(m[1], 16) !== 0;
}
function readSystemLight(cb) {
    if (process.platform !== 'win32') {
        cb(readSystemLightSync());
        return;
    }
    require('child_process').execFile('reg', [
        'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Themes\\Personalize',
        '/v', 'AppsUseLightTheme',
    ], { encoding: 'utf8', windowsHide: true, timeout: 2000 }, (err, out) => {
        if (err) {
            log.debug('theme-runtime', 'system mode', err);
            cb(false);
            return;
        }
        cb(parseRegLight(out));
    });
}
function systemLight() {
    if (systemLightCache === null)
        systemLightCache = readSystemLightSync();
    return systemLightCache;
}

// for pages that don't belong to a space
const globalMode = () => modeOf(appearance().mode);
// only reads the OS setting if it's needed
const modeOf = pref => halo.resolveMode(pref, pref === 'system' && systemLight());

function spaceOf(windowRecord) {
    if (!windowRecord || !spaces)
        return null;
    try { return spaces.getSpace(windowRecord.spaceId || '1'); }
    catch (e) { log.debug('theme-runtime', 'getSpace', e); return null; }
}

// the space's own settings on top of the global ones
function appearanceFor(windowRecord) {
    let j = storedAppearance();
    j = (j && typeof j === 'object' && !Array.isArray(j)) ? { ...j } : {};
    const own = spaceOf(windowRecord)?.look;
    if (own && typeof own === 'object')
        Object.assign(j, own);
    return halo.appearanceFromJson(j);
}

function lookOf(mode, accent, a) {
    const g = mode === 'light' ? a.tint.light : a.tint.dark;
    return { id: halo.themeId(mode), css: halo.css(mode, accent, a.glow, a.tint), mode, shell: g.shell, page: g.page };
}

// null = the global one
function lookFor(windowRecord) {
    const a = appearanceFor(windowRecord);
    const mode = modeOf(a.mode);
    const own = spaceOf(windowRecord)?.theme;
    const accent = (own && halo.accentFromStored(own)) || a.accent;
    return lookOf(mode, accent, a);
}

function windowOf(wc) {
    try { return windowManager?.getWindowByWebContents?.(wc) || null; }
    catch (e) { log.debug('theme-runtime', 'window of surface', e); return null; }
}

const lookForWc = (wc) => lookFor(wc ? windowOf(wc) : null);
const themeFor = (wc) => lookForWc(wc).id;

// themes from older versions, global and per space
function migrate() {
    const p = persistence();
    if (!p || p._loadFailed || storedAppearance() !== null)
        return;
    const customs = p.get('customThemes');
    const old = typeof p.get('theme') === 'string' ? p.get('theme') : '';
    const a = halo.defaultAppearance();
    const m = halo.migrate(old, customs);
    if (m) {
        a.mode = m[0] === 'light' ? 'light' : 'dark';
        a.accent = halo.accentFromStored(m[1]) || a.accent;
    }
    p.set('appearance', halo.appearanceToJson(a));
    p.set('theme', halo.themeId(halo.resolveMode(a.mode, false)));
    try {
        for (const sp of (spaces?.list?.() || [])) {
            const t = sp.theme;
            if (!t || halo.accentFromStored(t))
                continue;
            // only if it's different, or the space would stop following the global one
            const mm = halo.migrate(t, customs);
            const accent = mm && mm[1] !== a.accent.id ? mm[1] : null;
            if (!spaces.update(sp.id, { theme: accent }))
                log.warn('theme-runtime', `could not move space ${sp.id}'s theme`);
        }
    }
    catch (e) { log.warn('theme-runtime', 'migrating space themes', e); }
    p.set('customThemes', []);
    log.info('theme-runtime', `theme ${JSON.stringify(old)} is now Halo ${JSON.stringify(halo.appearanceToJson(a))}`);
}

function isAppSurface(wc) {
    try {
        if (wc.isDestroyed())
            return false;
        // only files in the app folder, a html file the user opened isn't ours
        return require('../app-paths').isAppFileUrl(wc.getURL() || '');
    }
    catch {
        return false;
    }
}

// insertCSS is async and repaints come in bursts, so do them one at a time per page
// or old rules pile up
const inflight = new Map();
function applyCssTo(wc, css) {
    if (!wc || wc.isDestroyed())
        return Promise.resolve();
    const key = wc.id;
    const run = (inflight.get(key) || Promise.resolve())
        .then(() => applyCssNow(wc, css))
        .catch((e) => log.debug('theme-runtime', 'applyCssTo', e));
    inflight.set(key, run);
    run.finally(() => { if (inflight.get(key) === run) inflight.delete(key); });
    return run;
}

async function applyCssNow(wc, css) {
    if (!isAppSurface(wc) || !isFrameAlive(wc))
        return;
    if (css && lastCss.get(wc.id) === css)
        return;
    const prev = applied.get(wc.id);
    // add the new one first, so there's no frame w/o a theme
    const next = css ? await wc.insertCSS(css) : null;
    if (prev) {
        // throws if the page navigated, that's fine
        try { await wc.removeInsertedCSS(prev); }
        catch (e) { log.debug('theme-runtime', 'removeInsertedCSS', e); }
    }
    if (next) {
        applied.set(wc.id, next);
        lastCss.set(wc.id, css);
    }
    else {
        applied.delete(wc.id);
        lastCss.delete(wc.id);
    }
}

function paintSurface(wc, look) {
    if (!isFrameAlive(wc) || !isAppSurface(wc))
        return;
    try { wc.send('theme-changed', look.id); }
    catch (e) { log.debug('theme-runtime', 'theme-changed', e); }
    applyCssTo(wc, look.css);
}

function attach(wc) {
    if (!wc || wc.isDestroyed() || wc.__themeAttached)
        return;
    wc.__themeAttached = true;
    const paint = () => {
        if (!isFrameAlive(wc))
            return;
        // insertCSS doesn't survive a navigation
        applied.delete(wc.id);
        lastCss.delete(wc.id);
        paintSurface(wc, lookForWc(wc));
    };
    wc.on('dom-ready', paint);
    wc.once('destroyed', () => { applied.delete(wc.id); lastCss.delete(wc.id); });
    if (!wc.isLoading())
        paint();
}

// it's global but windows can differ, so go by the focused one
function syncNativeTheme(w = windowManager) {
    let mode = null;
    try {
        const focused = w?.getAllWindows?.().find(x => x.window?.isFocused?.());
        mode = lookFor(focused || null).mode;
    }
    catch (e) { log.debug('theme-runtime', 'syncNativeTheme', e); }
    const next = mode === 'light' ? 'light' : 'dark';
    // setting it again makes native controls flicker
    if (nativeTheme.themeSource !== next)
        nativeTheme.themeSource = next;
    refreshSystem();
}

// what you see before the chrome paints and at its edges
// stays transparent on macOS for the blur
function groundOf(windowRecord) {
    try { return lookFor(windowRecord || null).shell; }
    catch (e) { log.debug('theme-runtime', 'ground', e); return null; }
}
// Windows draws the caption buttons itself, that's what gives us Snap Layouts
// their height has to match the bar next to them, + --shell-top
function captionOverlay(windowRecord, side) {
    const Tabs = require('./tabs');
    let look = null;
    try { look = lookFor(windowRecord || null); }
    catch (e) { log.debug('theme-runtime', 'caption look', e); }
    const tabBar = side || persistence()?.get('tabBarSide') || 'side';
    // private is dark in both modes
    const tabs = windowRecord?.tabs;
    const isPrivate = tabs?.isPrivateWindow || tabs?.tab(tabs.activeTabIndex)?.view?.isPrivate;
    return {
        color: '#00000000',
        symbolColor: look?.mode === 'light' && !isPrivate ? '#3c3c43' : '#d4d4da',
        height: Tabs.SHELL_TOP + (tabBar === 'top' ? Tabs.TAB_BAR_H : Tabs.UTILITY_BAR_H),
    };
}
function paintCaption(windowRecord, side) {
    if (process.platform !== 'win32' || !windowRecord?.window || windowRecord.window.isDestroyed())
        return;
    try {
        const next = captionOverlay(windowRecord, side), key = JSON.stringify(next);
        if (windowRecord._captionShown === key)
            return; // this runs on every tab switch
        windowRecord.window.setTitleBarOverlay(next);
        windowRecord._captionShown = key;
    }
    catch (e) { log.debug('theme-runtime', 'caption overlay', e); }
}
function paintWindowGround(windowRecord) {
    if (process.platform === 'darwin' || !windowRecord?.window || windowRecord.window.isDestroyed())
        return;
    paintCaption(windowRecord);
    const shell = groundOf(windowRecord);
    if (!shell)
        return;
    try { windowRecord.window.setBackgroundColor(shell); }
    catch (e) { log.debug('theme-runtime', 'window ground', e); }
}

function repaintAll(w = windowManager) {
    // preloads read this before the first paint
    try {
        const id = halo.themeId(globalMode());
        if (persistence() && persistence().get('theme') !== id)
            persistence().set('theme', id);
    }
    catch (e) { log.warn('theme-runtime', 'storing theme id', e); }
    syncNativeTheme(w);
    for (const wc of webContents.getAllWebContents())
        paintSurface(wc, lookForWc(wc));
    try {
        for (const windowRecord of (w?.getAllWindows?.() || [])) {
            paintWindowGround(windowRecord);
            try { windowRecord.tabs?.repaintTabBackgrounds?.(); }
            catch (e) { log.debug('theme-runtime', 'tab backgrounds', e); }
            try { windowRecord.tabs?.applyColorSchemeAll?.(); }
            catch (e) { log.debug('theme-runtime', 'tab colour scheme', e); }
        }
    }
    catch (e) { log.debug('theme-runtime', 'repaintAll tabs', e); }
}

function followsSystem() {
    if (appearance().mode === 'system')
        return true;
    try { return (spaces?.list?.() || []).some(p => p.look && p.look.mode === 'system'); }
    catch (e) { log.debug('theme-runtime', 'followsSystem', e); return false; }
}

let refreshing = false;
function refreshSystem() {
    if (refreshing || !followsSystem())
        return;
    refreshing = true;
    readSystemLight((now) => {
        refreshing = false;
        if (systemLightCache !== now) {
            systemLightCache = now;
            repaintAll(windowManager);
            broadcast('appearance-changed', options());
        }
    });
}

function broadcast(channel, ...args) {
    for (const wc of webContents.getAllWebContents()) {
        if (!isFrameAlive(wc) || !isAppSurface(wc))
            continue;
        try { wc.send(channel, ...args); }
        catch (e) { log.debug('theme-runtime', `broadcast ${channel}`, e); }
    }
}

// `current` is the global accent
function options() {
    const a = appearance();
    return {
        appearance: halo.appearanceToJson(a),
        current: halo.accentColors(a.accent),
        mode: globalMode(),
        systemLight: systemLight(),
        accents: halo.ACCENTS.map(x => ({ id: x.id, name: x.name, dark: x.dark.accent, light: x.light.accent })),
        tints: halo.TINTS.map(t => ({ id: t.id, name: t.name, dark: t.dark.shell, light: t.light.shell, darkPage: t.dark.page, lightPage: t.light.page })),
    };
}

// what a colour looks like in both modes, null if it isn't valid
function accentTones(v) {
    const c = halo.accentFromStored(typeof v === 'string' ? v : '');
    return c ? halo.accentColors(c) : null;
}

function onAppearanceSet(value) {
    const tidy = halo.appearanceToJson(halo.appearanceFromJson(value));
    if (JSON.stringify(tidy) !== JSON.stringify(value))
        persistence()?.set('appearance', tidy);
    repaintAll(windowManager);
    broadcast('appearance-changed', options());
}

function onSpaceLookChanged() {
    repaintAll(windowManager);
    broadcast('appearance-changed', options());
}

// drops unknown keys and values. undefined = not in the patch, null = follow Settings
function lookPatch(patch) {
    if (!patch || typeof patch !== 'object' || !('look' in patch))
        return undefined;
    const v = patch.look;
    if (!v || typeof v !== 'object' || Array.isArray(v))
        return null;
    const isValidLookValue = (k, x) => (k === 'mode' ? ['dark', 'light', 'system'].includes(x)
        : k === 'glow' ? ['off', 'subtle', 'full'].includes(x)
            : k === 'tint' ? halo.TINTS.some(t => t.id === x) : false);
    const kept = {};
    for (const [k, x] of Object.entries(v)) {
        if (typeof x === 'string' && isValidLookValue(k, x))
            kept[k] = x;
    }
    return Object.keys(kept).length ? kept : null;
}

// paints every surface as soon as it exists, overlays get made later
function bind(deps) {
    windowManager = deps.windowManager;
    spaces = deps.spaces;
    migrate();
    if (!bound) {
        bound = true;
        try { app.on('web-contents-created', (_e, wc) => attach(wc)); }
        catch (e) { log.debug('theme-runtime', 'web-contents-created', e); }
        // also fires for our own changes, refreshSystem only repaints if the mode really flipped
        try { nativeTheme.on('updated', () => refreshSystem()); }
        catch (e) { log.debug('theme-runtime', 'nativeTheme updated', e); }
    }
    try {
        const id = halo.themeId(globalMode());
        if (persistence() && persistence().get('theme') !== id)
            persistence().set('theme', id);
    }
    catch (e) { log.warn('theme-runtime', 'storing theme id', e); }
}

module.exports = {
    bind, attach, repaintAll, syncNativeTheme, themeFor, lookFor, lookForWc,
    globalMode, options, accentTones, onAppearanceSet, onSpaceLookChanged,
    lookPatch, migrate, broadcast, groundOf, paintWindowGround, captionOverlay, paintCaption,
    _parseRegLight: parseRegLight,
};
