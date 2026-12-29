const log = require('./log');
const i18n = require('./i18n');
const commands = require('./commands');
class WindowContextMenu {
    window; // BrowserWindow the menu belongs to
    windowManager;
    contextTemplate; // Electron MenuItem template being built
    constructor(window, params, windowManager) {
        this.window = window;
        this.windowManager = windowManager;
        this.contextTemplate = [];
        this.addSelectionItems(params);
        this.addEditableItems(params);
        this.addTabBarItems(params);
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
    /* An editing row: `role` for a native menu, click() for the app's overlay
       menu, which never runs a role (so these rows used to do nothing). */
    edit(label, role, enabled) {
        const wc = this.window.webContents;
        return {
            label, role, enabled: enabled !== false,
            click: () => { try { wc[role](); } catch (e) { log.debug('window-context-menu', role, e); } },
        };
    }
    /* "Paste and go to <address>" / "Paste and search for “text”": put the
       clipboard in the address bar and submit it, as the omnibox's own Enter
       would. Absent when the clipboard has no text. */
    pasteAndGo() {
        let text = '';
        try { text = require('electron').clipboard.readText().trim(); }
        catch (e) { log.debug('window-context-menu', 'clipboard', e); }
        if (!text)
            return [];
        const oneLine = text.replace(/\s+/g, ' ');
        // A scheme, a dotted host name, an IPv4 address or host:port.
        const looksLikeUrl = !/\s/.test(text) && (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)
            || /^[^\s/]+\.[a-z]{2,}(\/|$|:)/i.test(text)
            || /^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/|$)/.test(text)
            || /^[a-z0-9-]+:\d+(\/|$)/i.test(text)
            || /^localhost(:|\/|$)/i.test(text));
        const show = oneLine.length > 40 ? oneLine.slice(0, 40) + '…' : oneLine;
        const wc = this.window.webContents;
        return [{
            label: looksLikeUrl ? `Paste and go to ${show}` : `Paste and search for “${show}”`,
            click: () => {
                try { wc.send('omnibox:paste-and-go', oneLine); }
                catch (e) { log.debug('window-context-menu', 'paste and go', e); }
            },
        }];
    }
    getWindowRecord() {
        return this.windowManager.getWindowByWebContents(this.window.webContents);
    }
    addSelectionItems(params) {
        if (!params.selectionText)
            return;
        // Skip in editable fields — Cut/Copy/Paste from addEditableItems covers it
        if (params.isEditable)
            return;
        const windowRecord = this.getWindowRecord();
        // The engine the address bar uses (as the page menu does) — this said
        // Google and went to Google whatever the default was.
        const engines = require('./search-engines');
        let engine = null;
        try { engine = engines.byId(windowRecord?.tabs?.persistence?.get('searchEngine') || 'google'); }
        catch (e) { log.debug('window-context-menu', 'engine', e); }
        engine = engine || engines.byId('google');
        const text = params.selectionText;
        this.contextTemplate.push({
            ...this.edit('Copy', 'copy', params.editFlags.canCopy),
        }, {
            label: `Search ${engine.name} for “${text.slice(0, 40)}${text.length > 40 ? '…' : ''}”`,
            click: () => {
                if (!windowRecord)
                    return;
                const newIndex = windowRecord.tabs.createTab(windowRecord.tabs.activeTabIndex, true);
                windowRecord.tabs.loadUrl(newIndex, engines.buildUrl(engine, text));
            },
        });
    }
    addEditableItems(params) {
        if (!params.isEditable)
            return;
        this.sep();
        const f = params.editFlags || {};
        const omnibox = params.targetElementId === 'searchBar';
        this.contextTemplate.push(this.edit('Undo', 'undo', f.canUndo), this.edit('Redo', 'redo', f.canRedo), { type: 'separator' }, this.edit('Cut', 'cut', f.canCut), this.edit('Copy', 'copy', f.canCopy), this.edit('Paste', 'paste', f.canPaste));
        if (omnibox)
            this.contextTemplate.push(...this.pasteAndGo(), this.edit('Delete', 'delete', f.canDelete));
        this.contextTemplate.push({ type: 'separator' }, this.edit('Select all', 'selectAll', true));
        if (omnibox) {
            this.contextTemplate.push({ type: 'separator' }, {
                label: 'Manage search engines',
                click: () => { try { this.getWindowRecord()?.tabs?.shortcuts?.openPage('settings', 'general'); } catch (e) { log.debug('window-context-menu', 'search engines', e); } },
            });
        }
    }
    /* "Reopen closed tab" and a "Recently closed" submenu with every closed tab
       and window (features/recently-closed.js). Shown only when there is
       something to bring back. */
    addRecentlyClosed(windowRecord) {
        const rc = require('./recently-closed');
        const tpl = rc.template(windowRecord, this.windowManager || windowRecord.tabs?.windowManager);
        const [reopen, , ...list] = tpl;
        if (!reopen.enabled && !rc.entries(windowRecord).length)
            return;
        this.contextTemplate.push(reopen);
        if (list.length && list[0].enabled !== false)
            this.contextTemplate.push({ label: i18n.t('closed.title'), submenu: list });
    }
    addTabBarItems(params) {
        // The tab bar's own background. A tab has its own menu (renderer.js).
        if (params.isTabButton)
            return;
        if (params.targetElementId !== 'tab-bar' && params.targetAreaIsTabBar !== true)
            return;
        const windowRecord = this.getWindowRecord();
        if (!windowRecord)
            return;
        this.sep();
        this.contextTemplate.push(commands.menuItem('newTab', { tabs: windowRecord.tabs }));
        this.addRecentlyClosed(windowRecord);
    }
}

module.exports = WindowContextMenu;