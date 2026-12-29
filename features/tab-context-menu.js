const log = require('./log');
const { clipboard } = require('electron');
const { sanitizeUrl } = require('./url-security');
const downloadManager = require('./download-manager');
const commands = require('./commands');
const extensions = require('./extensions');
const textRow = (id) => {
    const { label, accelerator } = commands.describe(id, { surface: 'pageMenu' });
    return { label, accelerator };
};
// #:~:text= link that highlights `text`, long selections use start,end words
function highlightLink(url, text) {
    const encodeFragment = (s) => encodeURIComponent(s).replace(/-/g, '%2D');
    const words = String(text || '').trim().split(/\s+/).filter(Boolean);
    const base = String(url).split('#')[0];
    if (!words.length)
        return base;
    const frag = words.length > 8
        ? encodeFragment(words.slice(0, 4).join(' ')) + ',' + encodeFragment(words.slice(-4).join(' '))
        : encodeFragment(words.join(' '));
    return `${base}#:~:text=${frag}`;
}
// only engines that can search by image url
const IMAGE_SEARCH = {
    google: (u) => `https://lens.google.com/uploadbyurl?url=${encodeURIComponent(u)}`,
    bing: (u) => `https://www.bing.com/images/search?view=detailv2&iss=sbi&q=imgurl:${encodeURIComponent(u)}`,
};

const isWebUrl = (url) => /^https?:/i.test(url || '');

// runs in the page. the media under the point, else with that url, else playing, else the only one
// checks everything under the point, players put buttons over the video
const FIND_MEDIA = `(a) => {
    const all = [...document.querySelectorAll(a.kind)];
    return document.elementsFromPoint(a.x, a.y).map((el) => el.closest(a.kind)).find(Boolean)
        || (a.src && all.find((m) => m.currentSrc === a.src || m.src === a.src))
        || all.find((m) => !m.paused) || (all.length === 1 ? all[0] : null);
}`;

