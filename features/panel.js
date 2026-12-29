'use strict';
/**
 * A pop-up panel: a card in its own view over the page (the app menu,
 * downloads, site information, a prompt …), from asking for it to closing it.
 *
 * Each panel used to do this by hand, and no two did all of it: some never
 * took the keyboard (so Escape did nothing), some never gave it back, some
 * reopened on the press meant to close them, and one whose page crashed stayed
 * blank until the window was reopened. A panel now says what it is — its page,
 * size and anchor — and the rules are here:
 *
 *   - One you ask for takes the keyboard, and closes when it loses it. One that
 *     comes by itself (`unasked`) takes nothing you were typing, and an
 *     immediate press can't close it: you had not seen it yet.
 *   - A press anywhere else closes it, also while its page is still loading.
 *     A press on its own button is that button's click: it closes, not reopens.
 *   - The keyboard goes back to whatever had it (features/focus-return.js).
 *   - A page takes the keyboard when it loads or redirects (the engine), and the
 *     chrome hands it the keyboard just after a press in the toolbar. That is
 *     not you leaving, so the panel takes it back — unless it is `aboutPage`.
 *
 * The view sits in `wd[field]`, which must be listed in overlay-registry.js
 * (invariant 4).
 */
const { cardTop, panelBounds, withShadow, cardRect, SHELL_PAD } = require('./overlay-bounds');
const { createOverlayView, destroyOverlayView } = require('./overlay-view');
const { signalEnter } = require('./overlay-anim');
const focusReturn = require('./focus-return');
const popupDismiss = require('./popup-dismiss');
const log = require('./log');

// Showing and focusing a view makes the keyboard come and go for a moment; what
// it lost inside this time is looked at again when the time is up.
const SETTLE_MS = 300;
// A press on the panel's own button takes the keyboard just BEFORE it is seen.
const PRESS_LAG_MS = 30;
// An unasked panel can't be pressed away sooner than you can have seen it.
const UNSEEN_MS = 250;
// A page takes the keyboard within this long of starting to load.
const PAGE_LOAD_MS = 1500;

const alive = (view) => {
    try { return !!view && !view.webContents.isDestroyed() && !view.webContents.isCrashed(); }
    catch { return false; }
};

/**
 * @param {object} spec
 *   name, field      its name in logs, and where its view sits on the window
 *   preload, page    its files (createOverlayView)
 *   width, height    the card's size; the page may ask for more (resize)
 *   align            which of its edges follows the anchor (panelBounds)
 *   fresh            its page is made for each opening, not kept for the next
 *   unasked          it comes by itself; `keys: true` if it takes the keyboard
 *   stays            leaving it is not an answer: only a press on the page is
 *   aboutPage        it describes the page, so it closes when the page goes
 *   also(wd)         views that count as inside it (a menu it opened)
 *   onClose(wd)      it closed, however that happened
 *   onDismiss(wd)    you left it. Closes it, unless the panel does more itself
 */
