const log = require('./log');
const { clipboard } = require('electron');
const { sanitizeUrl } = require('./url-security');
const downloadManager = require('./download-manager');
const commands = require('./commands');
const extensions = require('./extensions');
/** An editing command as this menu shows it: its name and its keys. */
const textRow = (id) => {
    const { label, accelerator } = commands.describe(id, { surface: 'pageMenu' });
    return { label, accelerator };
};
/* A text-fragment link (#:~:text=) to `text` on `url`: start,end words for a
   long selection, the whole of a short one. */
function highlightLink(url, text) {
    const enc = (s) => encodeURIComponent(s).replace(/-/g, '%2D');
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const base = String(url).split('#')[0];
    if (!words.length)
        return base;
    const frag = words.length > 8
        ? enc(words.slice(0, 4).join(' ')) + ',' + enc(words.slice(-4).join(' '))
        : enc(words.join(' '));
    return `${base}#:~:text=${frag}`;
}
/** Search-by-image-URL endpoints of the built-in engines that have one. */
const IMAGE_SEARCH = {
    google: (u) => `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(u)}`,
    bing: (u) => `https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:${encodeURIComponent(u)}`,
};

const isWeb = (url) => /^https?:/i.test(url || '');

/* Runs IN THE PAGE: the video or audio at the point `a`, else the one with
   that address, else the one playing, else the only one. A player's own buttons
   often lie over the video, so everything under the point counts. */
const FIND_MEDIA = `(a) => {
    const all = [...document.querySelectorAll(a.kind)];
    return document.elementsFromPoint(a.x, a.y).map((el) => el.closest(a.kind)).find(Boolean)
        || (a.src && all.find((m) => m.currentSrc === a.src || m.src === a.src))
        || all.find((m) => !m.paused) || (all.length === 1 ? all[0] : null);
}`;

