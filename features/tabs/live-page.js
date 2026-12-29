'use strict';
// moves a running page to another window w/o reloading it
// releasePage(index): takes it out of this window, returns the page
// adoptPage(page, record, after): makes it a tab here, returns the index
// hooksOf(view): listeners that belong to a window, removed when the page leaves
// on(), once(), ipc(), and onRelease(fn) to clean up
// anything about the page itself goes on the view, so it moves along
// call tab-move.js for this, it checks if the tab may move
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

const hooks = new WeakMap();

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
    // everything except its place in the tab list
    _letGoOfPage(view) {
        if (this.findDialog?.activeTab === view)
            this.findDialog.close(false);
        hooksOf(view).release();
        // Edit > Copy goes to the last focused page, it isn't ours anymore
        const windowRecord = this.getWindowRecord();
        if (windowRecord?.lastEditTarget === view.webContents)
            windowRecord.lastEditTarget = null;
        this.mainWindow.contentView.removeChildView(view);
    },
    // `after`: -1 = front, null = end
    adoptPage(page, record, after = null) {
        const { view } = page;
        const index = this.nextTabIndex++;
        view.setVisible(false); // showTab places it first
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
        // the page already told its old window, it won't say it again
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
