/**
 * Making the look appear, everywhere, at once — and the look's channels.
 *
 * There is one look, Halo (features/theme-derive.js). Its tokens are in the
 * stylesheets under html[data-theme="halo"|"halo-light"]; what a person tuned
 * (mode, accent, glow, base tint: the `appearance` setting, plus a space's own
 * accent — its `theme` — and its own mode/glow/tint — its `look`) is one
 * injected rule, the same string the Rust build injects.
 *
 * The app has ~12 surfaces — the chrome, the internal pages, every overlay —
 * each its own WebContentsView with a SANDBOXED preload (CLAUDE.md invariant
 * 13), so the rule is injected from the main process with insertCSS, which
 * reaches every surface the same way. The preloads keep `data-theme` in step
 * from the `theme-changed` message.
 *
 * Only the app's own surfaces are touched: a tab showing a website is never
 * restyled.
 *
 * Mirrors the Rust build's features/looks/{theme,editor}.rs.
 */
const { app, nativeTheme, webContents } = require('electron');
const halo = require('./theme-derive');
const log = require('./log');
const { isFrameAlive } = require('./wc-ready');

let bound = false;
let windowManager = null;
let spaces = null;

/* wc.id → the insertCSS key currently applied, so a change removes the old
   rule instead of stacking a new one on top of it; and the CSS text, so an
   identical repaint is skipped. */
const applied = new Map();
const lastCss = new Map();

// ── Resolution ──────────────────────────────────────────────────────────────

const persistence = () => windowManager?.persistence || null;

/** The stored `appearance` JSON (null before migration). */
function storedAppearance() {
    try { return persistence()?.get('appearance') ?? null; }
    catch (e) { log.warn('theme-runtime', 'reading appearance', e); return null; }
}

/** The stored `appearance`, defaults for anything missing or unknown. */
const appearance = () => halo.appearanceFromJson(storedAppearance());

/* Whether the system is in light mode. Read once, then again when the OS
   might have changed it (nativeTheme 'updated', a window focus) while
   anything follows the system. nativeTheme itself is forced to the focused
   window's mode, so it cannot be asked. */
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

/** The mode app pages show outside any one space. */
const globalMode = () => modeOf(appearance().mode);
/** The mode a preference shows (the OS is read only when it follows it). */
const modeOf = pref => halo.resolveMode(pref, pref === 'system' && systemLight());

/** The space a window belongs to (its profile meta), or null. */
function spaceOf(windowRecord) {
    if (!windowRecord || !spaces)
        return null;
    try { return spaces.getSpace(windowRecord.spaceId || '1'); }
    catch (e) { log.debug('theme-runtime', 'getSpace', e); return null; }
}

/** Settings' `appearance` with what the window's space sets for itself
    (its `look`: mode, glow, tint) laid over it. */
function appearanceFor(windowRecord) {
    let j = storedAppearance();
    j = (j && typeof j === 'object' && !Array.isArray(j)) ? { ...j } : {};
    const own = spaceOf(windowRecord)?.look;
    if (own && typeof own === 'object')
        Object.assign(j, own);
    return halo.appearanceFromJson(j);
}

/** Everything a resolved look needs for painting. */
function lookOf(mode, accent, a) {
    const g = mode === 'light' ? a.tint.light : a.tint.dark;
    return { id: halo.themeId(mode), css: halo.css(mode, accent, a.glow, a.tint), mode, shell: g.shell, page: g.page };
}

/** What a window's surfaces wear (null: the global look). */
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

/** The look a given surface should wear: its window's space's, else global. */
const lookForWc = (wc) => lookFor(wc ? windowOf(wc) : null);
/** The `data-theme` id a surface wears. */
const themeFor = (wc) => lookForWc(wc).id;

// ── Migration ───────────────────────────────────────────────────────────────

/**
 * First launch with Halo: an older theme choice (a built-in, or one made on
 * the colour wheel) becomes the nearest Halo look, globally and for every
 * space that had its own.
 */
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
            // A space keeps an accent only where it differs from the global
            // one: the same colour stored twice would pin the space to it.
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

// ── Painting ────────────────────────────────────────────────────────────────

/** Is this one of ours, or a web page? */
function isAppSurface(wc) {
    try {
        if (wc.isDestroyed())
            return false;
        // Every surface of ours is a file:// page under the app directory —
        // and only those: a file the user opened is their page, not ours.
        return require('../app-paths').isAppFileUrl(wc.getURL() || '');
    }
    catch {
        return false;
    }
}