class TabContextMenu {
    tab; // tab the menu was opened on
    tabs;
    contextTemplate;
    constructor(tab, params, tabs) {
        this.tab = tab;
        this.tabs = tabs;
        this.contextTemplate = [];
        this.addSpellcheckItems(params);
        this.addLinkItems(params);
        this.addImageItems(params);
        this.addMediaItems(params);
        this.addSelectionItems(params);
        this.addEditableItems(params);
        // only for the page itself, Back or Print has nothing to do with a link or image
        const onSomething = !!(params.linkURL || params.isEditable || params.misspelledWord
            || (params.srcURL && params.mediaType === 'image')
            || params.mediaType === 'video' || params.mediaType === 'audio'
            || this.hasHighlightedText(params));
        if (!onSomething)
            this.addPageItems(params);
        this.addExtensionItems(params);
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
    // the native menu uses the role, ours only calls click(), so set both
    // Electron ignores click if there's a role
    edit(id, enabled) {
        const wc = this.tab.webContents;
        return {
            ...textRow(id), role: id, enabled: enabled !== false,
            click: () => { try { wc[id](); } catch (e) { log.debug('tab-context-menu', id, e); } },
        };
    }
    // `onGlance` is used in a glance, the command would act on the tab behind it
    command(id, onGlance) {
        const tab = this.tabIndex();
        return tab === null
            ? { ...commands.menuItem(id, { surface: 'pageMenu' }), ...onGlance }
            : commands.menuItem(id, { tabs: this.tabs, tab, surface: 'pageMenu' });
    }
    hasHighlightedText(params) {
        return typeof params.selectionText === 'string' && params.selectionText.trim().length > 0;
    }
    // not mailto:, tel: or javascript:. file:// and our own pages only from their own kind
    opensInTab(url) {
        return isWebUrl(url) || (/^(file|chrome-extension|northstar):/i.test(url || '')
            && !isWebUrl(this.tab.webContents.getURL?.()));
    }
    // behind this page, same privacy and logins
    openInNewTab(url) {
        return this.tabs.openFromPage(this.tab, url);
    }
    openInWindow(url, makePrivate) {
        const safe = sanitizeUrl(url);
        const windowManager = this.tabs.windowManager;
        if (!windowManager) {
            log.warn('tab-context-menu', 'no window manager; cannot open a window');
            return;
        }
        windowManager.createWindow(1000, 700, { url: safe, private: !!makePrivate });
    }
    // Google if the settings aren't loaded yet
    defaultEngine() {
        try {
            const engines = require('./search-engines');
            const id = this.tabs.persistence?.get('searchEngine') || 'google';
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
        // the tab's own history, not the native goBack()
        const own = wc.navigationHistory;
        this.contextTemplate.push(
            this.command('back', { enabled: !!own?.canGoBack(), click: () => own.goBack() }),
            this.command('forward', { enabled: !!own?.canGoForward(), click: () => own.goForward() }),
            this.command('reload', { click: () => wc.reload() }));
        if (isRealPage) {
            this.sep();
            this.contextTemplate.push(
                this.command('savePage', { click: () => downloadManager.savePage(this.tabs.mainWindow, wc) }),
                this.command('print', { click: () => wc.print() }),
                ...this.readerItem());
            this.sep();
            this.contextTemplate.push({
                label: 'Copy page URL',
                click: () => clipboard.writeText(currentUrl),
            });
        }
    }
    // if the page looks like an article or is already in reader mode
    readerItem() {
        const i = this.tabIndex();
        if (i === null)
            return [];
        const on = this.tabs.tab(i)?.reading;
        if (!on && !this.tab._readerable)
            return [];
        return [this.command('toggleReader')];
    }
    // null in a glance, that isn't a tab
    tabIndex() {
        for (const [i, { view: t }] of this.tabs?.records || [])
            if (t === this.tab) return i;
        return null;
    }
    addExtensionItems(params) {
        const rows = extensions.pageMenuItems(this.tab.webContents, params);
        if (!rows.length)
            return;
        this.sep();
        this.contextTemplate.push(...rows);
    }
    addInspect(params, withSource = true) {
        // our own pages only get devtools with --dev
        const url = this.tab.webContents.getURL?.() || '';
        const internal = !/^https?:/i.test(url);
        if (!internal && withSource) {
            this.sep();
            this.contextTemplate.push(this.command('viewSource', { click: () => this.tabs.openSource(this.tab) }));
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
        // double-click also selects the space after the word
        const shown = params.selectionText.trim().replace(/\s+/g, ' ');
        const truncated = shown.length > 40 ? shown.slice(0, 40).trimEnd() + '…' : shown;
        const engine = this.defaultEngine();
        // fields already have a Copy row
        if (!params.isEditable)
            this.contextTemplate.push(this.edit('copy', params.editFlags.canCopy));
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
            // every space's dictionary, and this session's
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
        // give the page its focus back first, or the emoji picker types into nothing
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
            ...textRow('pasteAsPlainText'),
            enabled: f.canPaste !== false,
            click: () => { try { this.tab.webContents.pasteAndMatchStyle(); } catch (e) { log.debug('tab-context-menu', 'paste plain', e); } },
        }, this.edit('selectAll', true));
    }
    addLinkItems(params) {
        if (!params.linkURL)
            return;
        const url = params.linkURL;
        // private links only open privately. a private tab can't be split
        const isPrivate = !!this.tab.isPrivate;
        const opens = this.opensInTab(url);
        this.contextTemplate.push(...(opens ? [{
            label: 'Open link in new tab',
            click: () => this.openInNewTab(url),
        }] : []), ...(isWebUrl(url) ? [{
            label: 'Glance at link',
            click: () => this.tabs.openGlance(sanitizeUrl(url)),
        }] : []), ...(opens && !isPrivate && this.tabIndex() !== null ? [{
            label: 'Open link beside this page',
            click: () => this.tabs.splitWithActive(this.openInNewTab(url)),
        }] : []), ...(opens && !isPrivate ? [{
            // a window of ours, not the default browser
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
        }] : []), ...(isWebUrl(url) ? [{
            // same params privacy.js strips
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
                    // bookmarks are per space, so use this window's store
                    const windowManager = this.tabs.windowManager;
                    const store = windowManager?.bookmarksFor(this.tabs.spaceId || '1');
                    if (!store)
                        return;
                    const url = sanitizeUrl(params.linkURL);
                    await store.add(url, params.linkText || url, String(this.tabs.spaceId || '1'));
                    this.tabs.mainWindow.webContents.send('bookmarks-changed');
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
        // only if the default engine can do it, don't send the picture to one the user didn't pick
        const engine = this.defaultEngine();
        const byImage = IMAGE_SEARCH[engine.id];
        if (byImage && /^https?:/i.test(params.srcURL)) {
            this.contextTemplate.push({
                label: `Search ${engine.name} for this image`,
                click: () => this.openInNewTab(byImage(params.srcURL)),
            });
        }
    }
    // finds the frame that was clicked, and where in it
    // the click is in screen px, which differ from page px if it's zoomed
    // an embedded video is in its own frame the page can't reach, so go down frame by frame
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
    // runs `body` in the page with `m` = the clicked media
    // as a user gesture, picture-in-picture needs one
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
    // draws it on a canvas, a video from another site blocks that so take a screenshot instead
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
            const r = await dialog.showSaveDialog(this.tabs.mainWindow, {
                defaultPath: path.join(app.getPath('downloads'), name),
                filters: [{ name: 'PNG image', extensions: ['png'] }],
            });
            if (!r.canceled && r.filePath)
                await require('fs').promises.writeFile(r.filePath, img.toPNG());
        }
        catch (e) { log.warn('tab-context-menu', 'save frame failed', e); }
    }
    addMediaItems(params) {
        // a stream has no url, but everything that doesn't need one still works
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