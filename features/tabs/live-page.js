'use strict';
/**
 * Passing a live page from one window to another, without loading it again.
 *
 *   tabs.releasePage(index)               the tab leaves this window, its page
 *                                         running; returns the page
 *   tabs.adoptPage(page, record, after)   the page becomes a tab here, shown;
 *                                         returns the tab's index
 *   hooksOf(view)                         a window's listeners on a page
 *
 * A page is a WebContentsView, and a view can change windows while its page
 * plays on. What ties it to a window is the window's own listeners: each one
 * remembers the Tabs and the tab index it was made for, and left behind it
 * would answer for a tab that is gone. So a listener that uses either is added
 * through hooksOf(view), and releasePage takes them all off again:
 *
 *   on / once(event, fn)   as on the webContents
 *   ipc(channel, fn)       as on webContents.ipc
 *   onRelease(fn)          stop a timer, take down a prompt
 *
 * Anything about the page itself (is it playing, what did it last navigate to)
 * belongs on the view, which travels, never in a listener's closure.
 *
 * Use features/tab-move.js to move a tab: it decides whether it may, and takes
 * the tab's record along. Mixed into Tabs.prototype.
 */
const containers = require('../containers');
const extensions = require('../extensions');
const lifecycle = require('../lifecycle');
const log = require('../log');
const tabRecord = require('./tab-record');

class PageHooks {
    constructor(wc) {
        this.wc = wc;
        this.undo = [];
    }
    _add(target, method, name, fn) {
        target[method](name, fn);
        this.undo.push(() => target.removeListener(name, fn));
    }
    on(event, fn) { this._add(this.wc, 'on', event, fn); }
    once(event, fn) { this._add(this.wc, 'once', event, fn); }
    ipc(channel, fn) { this._add(this.wc.ipc, 'on', channel, fn); }
    onRelease(fn) { this.undo.push(fn); }
    release() {
        for (const undo of this.undo.splice(0)) {
            try { undo(); }
            catch (e) { log.warn('live-page', 'letting go of a page', e); }
        }
    }
}

const hooks = new WeakMap(); // view → PageHooks

function hooksOf(view) {
    if (!hooks.has(view))
        hooks.set(view, new PageHooks(view.webContents));
    return hooks.get(view);
}

const onTabs = {
    releasePage(index) {
        const { view, reading, article, articleUrl } = this.tab(index);
        this.removeTab(index, { closed: false, keepPage: true });
        return { view, reading, article, articleUrl };
    },
    /** This window's hold on `view`, all but its place in the tab list. */
    _letGoOfPage(view) {
        if (this.findDialog?.activeTab === view)
            this.findDialog.close(false);
        hooksOf(view).release();
        // Edit > Copy acts on the page last typed in; that is another window's now.
        const windowRecord = this.getWindowRecord();
        if (windowRecord?.lastEditTarget === view.webContents)
            windowRecord.lastEditTarget = null;
        this.mainWindow.contentView.removeChildView(view);
    },
    /** `after`: the tab it lands after, -1 for the front, null for the end. */
    adoptPage(page, record, after = null) {
        const { view } = page;
        const index = this.nextTabIndex++;
        view.setVisible(false); // until showTab has placed it
        this.mainWindow.contentView.addChildView(view);
        this.raiseFloatingViews();
        tabRecord.add(this, index, view, {
            ...page, url: record.url, workspace: this.spaceId,
            container: record.container || null, private: !!record.private, lastActive: Date.now(),
        });
        const at = after === -1 ? -1 : this.tabOrder.indexOf(after);
        if (after === -1)
            this.tabOrder.unshift(index);
        else if (at !== -1)
            this.tabOrder.splice(at + 1, 0, index);
        else
            this.tabOrder.push(index);
        this.navigationHistory.initializeTab(index, record.url);

        this.setupTabListeners(index, view);
        this._watchTitle(index, view);
        if (view.pageType)
            this._keepInternal(index, view);
        else
            this._watchPageMenu(view);
        if (!record.private && !view.pageType)
            extensions.moveTab(view.webContents, this.mainWindow);

        if (at !== -1)
            this._noteChild(after, index);
        this.mainWindow.webContents.send('tab-created', {
            index,
            title: record.title,
            url: record.url,
            totalTabs: this.records.size,
            afterIndex: after === -1 || at !== -1 ? after : null,
            active: true,
            private: !!record.private,
            container: record.container || null,
            containerColor: record.container ? containers.colorFor(record.container) : null,
            containerMeta: record.container ? containers.getContainer(record.container) : null,
            workspace: this.spaceId,
        });
        this.showTab(index);
        // The page said these things to its old window and will not say them again.
        this.sendMediaIndicators(index, view);
        this.pageTint.resend(index, view);
        if (view._devErrors?.count)
            this._sendDevErrors(index, view._devErrors.count);
        lifecycle.emit('tab-adopted', { tabs: this, index, webContents: view.webContents });
        this.saveStateDebounced();
        return index;
    },
};

module.exports = { hooksOf, onTabs };