class TabContextMenu {
    tab; // the TabView the menu was opened on
    tabManager; // Tabs instance
    contextTemplate; // Electron MenuItem template being built
    constructor(tab, params, tabManager) {
        this.tab = tab;
        this.tabManager = tabManager;
        this.contextTemplate = [];
        // Spelling suggestions come first when right-clicking a misspelled word
        this.addSpellcheckItems(params);
        // Context-specific items first (most relevant to what was clicked)
        this.addLinkItems(params);
        this.addImageItems(params);
        this.addMediaItems(params);
        this.addSelectionItems(params);
        this.addEditableItems(params);
        // Page navigation + utilities — only when the click was on the page
        // itself. On a link, image, video, selection or field, Back / Reload /
        // Save / Print / Copy page URL are not about what was clicked, and
        // repeating them made those menus two to three times Chrome's length.
        const onSomething = !!(params.linkURL || params.isEditable || params.misspelledWord
            || (params.srcURL && params.mediaType === 'image')
            || params.mediaType === 'video' || params.mediaType === 'audio'
            || this.hasHighlightedText(params));
        if (!onSomething)
            this.addPageItems(params);
        this.addExtensionItems(params);
        // Inspect always last (page source with it only on the page itself)
        this.addInspect(params, !onSomething);
    }
    getTemplate() {
        return this.contextTemplate;
    }
    sep() {
        const last = this.contextTemplate[this.contextTemplate.length - 1];
        if (last && last.type !== 'separator') {
            this.contextTemplate.push({ type: 'separator' });
        }
    }
    /* An editing row: `id` is the command and the webContents method it calls.
       `role` is what a NATIVE menu runs; the app's overlay menu
       (features/overlay-menu.js) only ever calls click(), so a role-only row
       was a Copy/Paste/Cut that did nothing — each row carries both. Electron
       ignores click when a role is set, so the native fallback is unchanged. */
    edit(id, enabled) {
        const wc = this.tab.webContents;
        return {
            ...textRow(id), role: id, enabled: enabled !== false,
            click: () => { try { wc[id](); } catch (e) { log.debug('tab-context-menu', id, e); } },
        };
    }
    /* A browser command for the page under the menu (features/commands.js).
       `onGlance` is what the row is instead in a glance: that page is no tab,
       and the command would act on the tab behind it. */
    command(id, onGlance) {
        const tab = this.tabIndex();
        return tab === null
            ? { ...commands.menuItem(id, { surface: 'pageMenu' }), ...onGlance }
            : commands.menuItem(id, { tabs: this.tabManager, tab, surface: 'pageMenu' });
    }
    hasHighlightedText(params) {
        return typeof params.selectionText === 'string' && params.selectionText.trim().length > 0;
    }
    /** Can a tab show `url`? Not a mail, phone or script link. Files and the
     *  browser's own pages open only from their like, never from a website. */
    opensInTab(url) {
        return isWeb(url) || (/^(file|chrome-extension|northstar):/i.test(url || '')
            && !isWeb(this.tab.webContents.getURL?.()));
    }
    /** Open `url` behind this page, as private and signed in as the page is. */
    openInNewTab(url) {
        return this.tabManager.openFromPage(this.tab, url);
    }
    /** Open a link in a NEW Northstar window (optionally a private one). */
    openInWindow(url, makePrivate) {
        const safe = sanitizeUrl(url);
        const windowManager = this.tabManager.windowManager;
        if (!windowManager) {
            log.warn('tab-context-menu', 'no window manager; cannot open a window');
            return;
        }
        windowManager.createWindow(1000, 700, { url: safe, private: !!makePrivate });
    }
    /** The default search engine, or Google if the setting has not loaded. */
    defaultEngine() {
        try {
            const engines = require('./search-engines');
            const id = this.tabManager.persistence?.get('searchEngine') || 'google';
            return engines.byId(id) || engines.byId('google');
        }
        catch (e) {
            log.debug('tab-context-menu', 'defaultEngine', e);
            return { id: 'google', name: 'Google', url: 'https://www.google.com/search?q=%s' };
        }
    }
    addPageItems(params) {
        const wc = this.tab.webContents;
        const currentUrl = wc.getURL ? wc.getURL() : '';
        const isRealPage = currentUrl && !currentUrl.startsWith('file://');
        this.sep();
        // Back/Forward go through the tab's own history tree
        // (invariant 9), never the webContents' native goBack().
        const own = wc.navigationHistory;
        this.contextTemplate.push(
            this.command('back', { enabled: !!own?.canGoBack(), click: () => own.goBack() }),
            this.command('forward', { enabled: !!own?.canGoForward(), click: () => own.goForward() }),
            this.command('reload', { click: () => wc.reload() }));
        if (isRealPage) {
            this.sep();
            this.contextTemplate.push(
                this.command('savePage', { click: () => downloadManager.savePage(this.tabManager.mainWindow, wc) }),
                this.command('print', { click: () => wc.print() }),
                ...this.readerItem());
            this.sep();
            this.contextTemplate.push({
                label: 'Copy page URL',
                click: () => clipboard.writeText(currentUrl),
            });
        }
    }
    /* Reader view, offered when the page looks like an article (the same test
       that lights the toolbar's reader button) or is already in it. */
    readerItem() {
        const i = this.tabIndex();
        if (i === null)
            return [];
        const on = this.tabManager.tab(i)?.reading;
        if (!on && !this.tab._readerable)
            return [];
        return [this.command('toggleReader')];
    }
    /* The tab's index in its Tabs, or null (a glance view is not a tab). */
    tabIndex() {
        for (const [i, { view: t }] of this.tabManager?.records || [])
            if (t === this.tab) return i;
        return null;
    }
    /* What the user's extensions add for the thing clicked (chrome.contextMenus). */
    addExtensionItems(params) {
        const rows = extensions.pageMenuItems(this.tab.webContents, params);
        if (!rows.length)
            return;
        this.sep();
        this.contextTemplate.push(...rows);
    }
    addInspect(params, withSource = true) {
        // Internal chrome pages (new tab, settings, history, …) are UI, not
        // web content — no devtools there outside a --dev run.
        const url = this.tab.webContents.getURL?.() || '';
        const internal = !/^https?:/i.test(url);
        // Web pages also get their source (Ctrl+U), in the same group.
        if (!internal && withSource) {
            this.sep();
            this.contextTemplate.push(this.command('viewSource', { click: () => this.tabManager.openSource(this.tab) }));
        }
        if (internal && !process.argv.includes('--dev'))
            return;
        if (internal || !withSource)
            this.sep();
        this.contextTemplate.push({
            ...textRow('inspectElement'),
            click: () => this.tab.webContents.inspectElement(params.x, params.y),
        });
    }
    addSelectionItems(params) {
        if (params.linkURL)
            return;
        if (!this.hasHighlightedText(params))
            return;
        this.sep();
        // Trimmed and with runs of whitespace folded, as Chrome shows it: a
        // double-click selection carries the word's trailing space.
        const shown = params.selectionText.trim().replace(/\s+/g, ' ');
        const truncated = shown.length > 40 ? shown.slice(0, 40).trimEnd() + '…' : shown;
        // The engine the address bar would use — the menu used to say Google
        // and go to Google even when the default was something else.
        const engine = this.defaultEngine();
        // In a text field the editing rows below carry Copy already — showing
        // it here too gave the menu two Copy rows.
        if (!params.isEditable)
            this.contextTemplate.push(this.edit('copy', params.editFlags.canCopy));
        // A link that scrolls to and highlights this text (a text fragment).
        const pageUrl = this.tab.webContents.getURL?.() || '';
        if (!params.isEditable && /^https?:/i.test(pageUrl)) {
            this.contextTemplate.push({
                label: 'Copy link to highlight',
                click: () => clipboard.writeText(highlightLink(pageUrl, params.selectionText)),
            });
        }
        this.contextTemplate.push({
            label: `Search ${engine.name} for “${truncated}”`,
            click: () => {
                const { buildUrl } = require('./search-engines');
                this.openInNewTab(buildUrl(engine, params.selectionText));
            },
        });
    }
    addSpellcheckItems(params) {
        if (!params.misspelledWord)
            return;
        const wc = this.tab.webContents;
        const sess = wc.session;
        const suggestions = params.dictionarySuggestions || [];
        if (suggestions.length) {
            suggestions.slice(0, 5).forEach(s => {
                this.contextTemplate.push({ label: s, click: () => wc.replaceMisspelling(s) });
            });
        }
        else {
            this.contextTemplate.push({ label: 'No spelling suggestions', enabled: false });
        }
        this.contextTemplate.push({ type: 'separator' });
        this.contextTemplate.push({
            label: 'Add to dictionary',
            // Into every space's dictionary, not only this tab's session
            // (features/spellcheck.js) — and this session too, private or not.
            click: () => { try {
                require('./spellcheck').addWord(params.misspelledWord, sess);
            }
            catch (e) { log.debug('tab-context-menu', 'addSpellcheckItems', e); } },
        });
    }
    addEditableItems(params) {
        if (!params.isEditable)
            return;
        this.sep();
        const f = params.editFlags || {};
        // The system emoji picker, into this field. The menu took focus, so the
        // page gets it back first or the picker types into nothing.
        if (process.platform !== 'linux') {
            this.contextTemplate.push({
                ...textRow('emoji'),
                click: () => {
                    try { this.tab.webContents.focus(); }
                    catch (e) { log.debug('tab-context-menu', 'emoji focus', e); }
                    setTimeout(() => { try { require('electron').app.showEmojiPanel(); } catch (e) { log.debug('tab-context-menu', 'emoji', e); } }, 60);
                },
            }, { type: 'separator' });
        }
        this.contextTemplate.push(this.edit('undo', f.canUndo), this.edit('redo', f.canRedo), { type: 'separator' }, this.edit('cut', f.canCut), this.edit('copy', f.canCopy), this.edit('paste', f.canPaste), {
            // The clipboard's text without its formatting (Ctrl+Shift+V).
            ...textRow('pasteAsPlainText'),
            enabled: f.canPaste !== false,
            click: () => { try { this.tab.webContents.pasteAndMatchStyle(); } catch (e) { log.debug('tab-context-menu', 'paste plain', e); } },
        }, this.edit('selectAll', true));
    }
    addLinkItems(params) {
        if (!params.linkURL)
            return;
        const url = params.linkURL;
        // From a private page a link only ever opens privately. Beside it is
        // out: split view takes no private tab, and a glance is no tab at all.
        const isPrivate = !!this.tab.isPrivate;
        const opens = this.opensInTab(url);
        this.contextTemplate.push(...(opens ? [{
            label: 'Open link in new tab',
            click: () => this.openInNewTab(url),
        }] : []), ...(isWeb(url) ? [{
            // Glance: a floating preview of the link over the current page (Esc to
            // close, ⌘/Ctrl+Enter to open it as a full tab).
            label: 'Glance at link',
            click: () => this.tabManager.openGlance(sanitizeUrl(url)),
        }] : []), ...(opens && !isPrivate && this.tabIndex() !== null ? [{
            // Split the link beside the page you are on — the browser has split
            // view, and a link is the most common thing you want beside a page.
            label: 'Open link beside this page',
            click: () => this.tabManager.splitWithActive(this.openInNewTab(url)),
        }] : []), ...(opens && !isPrivate ? [{
            // A NORTHSTAR window. This used to call shell.openExternal, which
            // handed the link to whatever your default browser is — the one
            // place in the app that quietly sent you somewhere else.
            label: 'Open link in new window',
            click: () => this.openInWindow(url, false),
        }] : []), ...(opens ? [{
            label: 'Open link in new private window',
            click: () => this.openInWindow(url, true),
        }] : []), {
            label: 'Copy link address',
            click: () => clipboard.writeText(params.linkURL),
        }, ...(params.linkText && params.linkText.trim() ? [{
            label: 'Copy link text',
            click: () => clipboard.writeText(params.linkText.trim()),
        }] : []), ...(isWeb(url) ? [{
            // Same tracking-param list the privacy engine strips on navigation,
            // so a copied link matches what the browser would have requested.
            label: 'Copy clean link',
            click: () => {
                const { stripTrackingParams } = require('./privacy');
                clipboard.writeText(stripTrackingParams(params.linkURL) || params.linkURL);
            },
        }] : []), ...(/^(https?|file|blob|data):/i.test(url) ? [{
            label: 'Save link as…',
            click: () => downloadManager.saveAs(this.tab.webContents, params.linkURL),
        }] : []), ...(opens ? [{
            label: 'Bookmark link',
            click: async () => {
                try {
                    // Bookmarks are per-space, so it has to be THIS window's
                    // store — the same one the star and the bar write to.
                    const windowManager = this.tabManager.windowManager;
                    const store = windowManager?.bookmarksFor(this.tabManager.spaceId || '1');
                    if (!store)
                        return;
                    const url = sanitizeUrl(params.linkURL);
                    await store.add(url, params.linkText || url, String(this.tabManager.spaceId || '1'));
                    this.tabManager.mainWindow.webContents.send('bookmarks-changed');
                }
                catch (e) { log.warn('tab-context-menu', 'bookmark link failed', e); }
            },
        }] : []));
    }
    addImageItems(params) {
        if (!params.srcURL || params.mediaType !== 'image')
            return;
        this.sep();
        this.contextTemplate.push({
            label: 'Save image as…',
            click: () => downloadManager.saveAs(this.tab.webContents, params.srcURL),
        }, {
            // The picture itself onto the clipboard, as every browser offers.
            label: 'Copy image',
            click: () => { try { this.tab.webContents.copyImageAt(params.x, params.y); }
                catch (e) { log.warn('tab-context-menu', 'copy image failed', e); } },
        }, {
            label: 'Copy image address',
            click: () => clipboard.writeText(params.srcURL),
        }, ...(this.opensInTab(params.srcURL) ? [{
            label: 'Open image in new tab',
            click: () => this.openInNewTab(params.srcURL),
        }] : []));
        // Reverse image search goes to the DEFAULT engine, named as the
        // selection row names it — never a fixed product the user didn't pick.
        // Only engines with a search-by-image-URL endpoint get the row;
        // sending the picture to a provider the user didn't choose would leak it.
        const engine = this.defaultEngine();
        const byImage = IMAGE_SEARCH[engine.id];
        if (byImage && /^https?:/i.test(params.srcURL)) {
            this.contextTemplate.push({
                label: `Search ${engine.name} for this image`,
                click: () => this.openInNewTab(byImage(params.srcURL)),
            });
        }
    }
    /* The page frame that was clicked in, where in it (x, y) and where it starts
       on the page (left, top), all in the page's own pixels: the click comes in
       screen ones, which differ once a page is zoomed. A video embedded from
       another site is in a frame of its own, and the page around it can't reach
       in, so each frame on the way down says where the next one starts. */
    async clickedFrame(params) {
        const wc = this.tab.webContents;
        const zoom = wc.getZoomFactor() || 1;
        const frame = params.frame || wc.mainFrame;
        const at = { x: (params.x || 0) / zoom, y: (params.y || 0) / zoom, left: 0, top: 0 };
        const around = [];
        for (let f = frame.parent; f; f = f.parent) around.unshift(f);
        for (const outer of around) {
            const corner = await outer.executeJavaScript(`(() => {
                const f = document.elementsFromPoint(${at.x}, ${at.y}).find((el) => /^i?frame$/i.test(el.tagName));
                if (!f) return null;
                const r = f.getBoundingClientRect(), s = getComputedStyle(f);
                return { x: r.left + f.clientLeft + parseFloat(s.paddingLeft), y: r.top + f.clientTop + parseFloat(s.paddingTop) };
            })()`);
            if (!corner) break;
            at.x -= corner.x; at.y -= corner.y;
            at.left += corner.x; at.top += corner.y;
        }
        return { frame, zoom, at };
    }
    /* Run `body` in the page with `m` as the video or audio that was clicked.
       As a user's own action (true), which picture in picture asks for. */
    async withMedia(params, body) {
        const where = await this.clickedFrame(params);
        const a = JSON.stringify({ x: where.at.x, y: where.at.y, src: params.srcURL || '', kind: params.mediaType });
        const result = await where.frame.executeJavaScript(`(async () => {
            const m = (${FIND_MEDIA})(${a});
            if (!m) throw new Error('no such media on the page');
            ${body}
        })()`, true);
        return { ...where, result };
    }
    /* The video's current frame as an image. Drawn through a canvas in the
       page; a cross-origin video taints that canvas, so then the frame is
       grabbed from the screen instead (what you see, at screen resolution). */
    async videoFrame(params) {
        const { nativeImage } = require('electron');
        try {
            const { zoom, at, result } = await this.withMedia(params, `
                const r = m.getBoundingClientRect();
                const rect = { x: r.x, y: r.y, width: r.width, height: r.height };
                try {
                    const c = document.createElement('canvas');
                    c.width = m.videoWidth; c.height = m.videoHeight;
                    c.getContext('2d').drawImage(m, 0, 0);
                    return { data: c.toDataURL('image/png'), rect };
                } catch { return { data: null, rect }; }`);
            if (result.data?.length > 30)
                return nativeImage.createFromDataURL(result.data);
            const { x, y, width, height } = result.rect;
            if (width > 0 && height > 0) {
                return await this.tab.webContents.capturePage({
                    x: Math.round((at.left + x) * zoom), y: Math.round((at.top + y) * zoom),
                    width: Math.round(width * zoom), height: Math.round(height * zoom),
                });
            }
        }
        catch (e) { log.warn('tab-context-menu', 'video frame failed', e); }
        return null;
    }
    async saveImage(img, name) {
        try {
            const { dialog, app } = require('electron');
            const path = require('path');
            const r = await dialog.showSaveDialog(this.tabManager.mainWindow, {
                defaultPath: path.join(app.getPath('downloads'), name),
                filters: [{ name: 'PNG image', extensions: ['png'] }],
            });
            if (!r.canceled && r.filePath)
                await require('fs').promises.writeFile(r.filePath, img.toPNG());
        }
        catch (e) { log.warn('tab-context-menu', 'save frame failed', e); }
    }
    addMediaItems(params) {
        // A stream (MediaStream / MediaSource, no address) is still a video:
        // picture in picture, loop and the frame rows work on the element.
        // Only the rows that need an address are left out for it.
        if (params.mediaType !== 'video' && params.mediaType !== 'audio')
            return;
        const hasAddress = /^(https?|file):/i.test(params.srcURL || '');
        const label = params.mediaType === 'video' ? 'Video' : 'Audio';
        this.sep();
        if (params.mediaType === 'video') {
            this.contextTemplate.push({
                label: 'Picture in picture',
                click: () => this.withMedia(params, `
                    if (document.pictureInPictureElement) await document.exitPictureInPicture();
                    else await m.requestPictureInPicture();`)
                    .catch((e) => log.warn('tab-context-menu', 'picture in picture', e)),
            });
        }
        // Loop and the player's own controls, as every browser offers.
        const flags = params.mediaFlags || {};
        const toggle = (prop) => this.withMedia(params, `m.${prop} = !m.${prop};`)
            .catch((e) => log.warn('tab-context-menu', 'media ' + prop, e));
        this.contextTemplate.push({
            label: 'Loop',
            type: 'checkbox',
            checked: !!flags.isLooping,
            click: () => toggle('loop'),
        }, {
            label: 'Show controls',
            type: 'checkbox',
            checked: !!flags.isControlsVisible,
            click: () => toggle('controls'),
        }, { type: 'separator' }, ...(params.mediaType === 'video' ? [{
            label: 'Copy video frame',
            click: () => this.videoFrame(params).then((img) => { if (img) clipboard.writeImage(img); }),
        }, {
            label: 'Save video frame as…',
            click: () => this.videoFrame(params).then((img) => img && this.saveImage(img, 'video-frame.png')),
        }] : []), ...(hasAddress ? [{
            label: `Open ${label.toLowerCase()} in new tab`,
            click: () => this.openInNewTab(params.srcURL),
        }, {
            label: `Save ${label.toLowerCase()} as…`,
            click: () => downloadManager.saveAs(this.tab.webContents, params.srcURL),
        }, {
            label: `Copy ${label.toLowerCase()} address`,
            click: () => clipboard.writeText(params.srcURL),
        }] : []));
    }
}

module.exports = TabContextMenu;