'use strict';
// mini player for media in a tab you're not looking at
// controls the tab with executeJavaScript
// dismissing it lasts until another tab starts playing
const log = require('./log');
const { PANEL_RADIUS } = require('./overlay-bounds');
const { webContents } = require('electron');
const { createOverlayView } = require('./overlay-view');
// margin is --sp-6
const BAR_MAXW = 760, BAR_H = 84, MARGIN = 16;
// executeJavaScript throws while the frame is being swapped, and Electron logs it even if
// you catch it, so check first
function canRunJs(wc) {
    try {
        if (!wc || wc.isDestroyed() || wc.isCrashed())
            return false;
        const f = wc.mainFrame;
        // a disposed frame throws on any access
        return !!f && typeof f.routingId === 'number';
    }
    catch (e) { return false; }
}
// Media Session metadata first, then the title
// window.__nsMedia comes from preload.js and knows the site's next/prev/seek handlers
const READ_STATE_JS = `(() => {
  try {
    if (window.__nsMedia) return window.__nsMedia.state();
    const els = [...document.querySelectorAll('video,audio')].filter(m => (m.duration || 0) > 0 || !m.paused);
    const m = els.find(x => !x.paused) || els[0];
    const md = (navigator.mediaSession && navigator.mediaSession.metadata) || null;
    if (!m && !md) return null;
    return {
      title:  (md && md.title)  || document.title || '',
      artist: (md && md.artist) || '',
      art:    (md && md.artwork && md.artwork.length ? (md.artwork[0].src || null) : null),
      cur:    m ? (m.currentTime || 0) : 0,
      dur:    (m && m.duration && isFinite(m.duration)) ? m.duration : 0,
      vol:    m ? (typeof m.volume === 'number' ? m.volume : 1) : 1,
      paused: m ? m.paused : false,
      canPrev: false,
      canNext: false,
      canSeek: !!(m && m.seekable && m.seekable.length),
    };
  } catch { return null; }
})()`;
// validated numbers, never user strings
const SEEK_JS = (frac) => `(() => {
  try {
    if (window.__nsMedia) return window.__nsMedia.act('seek', ${frac});
    const els = [...document.querySelectorAll('video,audio')].filter(m => (m.duration || 0) > 0 || !m.paused);
    const m = els.find(x => !x.paused) || els[0];
    if (m && m.duration && isFinite(m.duration)) m.currentTime = ${frac} * m.duration;
    return true;
  } catch { return false; }
})()`;
const VOLUME_JS = (vol) => `(() => {
  try {
    if (window.__nsMedia) return window.__nsMedia.act('volume', ${vol});
    [...document.querySelectorAll('video,audio')].forEach(m => { m.volume = ${vol}; });
    return true;
  } catch { return false; }
})()`;
const TOGGLE_JS = `(() => {
  try {
    if (window.__nsMedia) return window.__nsMedia.act('toggle') ? 'ok' : 'none';
    const els = [...document.querySelectorAll('video,audio')].filter(m => (m.duration || 0) > 0 || !m.paused);
    const playing = els.filter(m => !m.paused);
    if (playing.length) { playing.forEach(m => m.pause()); return 'paused'; }
    if (els[0]) { els[0].play().catch(() => {}); return 'playing'; }
    return 'none';
  } catch { return 'err'; }
})()`;
// through the site's own Media Session handlers
const TRACK_JS = (dir) => `(() => {
  try { return !!(window.__nsMedia && window.__nsMedia.act('${dir === 'next' ? 'next' : 'prev'}')); }
  catch { return false; }
})()`;
// centered on the page card, not under the sidebar
function panelBounds(windowRecord) {
    let page = null;
    try { page = windowRecord.tabs?.getTabBounds?.() || null; }
    catch (e) { log.debug('mini-player', 'page bounds', e); }
    if (!page || !(page.width > 0) || !(page.height > 0)) {
        const c = windowRecord.window.getContentBounds();
        page = { x: 0, y: 0, width: c.width, height: c.height };
    }
    const w = Math.max(0, Math.min(BAR_MAXW, page.width - 2 * MARGIN));
    return {
        x: page.x + Math.max(0, Math.round((page.width - w) / 2)),
        y: page.y + Math.max(0, page.height - BAR_H - MARGIN),
        width: w, height: BAR_H,
    };
}
function isEnabled(windowRecord) {
    try {
        return windowRecord.tabs?.persistence?.get('miniPlayerEnabled') !== false;
    }
    catch {
        return true;
    }
}
function liveTab(windowRecord, index) {
    const tab = index == null ? null : windowRecord.tabs?.tab(index)?.view;
    return tab && tab.webContents && !tab.webContents.isDestroyed() ? tab : null;
}
function show(windowRecord, tabIndex) {
    if (!windowRecord || windowRecord.window.isDestroyed() || !isEnabled(windowRecord))
        return;
    if (windowRecord.miniPlayerDismissedFor === tabIndex)
        return;
    if (!liveTab(windowRecord, tabIndex))
        return; // tab is closed or closing
    if (windowRecord.miniPlayer) {
        // don't take over while the bound tab is still playing, or closing that tab
        // wouldn't close the panel
        const cur = liveTab(windowRecord, windowRecord.miniPlayerTab);
        if (cur && cur.hasPlayingMedia && windowRecord.miniPlayerTab !== tabIndex)
            return;
        windowRecord.miniPlayerTab = tabIndex;
        pushState(windowRecord);
        return;
    }
    windowRecord.miniPlayerTab = tabIndex;
    // a new view takes the focus when it loads, and so does clicking its buttons, so give it back
    const before = webContents.getFocusedWebContents();
    const giveBack = (toBefore) => {
        try {
            // first time: whatever had it. after a click: the page you're on now,
            // the other one may be in the background
            const active = windowRecord.tabs?.tab(windowRecord.tabs.activeTabIndex)?.view?.webContents;
            const target = (toBefore && before && !before.isDestroyed() && before !== view.webContents) ? before : active;
            if (target && !target.isDestroyed() && view.webContents.isFocused())
                target.focus();
        }
        catch (e) { log.debug('mini-player', 'give focus back', e); }
    };
    const view = createOverlayView(windowRecord.window, {
        preload: 'miniplayer-preload.js',
        page: 'renderer/MiniPlayer/index.html',
        radius: PANEL_RADIUS,
        logTag: 'mini-player',
    });
    view.setBounds(panelBounds(windowRecord));
    windowRecord.miniPlayer = view;
    windowRecord.miniPlayerSent = null;
    const onResize = () => { try {
        view.setBounds(panelBounds(windowRecord));
    }
    catch (e) { log.debug('mini-player', 'onResize', e); } };
    windowRecord.window.on('resize', onResize);
    // only reads the playback state, the progress bar needs it every second
    const poll = setInterval(() => pushState(windowRecord), 1000);
    windowRecord.miniPlayerCleanup = () => {
        try {
            windowRecord.window.removeListener('resize', onResize);
        }
        catch (e) { log.debug('mini-player', 'onResize', e); }
        clearInterval(poll);
    };
    view.webContents.once('did-finish-load', () => {
        windowRecord.miniPlayerSent = null; // anything sent before the page was listening is lost
        pushState(windowRecord);
        giveBack(true);
    });
    view.webContents.on('focus', () => setImmediate(() => giveBack(false)));
}
function hide(windowRecord) {
    if (!windowRecord || !windowRecord.miniPlayer)
        return;
    try {
        windowRecord.miniPlayerCleanup?.();
    }
    catch (e) { log.debug('mini-player', 'hide', e); }
    windowRecord.miniPlayerCleanup = null;
    try {
        windowRecord.window.contentView.removeChildView(windowRecord.miniPlayer);
    }
    catch (e) { log.debug('mini-player', 'hide', e); }
    try {
        windowRecord.miniPlayer.webContents.close?.();
    }
    catch (e) { log.debug('mini-player', 'hide', e); }
    windowRecord.miniPlayer = null;
    windowRecord.miniPlayerTab = null;
    windowRecord.miniPlayerSent = null;
}
// call when the page moves, window resizes have their own listener
function relayout(windowRecord) {
    const view = windowRecord?.miniPlayer;
    if (!view)
        return;
    try {
        const want = panelBounds(windowRecord), now = view.getBounds();
        if (want.x !== now.x || want.y !== now.y || want.width !== now.width)
            view.setBounds(want);
    }
    catch (e) { log.debug('mini-player', 'follow page card', e); }
}
// muted autoplay (ads, previews) fires media-started-playing too, so check if it's audible
// that takes a moment, hence the delay
function showIfAudible(windowRecord, index) {
    setTimeout(() => {
        try {
            const tab = liveTab(windowRecord, index);
            if (!tab || !tab.hasPlayingMedia)
                return;
            if (!windowRecord.tabs || index === windowRecord.tabs.activeTabIndex)
                return;
            if (!tab.webContents.isCurrentlyAudible() && !tab.webContents.audioMuted)
                return;
            show(windowRecord, index);
        }
        catch (e) { log.debug('mini-player', 'showIfAudible', e); }
    }, 300);
}
async function pushState(windowRecord) {
    if (!windowRecord || !windowRecord.miniPlayer || windowRecord.miniPlayerTab == null)
        return;
    const tab = windowRecord.tabs?.tab(windowRecord.miniPlayerTab)?.view;
    if (!tab || !tab.webContents || tab.webContents.isDestroyed()) {
        hide(windowRecord);
        return;
    }
    let s = null;
    if (canRunJs(tab.webContents)) {
        try {
            s = await tab.webContents.executeJavaScript(READ_STATE_JS, true);
        }
        catch (e) { log.debug('mini-player', 'pushState', e); }
    }
    if (!s) {
        // nothing left to control, so close it. it comes back if audio starts again
        let audible = false;
        try { audible = tab.webContents.isCurrentlyAudible(); } catch (e) { log.debug('mini-player', 'is it audible', e); }
        if (!tab.hasPlayingMedia && !audible) {
            hide(windowRecord);
            return;
        }
        let title = '';
        try {
            title = tab.webContents.getTitle() || '';
        }
        catch (e) { log.debug('mini-player', 'title', e); }
        s = { title, artist: '', cur: 0, dur: 0, paused: !tab.hasPlayingMedia };
    }
    s.muted = !!tab.webContents.audioMuted;
    // it got hidden or rebuilt while the script ran
    if (!windowRecord.miniPlayer)
        return;
    // only send changes
    const key = JSON.stringify(s);
    if (key === windowRecord.miniPlayerSent)
        return;
    try {
        windowRecord.miniPlayer.webContents.send('mp-state', s);
        windowRecord.miniPlayerSent = key;
    }
    catch (e) { log.debug('mini-player', 'send state', e); }
}
function onMediaState(windowRecord, index, playing) {
    if (!windowRecord || !windowRecord.tabs)
        return;
    if (playing && index !== windowRecord.tabs.activeTabIndex) {
        // another tab started playing, so forget that it was dismissed
        if (windowRecord.miniPlayerDismissedFor !== undefined && windowRecord.miniPlayerDismissedFor !== index) {
            windowRecord.miniPlayerDismissedFor = undefined;
        }
        showIfAudible(windowRecord, index);
    }
    else if (!playing && windowRecord.miniPlayer && windowRecord.miniPlayerTab === index) {
        pushState(windowRecord); // keep it open, just show it as paused
    }
}
function onTabSwitch(windowRecord, prevIndex, newIndex) {
    if (!windowRecord)
        return;
    if (windowRecord.miniPlayer && windowRecord.miniPlayerTab === newIndex)
        hide(windowRecord);
    const prev = liveTab(windowRecord, prevIndex);
    if (prev && prev.hasPlayingMedia && prevIndex !== newIndex && windowRecord.miniPlayerDismissedFor !== prevIndex) {
        showIfAudible(windowRecord, prevIndex);
    }
}
function onTabClosed(windowRecord, index) {
    if (!windowRecord)
        return;
    if (windowRecord.miniPlayer && windowRecord.miniPlayerTab === index)
        hide(windowRecord);
    if (windowRecord.miniPlayerDismissedFor === index)
        windowRecord.miniPlayerDismissedFor = undefined;
}
async function action(windowRecord, act, value) {
    if (!windowRecord || windowRecord.miniPlayerTab == null)
        return;
    const tab = windowRecord.tabs?.tab(windowRecord.miniPlayerTab)?.view;
    if (!tab)
        return;
    if (act === 'toggle') {
        if (canRunJs(tab.webContents)) {
            try {
                await tab.webContents.executeJavaScript(TOGGLE_JS, true);
            }
            catch (e) { log.debug('mini-player', 'toggle', e); }
        }
        pushState(windowRecord);
    }
    else if (act === 'next' || act === 'prev') {
        if (canRunJs(tab.webContents)) {
            try {
                await tab.webContents.executeJavaScript(TRACK_JS(act), true);
            }
            catch (e) { log.debug('mini-player', act, e); }
        }
        pushState(windowRecord);
    }
    else if (act === 'mute') {
        try {
            tab.webContents.audioMuted = !tab.webContents.audioMuted;
        }
        catch (e) { log.debug('mini-player', 'mute', e); }
        pushState(windowRecord);
    }
    else if (act === 'seek') {
        const frac = Math.max(0, Math.min(1, Number(value) || 0));
        if (canRunJs(tab.webContents)) {
            try {
                await tab.webContents.executeJavaScript(SEEK_JS(frac), true);
            }
            catch (e) { log.debug('mini-player', 'seek', e); }
        }
        pushState(windowRecord);
    }
    else if (act === 'volume') {
        const vol = Math.max(0, Math.min(1, Number(value) || 0));
        if (canRunJs(tab.webContents)) {
            try {
                await tab.webContents.executeJavaScript(VOLUME_JS(vol), true);
            }
            catch (e) { log.debug('mini-player', 'volume', e); }
        }
        pushState(windowRecord);
    }
    else if (act === 'goto') {
        const t = windowRecord.miniPlayerTab;
        hide(windowRecord);
        try {
            windowRecord.tabs.showTab(t);
        }
        catch (e) { log.debug('mini-player', 'go to the tab', e); }
    }
    else if (act === 'close') {
        windowRecord.miniPlayerDismissedFor = windowRecord.miniPlayerTab;
        hide(windowRecord);
    }
}

module.exports = { onMediaState, onTabSwitch, onTabClosed, action, hide, pushState, relayout };