'use strict';
// web notifications as our own toasts
// page-shims.js swaps out `Notification` and sends them here
// the permission is checked again here, the page says "granted" for sites that weren't decided yet
// clicking one opens its tab, closing the tab removes its notifications
// doesn't cover workers or showNotification(), Electron still handles those
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Notification, nativeImage, app } = require('electron');
const log = require('./log');

const IMAGE_CAP = 1 << 20;
let windowManager = null;
// key -> { wc, page, toast }
const live = new Map();
let nextKey = 1;

function siteOf(url) {
    try {
        const h = new URL(url).hostname;
        return h ? h.replace(/^www\./, '') : 'this page';
    }
    catch { return 'this page'; }
}

const xmlEscape = (s) => String(s).replace(/[<>&"']/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));

// Windows toast format, the site goes in the attribution line
function toastXml({ title, body, site, image, silent, long }) {
    const img = image ? `<image placement="appLogoOverride" hint-crop="circle" src="${xmlEscape('file:///' + image.replace(/\\/g, '/'))}"/>` : '';
    return `<toast${long ? ' duration="long"' : ''}><visual><binding template="ToastGeneric">`
        + `<text>${xmlEscape(title)}</text>`
        + (body ? `<text>${xmlEscape(body)}</text>` : '')
        + `<text placement="attribution">${xmlEscape(site)}</text>`
        + img
        + `</binding></visual>${silent ? '<audio silent="true"/>' : ''}</toast>`;
}

// stored, or just for this session
function allowedFor(wc, origin) {
    try {
        const pp = require('./permission-prompt');
        if (pp.effectiveState(wc.session, origin, 'notifications') === 'allow')
            return true;
        return pp.hasTempAllow(origin, 'notifications');
    }
    catch (e) {
        log.warn('page-notify', 'checking the site decision', e);
        return false;
    }
}

function notifyPage(wc, page, what) {
    try {
        if (wc && !wc.isDestroyed())
            wc.send('page-notify:event', page, what);
    }
    catch (e) { log.debug('page-notify', 'notifyPage', e); }
}

function tabOf(wc) {
    let windowRecord = null;
    try { windowRecord = windowManager?.getWindowByWebContents(wc); }
    catch (e) { log.debug('page-notify', 'window of', e); }
    if (!windowRecord?.tabs?.records)
        return null;
    for (const [i, { view: v }] of windowRecord.tabs.records) {
        if (v?.webContents === wc)
            return { windowRecord, index: i };
    }
    return null;
}

function bringTabToFront(wc) {
    const t = tabOf(wc);
    if (!t)
        return;
    try {
        const w = t.windowRecord.window;
        if (w.isMinimized())
            w.restore();
        w.show();
        w.focus();
        if (t.windowRecord.tabs.activeTabIndex !== t.index)
            t.windowRecord.tabs.showTab(t.index);
        wc.focus();
    }
    catch (e) { log.warn('page-notify', 'bringing up the tab', e); }
}

const iconDir = () => path.join(app.getPath('temp'), 'northstar-notify');

// up to 1 MB, else the site's favicon. the toast needs a file, so write it to temp
async function iconFor(wc, iconUrl, pageUrl) {
    let img = null;
    if (iconUrl && /^(https?|data):/i.test(iconUrl)) {
        try {
            const r = await wc.session.fetch(iconUrl);
            if (r.ok) {
                const buf = Buffer.from(await r.arrayBuffer());
                if (buf.length <= IMAGE_CAP)
                    img = nativeImage.createFromBuffer(buf);
            }
        }
        catch (e) { log.debug('page-notify', 'page icon', e); }
    }
    if (!img || img.isEmpty()) {
        try {
            const fav = require('./favicon-store').getForHost(new URL(pageUrl).hostname);
            if (fav && fav.startsWith('data:'))
                img = nativeImage.createFromDataURL(fav);
        }
        catch (e) { log.debug('page-notify', 'favicon', e); }
    }
    if (!img || img.isEmpty())
        return { image: null, file: null };
    try {
        const png = img.toPNG();
        fs.mkdirSync(iconDir(), { recursive: true });
        const file = path.join(iconDir(), crypto.createHash('sha256').update(png).digest('hex').slice(0, 16) + '.png');
        if (!fs.existsSync(file))
            fs.writeFileSync(file, png);
        return { image: img, file };
    }
    catch (e) {
        log.debug('page-notify', 'icon file', e);
        return { image: img, file: null };
    }
}

async function show(e, page, title, options = {}) {
    const wc = e.sender;
    let origin = '';
    let pageUrl = '';
    try {
        pageUrl = wc.getURL();
        origin = e.senderFrame?.origin || new URL(pageUrl).origin;
    }
    catch (err) { log.debug('page-notify', 'origin', err); }
    if (!origin || !allowedFor(wc, origin) || !Notification.isSupported()) {
        notifyPage(wc, page, 'error');
        return;
    }
    const site = siteOf(origin);
    const body = String(options?.body || '').slice(0, 500);
    const head = String(title || '').slice(0, 200);
    // same tag + same site replaces the old one
    const tag = options?.tag ? `${origin}|${options.tag}` : null;
    if (tag) {
        for (const [k, n] of live) {
            if (n.tag === tag) {
                live.delete(k);
                try { n.toast.close(); }
                catch (err) { log.debug('page-notify', 'replace', err); }
                notifyPage(n.wc, n.page, 'close');
            }
        }
    }
    const { image, file } = await iconFor(wc, options?.icon, pageUrl || origin);
    if (wc.isDestroyed())
        return;
    const opts = { title: head, body, silent: !!options?.silent };
    if (process.platform === 'win32')
        opts.toastXml = toastXml({ title: head, body, site, image: file, silent: !!options?.silent, long: !!options?.requireInteraction });
    else {
        opts.subtitle = site;
        if (image)
            opts.icon = image;
    }
    let toast;
    try { toast = new Notification(opts); }
    catch (err) {
        log.warn('page-notify', 'making the toast', err);
        notifyPage(wc, page, 'error');
        return;
    }
    const key = nextKey++;
    live.set(key, { wc, page, toast, tag });
    const end = (what) => {
        if (!live.has(key))
            return;
        live.delete(key);
        notifyPage(wc, page, what);
    };
    toast.on('show', () => notifyPage(wc, page, 'show'));
    toast.on('click', () => {
        bringTabToFront(wc);
        notifyPage(wc, page, 'click');
        end('close');
    });
    toast.on('close', () => end('close'));
    toast.on('failed', (_ev, err) => { log.warn('page-notify', 'toast failed', err); end('error'); });
    if (!wc.__nsNotifyWatch) {
        wc.__nsNotifyWatch = true;
        // the tab closed or went to another page
        const drop = () => {
            for (const [k, n] of live) {
                if (n.wc === wc) {
                    live.delete(k);
                    try { n.toast.close(); }
                    catch (err) { log.debug('page-notify', 'drop', err); }
                }
            }
        };
        wc.once('destroyed', drop);
    }
    try { toast.show(); }
    catch (err) {
        log.warn('page-notify', 'showing the toast', err);
        end('error');
    }
}

function close(e, page) {
    for (const [k, n] of live) {
        if (n.wc === e.sender && n.page === String(page)) {
            live.delete(k);
            try { n.toast.close(); }
            catch (err) { log.debug('page-notify', 'close', err); }
            notifyPage(n.wc, n.page, 'close');
        }
    }
}

let bound = false;
function bind({ ipcMain, windowManager: manager }) {
    windowManager = manager;
    if (bound)
        return;
    bound = true;
    ipcMain.on('page-notify:show', (e, page, title, options) => {
        show(e, page, title, options).catch(err => log.error('page-notify', 'show', err));
    });
    ipcMain.on('page-notify:close', close);
}

module.exports = { bind, siteOf, toastXml };