/* insertCSS is async and repaints come in concurrent bursts (startup racing
   each surface's dom-ready, a setting racing a focus repaint). Serialise per
   surface so each apply sees the one before it — otherwise none removes the
   others' sheets and a surface accretes one per repaint. */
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
    // Insert first, then remove the old sheet: no frame wears neither.
    const next = css ? await wc.insertCSS(css) : null;
    if (prev) {
        // A stale key (the document navigated) throws; it must not stop the
        // new sheet being recorded below.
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

/** Give a surface the current look as soon as it has a document. */
function attach(wc) {
    if (!wc || wc.isDestroyed() || wc.__themeAttached)
        return;
    wc.__themeAttached = true;
    const paint = () => {
        if (!isFrameAlive(wc))
            return;
        // A fresh document: insertCSS did not survive the navigation.
        applied.delete(wc.id);
        lastCss.delete(wc.id);
        paintSurface(wc, lookForWc(wc));
    };
    wc.on('dom-ready', paint);
    wc.once('destroyed', () => { applied.delete(wc.id); lastCss.delete(wc.id); });
    if (!wc.isLoading())
        paint();
}

/* nativeTheme is one global switch and windows can disagree, so it follows
   the FOCUSED window (scrollbars, pickers, form controls). Re-run on focus
   and after a window resolves its space. */
function syncNativeTheme(w = windowManager) {
    let mode = null;
    try {
        const focused = w?.getAllWindows?.().find(x => x.window?.isFocused?.());
        mode = lookFor(focused || null).mode;
    }
    catch (e) { log.debug('theme-runtime', 'syncNativeTheme', e); }
    const next = mode === 'light' ? 'light' : 'dark';
    // Only on a real change: re-setting churns native widgets.
    if (nativeTheme.themeSource !== next)
        nativeTheme.themeSource = next;
    refreshSystem();
}

/* The window's own ground — what shows before the chrome paints, and at any
   edge the chrome does not cover — is the look's shell colour, as the native
   build paints its chrome view (looks/theme.rs paint_with). macOS keeps its
   transparent ground for the vibrancy material. */
function groundOf(windowRecord) {
    try { return lookFor(windowRecord || null).shell; }
    catch (e) { log.debug('theme-runtime', 'ground', e); return null; }
}
/**
 * Windows draws the caption buttons itself (titleBarOverlay), which is what
 * gives Snap Layouts on the maximize button. They rest on the window's frame in
 * both layouts (Browser/styles.css ends the toolbar before them), so no page's
 * colour reaches them. They are as tall as the bar beside them: the utility bar
 * (side tabs) or the tab strip (top tabs), each plus the --shell-top air above it.
 */
function captionOverlay(windowRecord, side) {
    const Tabs = require('./tabs');
    let look = null;
    try { look = lookFor(windowRecord || null); }
    catch (e) { log.debug('theme-runtime', 'caption look', e); }
    const tabBar = side || persistence()?.get('tabBarSide') || 'side';
    // A private window or tab brings its own dark ground in either mode (ui.css).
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
            return; // runs on every tab switch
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

/** Re-resolve every surface of every window. */
function repaintAll(w = windowManager) {
    // Preloads read `theme` before first paint: keep it the mode shown.
    try {
        const id = halo.themeId(globalMode());
        if (persistence() && persistence().get('theme') !== id)
            persistence().set('theme', id);
    }
    catch (e) { log.warn('theme-runtime', 'storing theme id', e); }
    syncNativeTheme(w);
    for (const wc of webContents.getAllWebContents())
        paintSurface(wc, lookForWc(wc));
    // Page views paint their own background and colour scheme.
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

/** Does anything on screen follow the system's mode? */
function followsSystem() {
    if (appearance().mode === 'system')
        return true;
    try { return (spaces?.list?.() || []).some(p => p.look && p.look.mode === 'system'); }
    catch (e) { log.debug('theme-runtime', 'followsSystem', e); return false; }
}

/* The system's mode may have flipped: re-read it (off the UI thread on
   Windows) and repaint when it did. */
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

/** Send `channel` to every app surface. */
function broadcast(channel, ...args) {
    for (const wc of webContents.getAllWebContents()) {
        if (!isFrameAlive(wc) || !isAppSurface(wc))
            continue;
        try { wc.send(channel, ...args); }
        catch (e) { log.debug('theme-runtime', `broadcast ${channel}`, e); }
    }
}

// ── The look's channels (editor.rs) ─────────────────────────────────────────

/** What the pickers offer, what is chosen (`current`: the global accent's
    colours), the mode now shown, and whether the system is light. */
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

/** A wheel colour (or curated id) as the two modes would wear it, or null. */
function accentTones(v) {
    const c = halo.accentFromStored(typeof v === 'string' ? v : '');
    return c ? halo.accentColors(c) : null;
}

/** Settings → `appearance` changed: store its normal form, repaint, tell the
    pickers. */
function onAppearanceSet(value) {
    const tidy = halo.appearanceToJson(halo.appearanceFromJson(value));
    if (JSON.stringify(tidy) !== JSON.stringify(value))
        persistence()?.set('appearance', tidy);
    repaintAll(windowManager);
    broadcast('appearance-changed', options());
}

/** A space's `theme` or `look` changed. */
function onSpaceLookChanged() {
    repaintAll(windowManager);
    broadcast('appearance-changed', options());
}

/**
 * A space's own look from a `{ look }` patch: only known keys with known
 * values are kept. undefined = not in the patch; null = follow Settings.
 */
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

// ── Wiring ──────────────────────────────────────────────────────────────────

/**
 * Point the runtime at the window manager and the spaces, migrate an old
 * theme, and paint every surface the moment it exists (overlays are created
 * lazily, so painting only on a change would leave them on the stock look).
 */
function bind(deps) {
    windowManager = deps.windowManager;
    spaces = deps.spaces;
    migrate();
    if (!bound) {
        bound = true;
        try { app.on('web-contents-created', (_e, wc) => attach(wc)); }
        catch (e) { log.debug('theme-runtime', 'web-contents-created', e); }
        // The OS mode may have changed (fires on our own themeSource writes
        // too; refreshSystem only repaints on a real flip).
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
