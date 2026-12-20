'use strict';
/**
 * Compact mode's sidebar peek: push the pointer to the window's left edge and
 * the window goes back to the normal sidebar layout for as long as you use it;
 * move away and compact mode returns.
 *
 * It is a TEMPORARY un-compact, not an overlay. An overlay had to stand a
 * snapshot in for the page (the page is a native view above the chrome) and
 * then covered the toolbar row and cropped the page; here the page really
 * resizes and every bar lays out exactly as it does with compact off, so
 * nothing is covered and every row is where it always is. `sidebarCompact`
 * itself is never touched — getTabBounds() reads isCompactLayout(), which is
 * false while a peek is open — so the setting cannot be lost to a peek.
 *
 * It animates without making the page relayout on every frame (a resize
 * relayouts synchronously, which stutters on a heavy page — see applyWidthBlank
 * in ipc/tabs-sidebar.js): opening slides the page view right at its compact width
 * (moving a view is cheap) and sets the docked width once at the end; closing
 * sets the compact width once and then slides it back. The chrome runs its own
 * half of the motion (renderer.js initSidebarPeek) with the same tokens, which
 * it hands over with the request, so both halves share duration and curve.
 *
 * The pointer leaving is watched HERE, from the real cursor, not by the
 * chrome's pointer events: the sidebar and the toolbar are window-drag
 * regions, which Windows hit-tests as title bar, so the chrome stops hearing
 * the pointer over them. Polling runs only while a peek is open.
 *
 * Mixed into Tabs.prototype (features/tabs.js).
 */
const log = require('../log');

const POLL_MS = 50;      // cursor check while open: cheap, and only while open
const LEAVE_GRACE = 250; // outside this long before it goes (a slip past the edge is forgiven)
const FRAME_MS = 8;      // animation tick; setBounds on a view that keeps its size is cheap

/** A CSS cubic-bezier(x1, y1, x2, y2) as an easing function of t in [0, 1]. */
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
/** The chrome's motion token, e.g. { ms: 190, ease: 'cubic-bezier(…)' } → { ms, fn }. */
function motion(m, fallbackMs) {
    const ms = Number.isFinite(m?.ms) ? Math.max(0, Math.min(600, m.ms)) : fallbackMs;
    const nums = String(m?.ease || '').match(/cubic-bezier\(([^)]+)\)/)?.[1]?.split(',').map(Number);
    const fn = nums && nums.length === 4 && nums.every(Number.isFinite) ? bezier(...nums) : (t) => t;
    return { ms, fn };
}

module.exports = {
    /** The layout in force: compact unless a peek has the sidebar out. */
    isCompactLayout() {
        return !!this.sidebarCompact && !this._peek;
    },

    /**
     * Bring the sidebar back for a moment. `motion` is the chrome's tokens:
     * { open: { ms, ease }, close: { ms, ease } }. False when there is nothing to do.
     */
    startSidebarPeek(tokens = {}) {
        if (this._peek || !this.sidebarCompact || this.isHtmlFullScreen || this.pageFullScreen)
            return false;
        if ((this.persistence?.get('tabBarSide') ?? 'side') === 'top')
            return false;
        const p = { poll: null, outsideSince: 0, onBlur: null, close: motion(tokens.close, 0) };
        const from = this.getTabBounds(); // compact
        this._peek = p;
        const to = this.getTabBounds();   // docked
        try { this.mainWindow.webContents.send('sidebar-peek', { on: true }); }
        catch (e) { log.debug('sidebar-peek', 'notify start', e); }
        // Slide the page right at its compact width, then take the docked
        // width once, at the end (one relayout, not one per frame).
        this._animatePageX(from, to.x, motion(tokens.open, 0), () => this.resizeAllTabs());
        p.poll = setInterval(() => this._peekPoll(p), POLL_MS);
        // Switching apps puts it away. Checked a beat later: opening an
        // overlay can blur the window for a moment.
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

    /**
     * Back to compact (idempotent). `relayout: false` when the caller is about
     * to lay the window out itself (compact being switched off).
     */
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
            this._stopPageAnimation(); // the caller lays the window out itself
            return;
        }
        // Take the compact width once where the page stands, then slide it
        // back to the edge (the sidebar fades out with it in the chrome).
        const to = this.getTabBounds(); // compact again
        const view = this._peekView();
        let fromX = to.x;
        try { if (view) fromX = view.getBounds().x; }
        catch (e) { log.debug('sidebar-peek', 'current bounds', e); }
        this._animatePageX({ ...to, x: fromX }, to.x, p.close, () => this.resizeAllTabs());
    },

    /** The one page view a peek animates; null in split view (laid out by split.js). */
    _peekView() {
        if (this.splitPair)
            return null;
        const v = this.tabMap.get(this.activeTabIndex);
        try { return v && !v.webContents.isDestroyed() ? v : null; }
        catch { return null; }
    },

    _stopPageAnimation() {
        if (this._peekAnim) {
            clearTimeout(this._peekAnim.timer);
            this._peekAnim = null;
        }
    },

    /**
     * Move the page view from `from` (its size is kept the whole way) to x = toX
     * over the motion, then `done()`. Instant when there is no motion (reduced
     * motion: the tokens are 0ms), no view, or a split.
     */
    _animatePageX(from, toX, { ms, fn }, done) {
        this._stopPageAnimation();
        const view = this._peekView();
        if (!view || !ms || from.x === toX) {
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
                return; // superseded (a peek reversed mid-way) or stopped
            const t = Math.min(1, (Date.now() - start) / ms);
            try {
                if (view.webContents.isDestroyed())
                    throw new Error('view gone');
                view.setBounds({ ...from, x: Math.round(from.x + (toX - from.x) * fn(t)) });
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

    /** Is the real cursor over the sidebar (or the edge strip that opened it)? */
    _peekPointerInside() {
        const { screen } = require('electron');
        const pt = screen.getCursorScreenPoint();
        const cb = this.mainWindow.getContentBounds();
        const x = pt.x - cb.x, y = pt.y - cb.y;
        const T = this.constructor;
        if (x < -2 || y < -2 || x > cb.width + 2 || y > cb.height + 2)
            return false; // off the window altogether
        if (x < (T.SHELL_PAD || 8))
            return true; // the edge strip, full height
        // The docked sidebar: under the toolbar, to the bottom of the window.
        const top = (T.SHELL_TOP || 6) + (T.UTILITY_BAR_H || 40);
        return x <= this.sidebarWidth && y >= top - 4;
    },

    _peekPoll(p) {
        if (this._peek !== p)
            return;
        let inside = false;
        try { inside = this._peekPointerInside(); }
        catch (e) { log.debug('sidebar-peek', 'cursor check', e); inside = true; } // unsure: keep it
        // A menu or panel opened from the sidebar (right-click a tab, …) is
        // still the sidebar being used.
        if (!inside) {
            try { inside = require('../popup-dismiss').anyOpen(this.getWindowData()); }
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
