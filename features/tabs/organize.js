// spaces, folders, and the user's own names and icons for tabs
// all spaces' tabs stay in the window, only the active space's are shown
'use strict';
const log = require('../log');
const tabRecord = require('./tab-record');
const { enterSpace } = require('../tab-move');

module.exports = {
    tabsInSpace(id) {
        const key = String(id);
        return this.tabOrder.filter(i => this.records.has(i) && (this.tab(i)?.workspace || '1') === key);
    },
    foldersForSpace(id) {
        const key = String(id);
        return this.folders.filter(f => String(f.workspace) === key);
    },
    // `id` and everything inside it
    folderTree(id) {
        const inside = this.folders.filter(f => f.parent === id && f.id !== id);
        return [id, ...inside.flatMap(f => this.folderTree(f.id))];
    },
    // [tab index, folder id] pairs, `ids` is a Set
    folderAssignments(ids) {
        return [...this.records].filter(([, r]) => ids.has(r.folder)).map(([idx, r]) => [idx, r.folder]);
    },
    broadcastFolders() {
        try {
            const space = this.spaceId;
            const folders = this.foldersForSpace(space).map(f => ({ ...f }));
            const ids = new Set(folders.map(f => f.id));
            this.mainWindow.webContents.send('folders-changed', { folders, assignments: this.folderAssignments(ids) });
        }
        catch (e) { log.debug('organize', 'broadcastFolders', e); }
    },
    _folderDepth(id) {
        let d = 0, cur = this.folders.find(f => f.id === id);
        while (cur?.parent && d < 10) { cur = this.folders.find(f => f.id === cur.parent); d++; }
        return d;
    },
    createFolder(name, space, parent) {
        const id = 'f' + (this._folderSeq++);
        let parentId = parent ? String(parent) : null;
        // too deep, so put it at the root
        if (parentId && this._folderDepth(parentId) >= 4)
            parentId = null;
        this.folders.push({ id, name: (name || 'New Folder').slice(0, 40), collapsed: false, workspace: String(space || this.spaceId), ...(parentId ? { parent: parentId } : {}) });
        this.broadcastFolders();
        this.saveStateDebounced?.();
        return id;
    },
    renameFolder(id, name) {
        const f = this.folders.find(x => x.id === id);
        if (f && typeof name === 'string' && name.trim()) { f.name = name.trim().slice(0, 40); this.broadcastFolders(); this.saveStateDebounced?.(); }
    },
    setFolderIcon(id, icon) {
        const f = this.folders.find(x => x.id === id);
        if (f) { f.icon = (icon || '').slice(0, 8) || null; this.broadcastFolders(); this.saveStateDebounced?.(); }
    },
    toggleFolder(id, collapsed) {
        const f = this.folders.find(x => x.id === id);
        if (f) { f.collapsed = (collapsed == null) ? !f.collapsed : !!collapsed; this.broadcastFolders(); this.saveStateDebounced?.(); }
    },
    // blank goes back to the page's title
    setTabLabel(index, label) {
        const i = Number(index);
        const tab = this.tab(i)?.view;
        if (!tab)
            return;
        const clean = (label || '').trim().slice(0, 60);
        this.updateTab(i, { label: clean || null });
        this.sendTabUpdate(i, tab, this.tab(i)?.url || '', clean || tab.lazyTitle);
        this.saveStateDebounced?.();
    },
    // blank goes back to the favicon
    setTabIcon(index, icon) {
        const i = Number(index);
        if (!this.records.has(i))
            return;
        const clean = (icon || '').trim().slice(0, 8);
        this.updateTab(i, { icon: clean || null });
        try { this.mainWindow.webContents.send('tab-icon-changed', { index: i, icon: clean || null }); }
        catch (e) { log.debug('organize', 'clean', e); }
        this.saveStateDebounced?.();
    },
    // blank = the current page
    setPinnedHome(index, url) {
        const i = Number(index);
        if (!this.tab(i)?.pinned)
            return false;
        const clean = (url || '').trim();
        this.updateTab(i, { home: clean || this.tab(i)?.url || 'newtab' });
        this.saveStateDebounced?.();
        return true;
    },
    resetPinnedTab(index) {
        const i = Number(index);
        const home = this.tab(i)?.home;
        if (!home || !this.records.has(i))
            return false;
        this.loadUrl(i, home);
        return true;
    },
    // the x on a pinned tab: unloads the page and goes back to its home, but keeps the tab
    closePinnedPage(index) {
        const i = Number(index);
        if (!this.tab(i)?.pinned || !this.records.has(i))
            return false;
        if (i === this.activeTabIndex) {
            const next = this._lastUsedTabInSpace(i);
            if (next != null && next !== i && this.records.has(next))
                this.showTab(next);
            else
                this.openNewTabPage();
        }
        const home = this.tab(i)?.home;
        if (home && /^https?:/i.test(home))
            this.updateTab(i, { url: home });
        // so it isn't the next tab to go to when you close another one
        this.updateTab(i, { scroll: 0, lastActive: 0 });
        return this.unloadTab(i);
    },
    unloadTab(index) {
        const i = Number(index);
        const tab = this.tab(i)?.view;
        const url = this.tab(i)?.url;
        // the active tab, or the other half of the split
        const shown = i === this.activeTabIndex
            || (this.splitPair?.includes(i) && this.splitPair.includes(this.activeTabIndex));
        if (!tab || shown || !url || url === 'newtab')
            return false;
        if (tab.lazyLoaded === false)
            return false; // unloaded already
        // loading a blank page loses it
        const keep = this.tab(i)?.label || this.computeDisplayTitleFor(i) || tab.lazyTitle || 'New Tab';
        // the listeners would store about:blank as its url, so ignore them until that's done
        // and then put the url and title back
        tab._unloading = true;
        tab._restoreScroll = 'wake'; // scroll back down when it loads again
        try {
            tab.webContents.stop();
            tab.webContents.loadURL('about:blank');
        }
        catch (e) { log.debug('organize', 'unloadTab', e); }
        tab.lazyLoaded = false;
        tab.lazyTitle = keep;
        let restored = false;
        const restore = () => {
            if (restored) return;
            restored = true;
            tab._unloading = false;
            this.updateTab(i, { url });
            tab.lazyTitle = keep;
            this.sendTabUpdate(i, tab, url, keep);
            // has to be after the blank page, loading it clears the mark
            try { this.mainWindow.webContents.send('tab-slept', { index: i }); }
            catch (e) { log.debug('organize', 'tab-slept', e); }
        };
        try { tab.webContents.once('did-finish-load', restore); }
        catch (e) { log.debug('organize', 'restore', e); }
        setTimeout(restore, 900); // in case the blank page never reports back
        return true;
    },
    unloadSpace(space) {
        let n = 0;
        for (const idx of this.tabsInSpace(space || this.spaceId))
            if (this.unloadTab(idx)) n++;
        return n;
    },
    reorderFolders(ids) {
        const space = String(this.spaceId);
        const wanted = (ids || []).map(String);
        const mine = this.folders.filter(f => String(f.workspace) === space);
        const byId = new Map(mine.map(f => [f.id, f]));
        const ordered = wanted.map(id => byId.get(id)).filter(Boolean);
        if (ordered.length !== mine.length) return; // out of date, ignore
        let i = 0;
        this.folders = this.folders.map(f => String(f.workspace) === space ? ordered[i++] : f);
        this.broadcastFolders();
        this.saveStateDebounced?.();
    },
    // null = move to the root
    // ignored if it would end up inside itself, in another space or too deep
    reparentFolder(id, parent) {
        const f = this.folders.find(x => x.id === id);
        if (!f) return;
        const parentId = parent ? String(parent) : null;
        if (parentId === id) return;
        if (!parentId) {
            if (f.parent) { delete f.parent; this.broadcastFolders(); this.saveStateDebounced?.(); }
            return;
        }
        const p = this.folders.find(x => x.id === parentId);
        if (!p || String(p.workspace) !== String(f.workspace)) return;
        // going up from the parent, if we find `id` it's a loop
        for (let cur = p, d = 0; cur && d < 20; d++) {
            if (cur.id === id) return;
            cur = cur.parent ? this.folders.find(x => x.id === cur.parent) : null;
        }
        if (this._folderDepth(parentId) >= 4) return;
        f.parent = parentId;
        this.broadcastFolders();
        this.saveStateDebounced?.();
    },
    // with its tabs and subfolders
    moveFolderToSpace(id, spaceId) {
        const f = this.folders.find(x => x.id === id);
        if (!f) return;
        const space = String(spaceId);
        if (space === String(f.workspace)) return;
        const tree = new Set(this.folderTree(id));
        for (const x of this.folders)
            if (tree.has(x.id)) x.workspace = space;
        delete f.parent; // its old parent stays behind
        const moved = [];
        for (const [idx, record] of this.records) {
            if (!tree.has(record.folder)) continue;
            record.workspace = space;
            moved.push(idx);
        }
        if (moved.length) {
            try { this.mainWindow.webContents.send('tabs-workspace-changed', { indices: moved, workspace: space }); }
            catch (e) { log.debug('organize', 'moveFolderToSpace', e); }
            // don't keep showing a tab that isn't in this space anymore
            if (moved.includes(this.activeTabIndex)) {
                const stay = this.tabsInSpace(this.spaceId)[0];
                if (stay !== undefined) this.showTab(stay);
                else this.openNewTabPage();
            }
        }
        this.broadcastFolders();
        this.saveStateDebounced?.();
    },
    deleteFolder(id) {
        // the tabs stay
        for (const record of this.records.values()) if (record.folder === id) record.folder = null;
        // so subfolders don't point to a folder that's gone
        const gone = this.folders.find(f => f.id === id);
        for (const f of this.folders)
            if (f.parent === id) {
                if (gone?.parent) f.parent = gone.parent;
                else delete f.parent;
            }
        this.folders = this.folders.filter(f => f.id !== id);
        this.broadcastFolders();
        this.saveStateDebounced?.();
    },
    // the newest, or `entry`. switches to the tab's space first
    // null if nothing opened, or if the space is locked and still asking
    reopenClosedTab(entry = null) {
        const stack = this.closedTabHistory;
        const last = entry || stack.at(-1);
        // not in the list anymore = open already
        if (!last || !stack.includes(last) || !last.url || last.url === 'newtab')
            return null;
        const windowRecord = this.getWindowRecord();
        const visit = windowRecord ? enterSpace(this.windowManager, windowRecord, last.workspace, () => this.reopenClosedTab(last)) : {};
        if (!visit)
            return null; // it's asking, and comes back here if it gets unlocked
        stack.splice(stack.lastIndexOf(last), 1);
        // after the tab it used to follow, if that's still there. -1 = it was the first
        const inSpace = new Set(this.tabsInSpace(this.spaceId));
        const after = last.after === -1 ? -1
            : (last.after != null && inSpace.has(last.after) ? last.after : null);
        const i = tabRecord.open(this, last, { as: 'reopen', after });
        visit.done?.();
        return i;
    },
    async bookmarkAllTabs() {
        const items = [];
        for (const i of this.tabsInSpace(this.spaceId)) {
            const url = this.tab(i)?.url;
            if (!/^https?:/i.test(url || '') || this.tab(i)?.private)
                continue;
            let title = url;
            try { title = this.tab(i)?.view?.webContents?.getTitle() || url; }
            catch (e) { log.debug('organize', 'bookmark all title', e); }
            items.push({ url, title });
        }
        if (!items.length)
            return null;
        const windowManager = this.windowManager;
        const store = windowManager?.bookmarksFor(this.spaceId || '1');
        if (!store)
            return null;
        const name = 'Tabs ' + new Date().toLocaleDateString();
        const id = await store.addFolderOfLinks(name, items);
        // extensions hear about it too
        for (const wc of require('electron').webContents.getAllWebContents()) {
            try { wc.send('bookmarks-changed'); }
            catch (e) { log.debug('organize', 'bookmark all broadcast', e); }
        }
        try { require('../ext-events').bookmarksChanged(); }
        catch (e) { log.debug('organize', 'bookmark all ext events', e); }
        return id;
    },
    // not pinned tabs or Essentials
    otherTabs(index) {
        return this.tabsInSpace(this.spaceId)
            .filter(i => i !== index && !this.tab(i)?.pinned && this.essentialKeyOfTab(i) == null);
    },
    toggleCompact() {
        if (this._peek)
            this.endSidebarPeek('compact toggled', { relayout: false });
        this.sidebarCompact = !this.sidebarCompact;
        this.resizeAllTabs();
        try { this.mainWindow.webContents.send('sidebar-compact-changed', this.sidebarCompact); } catch (e) { log.debug('organize', 'toggleCompact', e); }
    },
    setTabFolder(index, folderId) {
        if (!this.records.has(index)) return;
        const known = folderId && this.folders.some(f => f.id === folderId);
        this.updateTab(index, { folder: known ? folderId : null });
        this.broadcastFolders();
        this.saveStateDebounced?.();
    },
    // call it after spaceId has changed
    applySpace() {
        const mine = this.tabsInSpace(this.spaceId);
        if (!mine.length) {
            // hide everything first, or the last space's tab stays on screen
            this.records.forEach(({ view: tab }) => { try { tab.setVisible(false); } catch (e) { log.debug('organize', 'applySpace hide', e); } });
            this.activeTabIndex = -1;
            try { this.mainWindow.webContents.send('tab-switched', { index: -1 }); }
            catch (e) { log.debug('organize', 'applySpace', e); }
            try {
                if (this.openInternalPage('home') != null)
                    return;
            }
            catch (e) { log.warn('organize', 'applySpace new-tab page', e); }
            // all its tabs are hidden, so nothing has the focus
            this._focusChromeWhenEmpty();
            return;
        }
        let target = mine.includes(this.activeTabIndex) ? this.activeTabIndex : null;
        if (target == null)
            target = mine.reduce((a, b) => ((this.tab(b)?.lastActive || 0) > (this.tab(a)?.lastActive || 0) ? b : a), mine[0]);
        this.showTab(target);
        this.broadcastFolders();
    },
};
