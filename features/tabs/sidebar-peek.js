'use strict';
// shows the sidebar in compact mode when the mouse touches the left edge
// it really switches to the normal layout for a moment, isCompactLayout() is false meanwhile
// resizing on every frame stutters, so slide the page and resize it once
// the chrome animates its half with the same duration and curve
// polls the cursor because the sidebar is a drag region, it gets no mouse events there
const log = require('../log');

const POLL_MS = 50;      // only runs while it's open
const LEAVE_GRACE = 250; // ms outside before it closes
const FRAME_MS = 8;

// cubic-bezier as a function of t (0 to 1)
function bezier(x1, y1, x2, y2) {
    const a = (p1, p2) => 1 - 3 * p2 + 3 * p1, b = (p1, p2) => 3 * p2 - 6 * p1, c = (p1) => 3 * p1;
    const at = (t, p1, p2) => ((a(p1, p2) * t + b(p1, p2)) * t + c(p1)) * t;
    const slope = (t, p1, p2) => 3 * a(p1, p2) * t * t + 2 * b(p1, p2) * t + c(p1);
    return (x) => {
        if (x <= 0) return 0;
        if (x >= 1) return 1;
        let t = x;
        for (let i = 0; i < 8; i++) {
            const d = slope(t, x1, x2);
            if (Math.abs(d) < 1e-6) break;
            t -= (at(t, x1, x2) - x) / d;
        }
        t = Math.min(1, Math.max(0, t));
        return at(t, y1, y2);
    };
}
// { ms: 190, ease: 'cubic-bezier(...)' } -> { ms, fn }
function motion(m, fallbackMs) {
    const ms = Number.isFinite(m?.ms) ? Math.max(0, Math.min(600, m.ms)) : fallbackMs;
    const nums = String(m?.ease || '').match(/cubic-bezier\(([^)]+)\)/)?.[1]?.split(',').map(Number);
    const fn = nums && nums.length === 4 && nums.every(Number.isFinite) ? bezier(...nums) : (t) => t;
    return { ms, fn };
}

module.exports = {
    isCompactLayout() {
        return !!this.sidebarCompact && !this._peek;
    },

    // `tokens` is { open: { ms, ease }, close: { ms, ease } }
    // false if there's nothing to do
    startSidebarPeek(tokens = {}) {
        if (this._peek || !this.sidebarCompact || this.isHtmlFullScreen || this.pageFullScreen)
            return false;
        if ((this.persistence?.get('tabBarSide') ?? 'side') === 'top')
            return false;
        const p = { poll: null, outsideSince: 0, onBlur: null, close: motion(tokens.close, 0) };
        const from = this.getTabBounds(); // compact
        this._peek = p;
        const to = this.getTabBounds();   // normal
        try { this.mainWindow.webContents.send('sidebar-peek', { on: true }); }
        catch (e) { log.debug('sidebar-peek', 'notify start', e); }
        // slide first, resize once at the end
        this._animatePageX(from, to.x, motion(tokens.open, 0), () => this.resizeAllTabs());
        p.poll = setInterval(() => this._peekPoll(p), POLL_MS);
        // opening an overlay can blur the window for a moment, so check again
        p.onBlur = () => setTimeout(() => {
            try {
                if (this._peek === p && !this.mainWindow.isDestroyed() && !this.mainWindow.isFocused())
                    this.endSidebarPeek('window blur');
            }
            catch (e) { log.debug('sidebar-peek', 'blur check', e); }
        }, 60);
        try { this.mainWindow.on('blur', p.onBlur); }
        catch (e) { log.debug('sidebar-peek', 'blur hook', e); }
        return true;
    },

    // relayout: false if the caller does that itself
    endSidebarPeek(reason = '', { relayout = true } = {}) {
        const p = this._peek;
        if (!p)
            return;
        this._peek = null;
        clearInterval(p.poll);
        if (p.onBlur) {
            try { this.mainWindow.removeListener('blur', p.onBlur); }
            catch (e) { log.debug('sidebar-peek', 'unhook blur', e); }
        }
        if (this.mainWindow.isDestroyed())
            return;
        try { this.mainWindow.webContents.send('sidebar-peek', { on: false, reason }); }
        catch (e) { log.debug('sidebar-peek', 'notify end', e); }
        if (!relayout) {
            this._stopPageAnimation();
            return;
        }
        // resize once, then slide it back to the edge
        const to = this.getTabBounds(); // compact again
        const view = this._peekView();
        let fromX = to.x;
        try { if (view) fromX = view.getBounds().x; }
        catch (e) { log.debug('sidebar-peek', 'current bounds', e); }
        this._animatePageX({ ...to, x: fromX }, to.x, p.close, () => this.resizeAllTabs());
    },

    // null in split view
    _peekView() {
        if (this.splitPair)
            return null;
        const v = this.tab(this.activeTabIndex)?.view;
        try { return v && !v.webContents.isDestroyed() ? v : null; }
        catch { return null; }
    },

    _stopPageAnimation() {
        if (this._peekAnim) {
            clearTimeout(this._peekAnim.timer);
            this._peekAnim = null;
        }
    },

    // keeps the size and only changes x. instant if there's no motion or nothing to move
    _animatePageX(from, targetX, { ms, fn }, done) {
        this._stopPageAnimation();
        const view = this._peekView();
        if (!view || !ms || from.x === targetX) {
            done();
            return;
        }
        const anim = { timer: null };
        this._peekAnim = anim;
        try { view.setBounds(from); }
        catch (e) { log.debug('sidebar-peek', 'anim start', e); }
        const start = Date.now();
        const tick = () => {
            if (this._peekAnim !== anim)
                return; // stopped, or another one started
            const t = Math.min(1, (Date.now() - start) / ms);
            try {
                if (view.webContents.isDestroyed())
                    throw new Error('view gone');
                view.setBounds({ ...from, x: Math.round(from.x + (targetX - from.x) * fn(t)) });
            }
            catch (e) {
                log.debug('sidebar-peek', 'anim frame', e);
                this._peekAnim = null;
                done();
                return;
            }
            if (t < 1) {
                anim.timer = setTimeout(tick, FRAME_MS);
                return;
            }
            this._peekAnim = null;
            done();
        };
        anim.timer = setTimeout(tick, FRAME_MS);
    },

    // or over the strip at the edge that opened it
    _peekPointerInside() {
        const { screen } = require('electron');
        const pt = screen.getCursorScreenPoint();
        const cb = this.mainWindow.getContentBounds();
        const x = pt.x - cb.x, y = pt.y - cb.y;
        const translate = this.constructor;
        if (x < -2 || y < -2 || x > cb.width + 2 || y > cb.height + 2)
            return false; // outside the window
        if (x < (translate.SHELL_PAD || 8))
            return true; // the strip at the edge
        return x <= this.sidebarWidth; // the sidebar
    },

    _peekPoll(p) {
        if (this._peek !== p)
            return;
        let inside = false;
        try { inside = this._peekPointerInside(); }
        catch (e) { log.debug('sidebar-peek', 'cursor check', e); inside = true; } // not sure, so keep it open
        // a menu opened from the sidebar counts as using it
        if (!inside) {
            try { inside = require('../popup-dismiss').isAnyOpen(this.getWindowRecord()); }
            catch (e) { log.debug('sidebar-peek', 'popup check', e); }
        }
        if (inside) {
            p.outsideSince = 0;
            return;
        }
        if (!p.outsideSince) {
            p.outsideSince = Date.now();
            return;
        }
        if (Date.now() - p.outsideSince >= LEAVE_GRACE)
            this.endSidebarPeek('pointer left');
    },
};
