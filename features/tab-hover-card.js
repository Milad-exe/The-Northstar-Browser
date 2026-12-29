'use strict';
// the card you get when resting on a tab: title, site and status
// it's its own view, the chrome page can't draw over the page
// sized exactly to the card because a see-through margin would swallow clicks
// the page reports its size first and then gets shown, so it doesn't flash at the wrong size
const path = require('path');
const log = require('./log');
const focusReturn = require('./focus-return');
const { createOverlayView } = require('./overlay-view');
const { signalEnter, playOutThenHide } = require('./overlay-anim');

const GAP = 6;   // between tab and card
const EDGE = 8;  // min distance to the window edge
const PREVIEW_W = 600;      // shown at 300 px, so 2x for HiDPI
const PREVIEW_FRESH = 4000; // ms, reuse a capture while you move along the tabs
const RECAPTURE_MS = 10000; // ms, don't capture again if you leave a tab this soon

// screenshots of tabs, taken when you leave one
// kept when the tab sleeps or crashes, a sleeping tab isn't woken up for this
// saved encrypted on quit, so restored tabs have one too. never for private tabs
const THUMB_MAX = 60;       // per window
const SAVED_MAX = 60;       // saved on quit
let saved = null;           // url -> data url, read once
const thumbFile = () => path.join(require('electron').app.getPath('userData'), 'northstar', 'tab-thumbs.enc');
function savedThumbs() {
    if (saved) return saved;
    saved = new Map();
    try {
        const fs = require('fs');
        if (fs.existsSync(thumbFile())) {
            const { decrypt } = require('./encryption');
            for (const [u, d] of JSON.parse(decrypt(fs.readFileSync(thumbFile(), 'utf8'))))
                if (typeof u === 'string' && typeof d === 'string' && d.startsWith('data:image/jpeg;base64,'))
                    saved.set(u, d);
        }
    }
    catch (e) { log.warn('tab-hover-card', 'saved tab previews unreadable, starting without them', e); }
    return saved;
}
const isPrivate = (windowRecord, index) => !!(windowRecord?.tabs?.isPrivateWindow || windowRecord?.tabs?.tab(index)?.private);
function remember(windowRecord, index, url, data) {
    windowRecord.hoverCardThumbs = windowRecord.hoverCardThumbs || new Map();
    windowRecord.hoverCardThumbs.delete(index); // delete it first so it moves to the end, oldest go first
    windowRecord.hoverCardThumbs.set(index, { url, at: Date.now(), data });
    for (const k of [...windowRecord.hoverCardThumbs.keys()]) {
        if (windowRecord.hoverCardThumbs.size <= THUMB_MAX) break;
        if (!windowRecord.tabs?.records.has(k) || windowRecord.hoverCardThumbs.size > THUMB_MAX) windowRecord.hoverCardThumbs.delete(k);
    }
}
async function capture(windowRecord, index) {
    const tab = windowRecord.tabs?.tab(index)?.view;
    const wc = tab?.webContents;
    const url = windowRecord.tabs?.tab(index)?.url || '';
    if (!wc || wc.isDestroyed() || tab.slept || wc.isCrashed() || tab.lazyLoaded === false)
        return null;
    if (!/^https?:/i.test(url) || isPrivate(windowRecord, index))
        return null;
    const img = await wc.capturePage();
    if (!img || img.isEmpty())
        return null;
    const { width } = img.getSize();
    const small = width > PREVIEW_W ? img.resize({ width: PREVIEW_W, quality: 'good' }) : img;
    const data = 'data:image/jpeg;base64,' + small.toJPEG(78).toString('base64');
    remember(windowRecord, index, url, data);
    return data;
}
function captureOnBackground(windowRecord, index) {
    if (!windowRecord || !Number.isInteger(index) || index < 0)
        return;
    // don't capture again when flicking through tabs, each one takes a resize and an encode
    const prev = windowRecord.hoverCardThumbs?.get(index);
    if (prev && prev.url === (windowRecord.tabs?.tab(index)?.url || '') && Date.now() - prev.at < RECAPTURE_MS)
        return;
    capture(windowRecord, index).catch((e) => log.debug('tab-hover-card', 'capture on background', e));
}
// null for the active tab, you're looking at it
// recaptures if it's a few seconds old, a tab that isn't running uses its last one
async function previewFor(windowRecord, index) {
    if (isPrivate(windowRecord, index))
        return null;
    const url = windowRecord.tabs?.tab(index)?.url || '';
    if (!/^https?:/i.test(url))
        return null;
    const hit = windowRecord.hoverCardThumbs?.get(index);
    const last = (hit && hit.url === url) ? hit.data : (savedThumbs().get(url) || null);
    if (hit && hit.url === url && Date.now() - hit.at < PREVIEW_FRESH)
        return hit.data;
    try {
        return (await capture(windowRecord, index)) || last;
    }
    catch (e) {
        log.debug('tab-hover-card', 'preview', e);
        return last;
    }
}
// on quit
function saveThumbs(windowManager) {
    try {
        const out = new Map();
        for (const windowRecord of windowManager.getAllWindows()) {
            if (windowRecord.tabs?.isPrivateWindow) continue;
            for (const [index, t] of [...(windowRecord.hoverCardThumbs || new Map())].reverse()) {
                if (out.size >= SAVED_MAX) break;
                if (!windowRecord.tabs?.records.has(index) || isPrivate(windowRecord, index) || out.has(t.url)) continue;
                out.set(t.url, t.data);
            }
        }
        // tabs that never loaded keep the one they came with
        for (const windowRecord of windowManager.getAllWindows()) {
            if (windowRecord.tabs?.isPrivateWindow) continue;
            for (const [index] of windowRecord.tabs?.records || []) {
                const u = windowRecord.tabs.tab(index)?.url;
                if (out.size >= SAVED_MAX) break;
                if (u && !out.has(u) && !isPrivate(windowRecord, index) && savedThumbs().has(u)) out.set(u, savedThumbs().get(u));
            }
        }
        const fs = require('fs');
        const { encrypt } = require('./encryption');
        fs.writeFileSync(thumbFile(), encrypt(JSON.stringify([...out])));
    }
    catch (e) { log.warn('tab-hover-card', 'could not save tab previews', e); }
}

