'use strict';
/**
 * The colour a page lends the chrome: with tabs on top, the toolbar and the
 * active tab continue the page's own surface (html --tint, Browser/styles.css).
 *
 * A COLLABORATOR like tabs/sleep.js: it reads the tab records and mainWindow off Tabs
 * and keeps its answer on the tab. The site's declared theme-color wins; with
 * none, the colour at the top of the page is sampled. Only a parsed #rrggbb
 * ever leaves here, so a page cannot put anything else in the chrome's CSS.
 */
const log = require('../log');
const { hooksOf } = require('./live-page');

const WORLD = 1107;       // isolated: the page can't stub what the sample calls
const IN_PAGE_MS = 400;   // a single-page app repaints after its URL changes

const SAMPLE = `(() => {
    const ctx = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d');
    const solid = (c) => {
        ctx.clearRect(0, 0, 1, 1);
        ctx.fillStyle = c;
        ctx.fillRect(0, 0, 1, 1);
        const d = ctx.getImageData(0, 0, 1, 1).data;
        return d[3] > 242 ? 'rgb(' + d[0] + ', ' + d[1] + ', ' + d[2] + ')' : null;
    };
    const chain = [];
    for (let e = document.elementFromPoint(innerWidth / 2, 1); e; e = e.parentElement) chain.push(e);
    chain.push(document.body, document.documentElement);
    for (const e of chain) {
        const c = e && solid(getComputedStyle(e).backgroundColor);
        if (c) return c;
    }
    // Nothing painted: the page shows the browser's own canvas, white unless it opted into dark.
    const scheme = getComputedStyle(document.documentElement).colorScheme + ' ' + (document.querySelector('meta[name="color-scheme"]')?.content || '');
    const dark = /dark/.test(scheme) && (!/light/.test(scheme) || matchMedia('(prefers-color-scheme: dark)').matches);
    return dark ? null : 'rgb(255, 255, 255)';
})()`;

const toHexByte = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');

/** '#rgb', '#rrggbb', '#rrggbbaa' or 'rgb(r, g, b)' → '#rrggbb', else null. */
function parseColor(value) {
    const s = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (/^#[0-9a-f]{3}$/.test(s))
        return '#' + [...s.slice(1)].map(c => c + c).join('');
    if (/^#[0-9a-f]{6}([0-9a-f]{2})?$/.test(s))
        return s.slice(0, 7);
    const m = /^rgb\((\d{1,3}),\s*(\d{1,3}),\s*(\d{1,3})\)$/.exec(s);
    return m ? '#' + m.slice(1).map(Number).map(toHexByte).join('') : null;
}

class PageTint {
    constructor(tabs) {
        this.tabs = tabs;
    }

    attach(index, tab) {
        const wc = tab.webContents;
        const page = hooksOf(tab);
        tab._tint ||= { theme: null, ground: null, sent: null };
        page.on('did-change-theme-color', (_e, color) => {
            tab._tint.theme = parseColor(color);
            this._report(index, tab);
        });
        page.on('did-navigate', () => {
            if (!this._isWeb(wc)) {
                tab._tint.ground = null;
                this._report(index, tab);
            }
        });
        page.on('dom-ready', () => this._sample(index, tab));
        page.on('did-stop-loading', () => this._sample(index, tab));
        page.on('did-navigate-in-page', (_e, _url, isMainFrame) => {
            if (!isMainFrame)
                return;
            clearTimeout(tab._tintTimer);
            tab._tintTimer = setTimeout(() => this._sample(index, tab), IN_PAGE_MS);
        });
        page.onRelease(() => clearTimeout(tab._tintTimer));
    }

    /** Tell a window that has just been given the page. */
    resend(index, tab) {
        tab._tint.sent = null;
        this._report(index, tab);
    }

    _isWeb(wc) {
        return !wc.isDestroyed() && /^https?:/i.test(wc.getURL());
    }

    _sample(index, tab) {
        const wc = tab.webContents;
        if (!wc || !this._isWeb(wc))
            return;
        wc.executeJavaScriptInIsolatedWorld(WORLD, [{ code: SAMPLE }]).then((color) => {
            tab._tint.ground = parseColor(color);
            this._report(index, tab);
        }).catch(e => log.debug('page-tint', 'sample', e));
    }

    _report(index, tab) {
        const wc = tab.webContents;
        const win = this.tabs.mainWindow;
        if (!wc || wc.isDestroyed() || !win || win.isDestroyed() || this.tabs.tab(index)?.view !== tab)
            return;
        const color = this._isWeb(wc) ? (tab._tint.theme || tab._tint.ground) : null;
        if (color === tab._tint.sent)
            return;
        tab._tint.sent = color;
        win.webContents.send('tab-tint', { index, color });
    }
}

module.exports = { PageTint, parseColor };