function definePanel(spec) {
    const { name, field, fresh = false, unasked = false, stays = false } = spec;
    const states = new WeakMap(); // window record → this panel's state in it
    const stateOf = (wd) => {
        if (!states.has(wd))
            states.set(wd, { open: false, turn: 0, anchor: null, ready: null, unwatch: null });
        return states.get(wd);
    };
    /** Asked for and not closed since (its page may still be loading). */
    const isOpen = (wd) => !!wd && !!states.get(wd)?.open;

    /** Its view, made if there is none; `ready` once its page can hear. */
    function viewOf(wd, bounds) {
        const st = stateOf(wd);
        if (!alive(wd[field])) {
            drop(wd);
            const view = createOverlayView(wd.window, {
                preload: spec.preload, page: spec.page, webPreferences: spec.webPreferences,
                shadow: true, hidden: !fresh, bounds, logTag: name,
            });
            wd[field] = view;
            const wc = view.webContents;
            st.ready = new Promise((done) => {
                for (const ev of ['did-finish-load', 'destroyed', 'render-process-gone'])
                    wc.once(ev, () => done());
            });
            wc.on('blur', () => lostKeys(wd, view));
            // The engine gives a new view the keyboard; one that came by itself
            // must not take it from what you are typing. (Not from inside the
            // event: handed back there, it does not stick.)
            wc.on('focus', () => setImmediate(() => {
                if (st.open && st.unasked && !st.shownAt && alive(view) && wc.isFocused())
                    focusReturn.handBack(wd, view);
            }));
            wc.on('render-process-gone', (_e, details) => {
                if (wd[field] !== view)
                    return;
                log.warn(name, `its page ended (${details?.reason}); the next opening makes a new one`);
                dismiss(wd);
                drop(wd);
            });
        }
        return wd[field];
    }
    function drop(wd) {
        const view = wd[field];
        wd[field] = null;
        destroyOverlayView(wd.window, view, name);
    }

    function lostKeys(wd, view) {
        const st = stateOf(wd), { turn } = st, at = Date.now();
        if (!st.open || !st.shownAt || stays)
            return; // (while it loads, only a press closes it)
        setTimeout(() => {
            try {
                if (st.turn !== turn || !alive(view) || view.webContents.isFocused())
                    return;
                if (st.ownPress >= at - PRESS_LAG_MS || spec.also?.(wd).length)
                    return; // its button's click decides; or a menu of its own has them
                // Taken by the page without a press in it (that would have closed it).
                const settling = at < st.shownAt + SETTLE_MS;
                const loaded = !spec.aboutPage && st.pageLoadedAt >= at - PAGE_LOAD_MS;
                if ((settling || loaded) && st.page && !st.page.isDestroyed() && st.page.isFocused())
                    view.webContents.focus();
                else
                    dismiss(wd);
            }
            catch (e) { log.debug(name, 'lost the keyboard', e); }
        }, Math.max(PRESS_LAG_MS, st.shownAt + SETTLE_MS - at));
    }
    /** Notice when the page underneath starts loading something. */
    function watchPage(wd) {
        const st = stateOf(wd), page = focusReturn.activePageWc(wd);
        st.pageLoadedAt = 0;
        st.page = page;
        const onLoad = (_e, _url, inPlace, isMain) => {
            if (inPlace || !isMain)
                return;
            st.pageLoadedAt = Date.now();
            if (spec.aboutPage)
                dismiss(wd);
        };
        page?.on('did-start-navigation', onLoad);
        st.unwatch = () => { if (page && !page.isDestroyed()) page.removeListener('did-start-navigation', onLoad); };
    }

    const place = (wd, height) => withShadow(panelBounds(wd.window, {
        anchor: stateOf(wd).anchor, align: spec.align, width: spec.width, height,
    }));

    /**
     * Open it. `show(webContents)` sends its page what to draw, just before it
     * is seen. True once it is up; false if it was closed while loading.
     */
    async function open(wd, { anchor = null, height = spec.height, keys = spec.keys ?? !unasked, show } = {}) {
        if (!wd?.window || wd.window.isDestroyed())
            return false;
        const st = stateOf(wd);
        if (fresh && st.open)
            close(wd);
        const wasUp = st.open && st.shownAt > 0;
        const turn = ++st.turn;
        st.unwatch?.();
        Object.assign(st, { open: true, anchor, unasked: unasked || !keys, ownPress: 0, shownAt: 0 });
        try {
            const bounds = place(wd, height);
            const view = viewOf(wd, bounds);
            watchPage(wd);
            if (!st.unasked)
                popupDismiss.dismissAll(wd, { except: name }); // one at a time
            popupDismiss.arm(wd); // a press elsewhere closes it, from now on
            await st.ready;
            if (st.turn !== turn || wd.window.isDestroyed())
                return false;
            if (!alive(view))
                throw new Error('its page did not load');
            view.setBounds(fresh ? view.getBounds() : bounds); // a fresh page may have asked for its size
            raise(wd);
            show?.(view.webContents);
            st.shownAt = Date.now();
            view.setVisible(true);
            if (!wasUp)
                signalEnter(view);
            if (keys)
                view.webContents.focus();
            return true;
        }
        catch (e) {
            log.warn(name, 'could not open', e);
            if (st.turn === turn)
                close(wd);
            return false;
        }
    }

    /** Close it. The keyboard goes back to what had it, or `to: 'page'`.
     *  `keepPage` leaves its page running and returns the view, off screen: the
     *  caller ends it (destroyOverlayView), then hands the keyboard back. */
    function close(wd, { to = '', keepPage = false } = {}) {
        if (!isOpen(wd))
            return false;
        const st = stateOf(wd), view = wd[field];
        st.open = false;
        st.turn++;
        st.unwatch?.();
        st.unwatch = null;
        const had = focusReturn.idOf(view);
        try {
            if (keepPage) {
                wd[field] = null;
                wd.window.contentView.removeChildView(view);
            }
            else if (fresh)
                drop(wd);
            else
                view?.setVisible(false);
            spec.onClose?.(wd);
        }
        catch (e) { log.warn(name, 'close', e); }
        if (keepPage)
            return view;
        if (to === 'page')
            focusReturn.refocusPage(wd);
        else
            focusReturn.handBack(wd, had);
        return true;
    }
    /** You left it: pressed elsewhere, went to another tab or app. */
    const dismiss = (wd) => { if (isOpen(wd)) (spec.onDismiss || close)(wd); };

    /** Its button (or key): open it, or close it if it is up. */
    async function toggle(wd, options) {
        if (!isOpen(wd))
            return open(wd, options);
        close(wd);
        return false;
    }

    /** Its page measured itself. `stay` keeps its corner where it is, sliding
     *  up only as far as the window needs, instead of placing it again. */
    function resize(wd, { height, width = spec.width, stay = false }) {
        if (!isOpen(wd) || !alive(wd[field]) || !Number.isFinite(height))
            return false;
        let bounds = place(wd, height);
        if (stay) {
            const card = cardRect(wd[field].getBounds()), win = wd.window.getContentBounds();
            const h = Math.min(height, win.height - cardTop() - SHELL_PAD);
            bounds = withShadow({
                x: Math.max(SHELL_PAD, Math.min(card.x, win.width - SHELL_PAD - width)),
                y: Math.max(cardTop(), Math.min(card.y, win.height - SHELL_PAD - h)),
                width, height: h,
            });
        }
        wd[field].setBounds(bounds);
        return true;
    }

    /** Above the page: a tab made after it would otherwise cover it. */
    function raise(wd) {
        const all = wd.window.contentView, view = wd[field];
        if (!view || all.children.at(-1) === view)
            return;
        all.removeChildView(view);
        all.addChildView(view);
    }

    /** Tell its page something, if it has one. */
    function send(wd, channel, data) {
        if (!alive(wd?.[field]))
            return;
        try { wd[field].webContents.send(channel, data); }
        catch (e) { log.debug(name, channel, e); }
    }

    popupDismiss.add({
        name,
        isOpen,
        view: (wd) => wd[field],
        also: spec.also,
        // Not one that stays: a press in the toolbar is no answer to it.
        anchor: stays ? undefined : (wd) => stateOf(wd).anchor,
        onOwnPress: (wd) => { stateOf(wd).ownPress = Date.now(); },
        tooSoon: (wd) => { const st = stateOf(wd); return st.unasked && Date.now() - (st.shownAt || Date.now()) < UNSEEN_MS; },
        keepOnBlur: stays,
        close: dismiss,
    });
    return { open, toggle, close, isOpen, resize, raise, send };
}

module.exports = { definePanel };