// the hidden card has to lay out right away, so only unthrottle it while that's going on
function throttle(view, on) {
    try {
        if (view && !view.webContents.isDestroyed())
            view.webContents.setBackgroundThrottling(on);
    }
    catch (e) { log.debug('tab-hover-card', 'throttle', e); }
}

async function ensureView(windowRecord) {
    if (windowRecord.hoverCard) {
        if (windowRecord.hoverCardReady)
            await windowRecord.hoverCardReady;
        return windowRecord.hoverCard;
    }
    const view = createOverlayView(windowRecord.window, {
        preload: 'tab-hover-card-preload.js',
        page: 'renderer/TabHoverCard/index.html',
        hidden: true,
        // don't set backgroundThrottling: false, it keeps the whole window rendering at full
        // rate even when it's minimised
        webPreferences: { sandbox: true },
        logTag: 'tab-hover-card',
    });
    windowRecord.hoverCard = view;
    // its page takes the focus when it loads, even hidden, so give it back
    const keepKeyboard = () => setImmediate(() => focusReturn.handBack(windowRecord, view));
    view.webContents.on('focus', keepKeyboard);
    keepKeyboard(); // it may have it already
    windowRecord.hoverCardReady = new Promise(res => view.webContents.once('did-finish-load', () => res()));
    await windowRecord.hoverCardReady;
    return view;
}

// `rect` is the tab, in chrome coordinates
function place(windowRecord, rect, size, side, label) {
    const area = windowRecord.window.getContentBounds();
    const w = Math.ceil(size.width), h = Math.ceil(size.height);
    let x, y;
    if (side) {
        // sidebar: right of the row
        x = rect.right + GAP;
        y = rect.top;
    }
    else {
        // top tabs: under the tab
        x = label ? (rect.left + rect.right - w) / 2 : rect.left;
        y = rect.bottom + GAP;
    }
    x = Math.max(EDGE, Math.min(x, area.width - w - EDGE));
    y = Math.max(EDGE, Math.min(y, area.height - h - EDGE));
    return { x: Math.round(x), y: Math.round(y), width: w, height: h };
}

async function show(windowRecord, data) {
    if (!windowRecord || !data || !data.rect)
        return;
    // would cover the menu
    if (windowRecord.ctxMenuOpen || windowRecord.menuBarOpen)
        return;
    const seq = (windowRecord.hoverCardSeq || 0) + 1;
    windowRecord.hoverCardSeq = seq;
    let view = null;
    try {
        view = await ensureView(windowRecord);
        throttle(view, false);
        if (windowRecord.hoverCardSeq !== seq)
            return; // another hover took over
        if (!data.active && Number.isInteger(data.index)) {
            data = { ...data, preview: await previewFor(windowRecord, data.index) };
            if (windowRecord.hoverCardSeq !== seq)
                return;
        }
        const size = await new Promise((resolve) => {
            const onSize = (_e, s) => { if (s && s.seq === seq) { view.webContents.ipc.removeListener('hovercard:size', onSize); resolve(s); } };
            view.webContents.ipc.on('hovercard:size', onSize);
            view.webContents.send('hovercard:data', { ...data, seq });
            setTimeout(() => { view.webContents.ipc.removeListener('hovercard:size', onSize); resolve(null); }, 400);
        });
        if (!size) {
            log.warn('tab-hover-card', 'the card did not report its size; not shown');
            return;
        }
        if (windowRecord.hoverCardSeq !== seq)
            return;
        view.setBounds(place(windowRecord, data.rect, size, !!data.side, !!data.label));
        const wasOpen = windowRecord.hoverCardOpen;
        if (windowRecord.hoverCardCancelHide) { windowRecord.hoverCardCancelHide(); windowRecord.hoverCardCancelHide = null; }
        if (!wasOpen) {
            // tab views get added again on every switch, so it can end up behind them
            try {
                windowRecord.window.contentView.removeChildView(view);
                windowRecord.window.contentView.addChildView(view);
            }
            catch (e) { log.debug('tab-hover-card', 'raise', e); }
            view.setVisible(true);
            windowRecord.hoverCardOpen = true;
            signalEnter(view);
        }
    }
    catch (e) { log.warn('tab-hover-card', 'show', e); }
    finally {
        // gave up before showing it, so throttle again
        if (view && !windowRecord.hoverCardOpen && windowRecord.hoverCardSeq === seq)
            throttle(view, true);
    }
}

function hide(windowRecord) {
    if (!windowRecord)
        return;
    windowRecord.hoverCardSeq = (windowRecord.hoverCardSeq || 0) + 1; // cancels one that's still being prepared
    if (!windowRecord.hoverCard || !windowRecord.hoverCardOpen)
        return;
    windowRecord.hoverCardOpen = false;
    const view = windowRecord.hoverCard;
    windowRecord.hoverCardCancelHide = playOutThenHide(view, () => {
        windowRecord.hoverCardCancelHide = null;
        if (!windowRecord.hoverCardOpen)
            throttle(view, true);
    });
}

module.exports = { show, hide, place, captureOnBackground, saveThumbs };
