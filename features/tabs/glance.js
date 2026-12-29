// the preview of a page that floats over the tab
// expanding it reuses the same view, so nothing loads again and Back still works
'use strict';
const log = require('../log');
const path = require('path');
const { WebContentsView } = require('electron');
const { resolveAppFile } = require('../../app-paths');
const UserAgent = require('../user-agent');
const extensions = require('../extensions');
const preloadForPage = require('./preload-for-page');
const { hooksOf } = require('./live-page');

const GLANCE_BAR_H = 34; // title bar above the card
const GLANCE_BAR_GAP = 6;

module.exports = {
    _layoutGlance() {
        if (!this.glanceView)
            return;
        const b = this.getTabBounds();
        try { this.glanceBackdrop?.setBounds(b); }
        catch (e) { log.debug('glance', '_layoutGlance', e); }
        const w = Math.min(Math.floor(b.width * 0.66), 900);
        const total = Math.min(Math.floor(b.height * 0.80), 720);
        const x = b.x + Math.floor((b.width - w) / 2);
        const y = b.y + Math.floor((b.height - total) / 2);
        // room for the bar
        const barH = this.glanceBar ? GLANCE_BAR_H : 0;
        const gap = this.glanceBar ? GLANCE_BAR_GAP : 0;
        try { this.glanceBar?.setBounds({ x, y, width: Math.max(0, w), height: barH }); }
        catch (e) { log.debug('glance', '_layoutGlance', e); }
        try {
            this.glanceView.setBounds({
                x, y: y + barH + gap,
                width: Math.max(0, w),
                height: Math.max(0, total - barH - gap),
            });
        }
        catch (e) { log.debug('glance', '_layoutGlance', e); }
    },
    openGlance(url) {
        if (!/^https?:/i.test(url || ''))
            return;
        this.closeGlance();
        const active = this.tab(this.activeTabIndex)?.view;
        // dims the page. clicking it takes the focus from the glance, which closes it
        try {
            const backdrop = new WebContentsView({ webPreferences: { contextIsolation: true, nodeIntegration: false } });
            try { backdrop.setBorderRadius(this._pageRadius()); } catch (e) { log.debug('glance', 'openGlance', e); }
            backdrop.setBackgroundColor('#00000000');
            this.mainWindow.contentView.addChildView(backdrop);
            backdrop.webContents.loadURL('data:text/html,<body style="margin:0;height:100vh;background:rgba(8,10,20,0.5)"></body>');
            this.glanceBackdrop = backdrop;
        }
        catch (e) { log.debug('glance', 'openGlance', e); }
        // same session as the tab, so it has the same logins
        const sess = active?.webContents?.session;
        const view = new WebContentsView({
            webPreferences: {
                preload: preloadForPage(url),
                contextIsolation: true,
                nodeIntegration: false,
                ...(sess ? { session: sess } : {}),
            },
        });
        try { view.setBorderRadius(14); } catch (e) { log.debug('glance', 'openGlance', e); }
        view.isPrivate = !!active?.isPrivate;
        view.containerId = active?.containerId || null;
        view.setBackgroundColor('#00000000');
        this.mainWindow.contentView.addChildView(view);
        this.glanceView = view;
        this.glanceUrl = url;
        try {
            const bar = new WebContentsView({
                webPreferences: {
                    // not '../preload', that's relative to features/tabs and fails silently
                    preload: resolveAppFile('preload/glance-bar-preload.js'),
                    contextIsolation: true,
                    nodeIntegration: false,
                },
            });
            bar.setBackgroundColor('#00000000');
            this.mainWindow.contentView.addChildView(bar);
            this.glanceBar = bar;
            bar.webContents.loadFile(resolveAppFile('renderer/GlanceBar/index.html'));
        }
        catch (e) { log.debug('glance', 'openGlance', e); }
        this._glanceOpenedAt = Date.now();
        UserAgent.setupTab(view);
        view.webContents.setWindowOpenHandler(({ url: u }) => {
            setImmediate(() => {
                try {
                    const idx = this.createTab(this.activeTabIndex, true, view.isPrivate, view.containerId);
                    this.loadUrl(idx, u);
                }
                catch (e) { log.debug('glance', 'openGlance', e); }
            });
            this.closeGlance();
            return { action: 'deny' };
        });
        this._watchPageMenu(view);
        this._layoutGlance();
        view.webContents.loadURL(url);
        // only while it's a glance, removed when it becomes a tab
        const glance = hooksOf(view);
        glance.on('before-input-event', (e, input) => {
            if (input.type !== 'keyDown')
                return;
            if (input.key === 'Escape') { e.preventDefault(); this.closeGlance(); }
            else if (input.key === 'Enter' && (input.meta || input.control)) { e.preventDefault(); this.promoteGlance(); }
        });
        // wait until it has had the focus, or the click that opened it closes it again
        let armed = false;
        glance.on('focus', () => { armed = true; });
        glance.on('blur', () => {
            if (!armed || Date.now() - (this._glanceOpenedAt || 0) < 350)
                return;
            // clicking the bar takes the focus too, so wait a bit and check if that's what happened
            setTimeout(() => {
                // its own right-click menu has the focus, or it has it back already
                if (this.getWindowRecord()?.ctxMenuOpen
                    || (!view.webContents.isDestroyed() && view.webContents.isFocused()))
                    return;
                try {
                    if (this.glanceBar && !this.glanceBar.webContents.isDestroyed()
                        && this.glanceBar.webContents.isFocused())
                        return;
                }
                catch (e) { log.debug('glance', 'openGlance', e); }
                this.closeGlance();
            }, 130);
        });
        // wait until the click is done
        setTimeout(() => { try { this.glanceView === view && view.webContents.focus(); } catch (e) { log.debug('glance', 'openGlance', e); } }, 60);
    },
    closeGlance() {
        if (this.glanceBar) {
            const bar = this.glanceBar;
            this.glanceBar = null;
            try { this.mainWindow.contentView.removeChildView(bar); } catch (e) { log.debug('glance', 'closeGlance', e); }
            try { bar.webContents.close?.(); } catch (e) { log.debug('glance', 'closeGlance', e); }
        }
        if (this.glanceBackdrop) {
            const bd = this.glanceBackdrop;
            this.glanceBackdrop = null;
            try { this.mainWindow.contentView.removeChildView(bd); } catch (e) { log.debug('glance', 'closeGlance', e); }
            try { bd.webContents.close?.(); } catch (e) { log.debug('glance', 'closeGlance', e); }
        }
        if (!this.glanceView)
            return;
        const v = this.glanceView;
        this.glanceView = null;
        this.glanceUrl = null;
        try { this.mainWindow.contentView.removeChildView(v); } catch (e) { log.debug('glance', 'closeGlance', e); }
        try { v.webContents.close?.(); } catch (e) { log.debug('glance', 'closeGlance', e); }
        try { this.tab(this.activeTabIndex)?.view?.webContents.focus(); } catch (e) { log.debug('glance', 'closeGlance', e); }
    },
    // becomes the tab it was opened from. keeps the view, so it's instant
    promoteGlance() {
        const view = this.glanceView;
        const target = this.activeTabIndex;
        // it may have redirected
        let url = this.glanceUrl;
        try {
            const live = view?.webContents.getURL();
            if (live && /^https?:/i.test(live))
                url = live;
        }
        catch (e) { log.debug('glance', 'promoteGlance', e); }
        if (!url) {
            this.closeGlance();
            return;
        }
        if (view && this.records.has(target)) {
            this.glanceView = null; // so closeGlance leaves the view alone
            this.glanceUrl = null;
            this.closeGlance(); // only the bar and the backdrop are left
            try {
                this._adoptViewAsTab(target, view, url);
                return;
            }
            catch {
                try { this.mainWindow.contentView.removeChildView(view); } catch (e) { log.debug('glance', 'promoteGlance', e); }
                try { view.webContents.close?.(); } catch (e) { log.debug('glance', 'promoteGlance', e); }
            }
        }
        else {
            this.closeGlance();
        }
        if (this.records.has(target))
            this.loadUrl(target, url);
        else {
            const idx = this.createTab(target, true, false);
            this.loadUrl(idx, url);
        }
    },
    _adoptViewAsTab(index, view, url) {
        const old = this.tab(index)?.view;
        // only the ones made for the glance, shortcuts listen here too
        hooksOf(view).release();
        view.isPrivate = old ? old.isPrivate : this.tab(index)?.private;
        view.containerId = old ? old.containerId : (this.tab(index)?.container || null);
        // move it to the new view, or destroying the old one wipes the session
        if (old && old.privateSession) {
            view.privateSession = old.privateSession;
            old.privateSession = null;
        }
        view.lazyLoaded = true;
        view.slept = false;
        try { view.setBorderRadius(this._pageRadius()); } catch (e) { log.debug('glance', '_adoptViewAsTab', e); }
        this._watchPageMenu(view);
        this.updateTab(index, { view, url });
        if (old)
            this.destroyTab(old);
        view._groundReady = true; // it's on screen already
        this._applyTabBackground(view, url);
        if (!view.isPrivate)
            extensions.addTab(view.webContents, this.mainWindow);
        // add to the history, don't reset it, or Back has nowhere to go
        this.navigationHistory.addEntry(index, url);
        this.setupTabListeners(index, view);
        let title = url;
        try { title = view.webContents.getTitle() || url; }
        catch (e) { log.debug('glance', '_adoptViewAsTab', e); }
        this.sendTabUpdate(index, view, url, title);
        this.showTab(index);
        try { view.webContents.focus(); } catch (e) { log.debug('glance', '_adoptViewAsTab', e); }
    },
    isGlancing() { return !!this.glanceView; },
};
