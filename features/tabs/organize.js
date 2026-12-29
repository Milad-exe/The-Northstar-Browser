/**
 * Tabs — workspaces, folders and per-tab metadata (mixed into Tabs.prototype).
 *
 * A workspace IS a profile: the window keeps every workspace's tabs alive in
 * its records and only the active one is shown, so switching swaps the visible set
 * rather than reloading anything. Folders are tab groups WITHIN a workspace.
 * User-set labels/icons override whatever the page reports, and keep doing so
 * as it navigates.
 */
'use strict';
const log = require('../log');
const tabRecord = require('./tab-record');
const { enterSpace } = require('../tab-move');

module.exports = {
    // ── Workspaces (a workspace IS a profile, switched in place) ───────────────
    // The window keeps tabs of every workspace alive in its records; only the active
    // workspace's tabs are shown/counted. Switching swaps the visible set.
    tabsInWorkspace(id) {
        const key = String(id);
        return this.tabOrder.filter(i => this.records.has(i) && (this.tab(i)?.workspace || '1') === key);
    },
    // ── Folders (tab groups within a workspace) ────────────────────────────────
    foldersForWorkspace(id) {
        const key = String(id);
        return this.folders.filter(f => String(f.workspace) === key);
    },
    /** Folder `id` and every folder inside it, however deep. */
    folderTree(id) {
        const inside = this.folders.filter(f => f.parent === id && f.id !== id);
        return [id, ...inside.flatMap(f => this.folderTree(f.id))];
    },
    /** [tabIndex, folderId] of every tab in one of the folders `ids` (a Set). */
    folderAssignments(ids) {
        return [...this.records].filter(([, r]) => ids.has(r.folder)).map(([idx, r]) => [idx, r.folder]);
    },
    broadcastFolders() {
        try {
            const ws = this.profileId;
            const folders = this.foldersForWorkspace(ws).map(f => ({ ...f }));
            const ids = new Set(folders.map(f => f.id));
            this.mainWindow.webContents.send('folders-changed', { folders, assignments: this.folderAssignments(ids) });
        }
        catch (e) { log.debug('organize', 'broadcastFolders', e); }
    },
    // Folders nest up to MAX_FOLDER_DEPTH levels, matching the reference.
    _folderDepth(id) {
        let d = 0, cur = this.folders.find(f => f.id === id);
        while (cur?.parent && d < 10) { cur = this.folders.find(f => f.id === cur.parent); d++; }
        return d;
    },
    createFolder(name, workspace, parent) {
        const id = 'f' + (this._folderSeq++);
        let pid = parent ? String(parent) : null;
        // Refuse to nest past the cap — the folder is created at the root instead.
        if (pid && this._folderDepth(pid) >= 4)
            pid = null;
        this.folders.push({ id, name: (name || 'New Folder').slice(0, 40), collapsed: false, workspace: String(workspace || this.profileId), ...(pid ? { parent: pid } : {}) });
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
    // Reorder folders within the current workspace. `ids` is the new order for
    // this workspace only — folders in other workspaces keep their relative
    // positions, so a reorder here can't disturb them.
    // Rename a tab. Passing a blank label clears the override so the page title
    // takes over again (the reference's "reset" behaviour).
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
    // A pinned icon replaces the favicon and survives navigation; blank resets.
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
    /**
     * Discard a tab's page while keeping its row. Rather than destroying the
     * view (which would disturb bounds/z-order bookkeeping), this reuses the
     * lazy-tab path: blank the contents and clear lazyLoaded, so showTab reloads
     * the stored URL when you come back to it. The active tab is never unloaded.
     */
    // The url a pinned tab returns to. Blank clears it back to the current page.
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
        this.openUrlUserInitiated(i, home);
        return true;
    },
    /* ✕ on a pinned tab: close the PAGE, keep the PIN. The tab goes back to its
       home and unloads, so the row stays where you put it and opens fresh the
       next time you click it (Arc's model). Removing the pin is Unpin, in its
       menu. Closing the tab you are on first moves you to the one you
       used before it, as closing any tab would. */
    closePinnedPage(index) {
        const i = Number(index);
        if (!this.tab(i)?.pinned || !this.records.has(i))
            return false;
        if (i === this.activeTabIndex) {
            const next = this._successorInWorkspace(i);
            if (next != null && next !== i && this.records.has(next))
                this.showTab(next);
            else
                this.openNewTabPage();
        }
        const home = this.tab(i)?.home;
        if (home && /^https?:/i.test(home))
            this.updateTab(i, { url: home });
        // Fresh, so from the top. And the last tab to fall back on: closing the
        // next one must not bring back the page you just closed.
        this.updateTab(i, { scroll: 0, lastActive: 0 });
        return this.unloadTab(i);
    },
    unloadTab(index) {
        const i = Number(index);
        const tab = this.tab(i)?.view;
        const url = this.tab(i)?.url;
        // On screen: the tab you are on, or the other half of its split.
        const shown = i === this.activeTabIndex
            || (this.splitPair?.includes(i) && this.splitPair.includes(this.activeTabIndex));
        if (!tab || shown || !url || url === 'newtab')
            return false;
        if (tab.lazyLoaded === false)
            return false; // already unloaded
        // Capture the title first — blanking the page would otherwise lose it.
        const keep = this.tab(i)?.label || this.computeDisplayTitleFor(i) || tab.lazyTitle || 'New Tab';
        // Blanking navigates, which would drive the normal title/url handlers and
        // leave the row reading "about:blank" with its stored url replaced — so
        // flag it, then put the real url and title back once the blank settles.
        tab._unloading = true;
        tab._restoreScroll = 'wake'; // it opens again where it was (./sleep.js)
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
            // The row shows it is unloaded (dotted ring), like an automatically
            // slept tab (P1-8). After the blank load, which would clear it.
            try { this.mainWindow.webContents.send('tab-slept', { index: i }); }
            catch (e) { log.debug('organize', 'tab-slept', e); }
        };
        try { tab.webContents.once('did-finish-load', restore); }
        catch (e) { log.debug('organize', 'restore', e); }
        setTimeout(restore, 900); // in case the blank load reports nothing
        return true;
    },
    // Unload every tab in a workspace except the active one.
    unloadWorkspace(ws) {
        let n = 0;
        for (const idx of this.tabsInWorkspace(ws || this.profileId))
            if (this.unloadTab(idx)) n++;
        return n;
    },
    reorderFolders(ids) {
        const ws = String(this.profileId);
        const wanted = (ids || []).map(String);
        const mine = this.folders.filter(f => String(f.workspace) === ws);
        const byId = new Map(mine.map(f => [f.id, f]));
        const ordered = wanted.map(id => byId.get(id)).filter(Boolean);
        if (ordered.length !== mine.length) return; // stale list — ignore
        let i = 0;
        this.folders = this.folders.map(f => String(f.workspace) === ws ? ordered[i++] : f);
        this.broadcastFolders();
        this.saveStateDebounced?.();
    },
    // Nest one folder under another (drag-into-folder). `parent` null un-nests to
    // the root. Refuses to make a folder its own descendant (a cycle), to cross
    // workspaces, or to nest past the depth cap — in any of those cases the folder
    // is left where it was.
    reparentFolder(id, parent) {
        const f = this.folders.find(x => x.id === id);
        if (!f) return;
        const pid = parent ? String(parent) : null;
        if (pid === id) return;
        if (!pid) {
            if (f.parent) { delete f.parent; this.broadcastFolders(); this.saveStateDebounced?.(); }
            return;
        }
        const p = this.folders.find(x => x.id === pid);
        if (!p || String(p.workspace) !== String(f.workspace)) return;
        // Walk up from the intended parent: hitting `id` would make a loop.
        for (let cur = p, d = 0; cur && d < 20; d++) {
            if (cur.id === id) return;
            cur = cur.parent ? this.folders.find(x => x.id === cur.parent) : null;
        }
        if (this._folderDepth(pid) >= 4) return;
        f.parent = pid;
        this.broadcastFolders();
        this.saveStateDebounced?.();
    },
    // Move a folder to another workspace, with its tabs and the folders inside
    // it: left behind they would hang from a folder their space doesn't have.
    moveFolderToWorkspace(id, workspace) {
        const f = this.folders.find(x => x.id === id);
        if (!f) return;
        const ws = String(workspace);
        if (ws === String(f.workspace)) return;
        const tree = new Set(this.folderTree(id));
        for (const x of this.folders)
            if (tree.has(x.id)) x.workspace = ws;
        delete f.parent; // the folder it was in stays
        const moved = [];
        for (const [idx, record] of this.records) {
            if (!tree.has(record.folder)) continue;
            record.workspace = ws;
            moved.push(idx);
        }
        if (moved.length) {
            try { this.mainWindow.webContents.send('tabs-workspace-changed', { indices: moved, workspace: ws }); }
            catch (e) { log.debug('organize', 'moveFolderToWorkspace', e); }
            // A moved-away tab must not stay on screen in the old workspace.
            if (moved.includes(this.activeTabIndex)) {
                const stay = this.tabsInWorkspace(this.profileId)[0];
                if (stay !== undefined) this.showTab(stay);
                else this.openNewTabPage();
            }
        }
        this.broadcastFolders();
        this.saveStateDebounced?.();
    },
    deleteFolder(id) {
        // "Unpack": tabs survive, just leave the folder.
        for (const record of this.records.values()) if (record.folder === id) record.folder = null;
        // Children would otherwise point at a folder that no longer exists.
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
    /**
     * Reopen a closed tab — the newest, or `entry` from closedTabHistory — the
     * way it was, in its own space: the window goes there if it is showing
     * another. A locked space asks first; until it is opened the tab stays in
     * the list. Returns the tab's index, or null when nothing opened (yet).
     */
    reopenClosedTab(entry = null) {
        const stack = this.closedTabHistory;
        const last = entry || stack.at(-1);
        // Nothing to reopen means nothing happens — a blank tab is not a
        // reopened one. An entry no longer listed is already open again.
        if (!last || !stack.includes(last) || !last.url || last.url === 'newtab')
            return null;
        const wd = this.getWindowData();
        const visit = wd ? enterSpace(this.windowManager, wd, last.workspace, () => this.reopenClosedTab(last)) : {};
        if (!visit)
            return null; // asking to unlock; comes back here if it opens
        stack.splice(stack.lastIndexOf(last), 1);
        // Back after the tab it sat after, if that is still in this space's
        // strip. -1: it was the space's first tab, so it goes back to the front.
        const inSpace = new Set(this.tabsInWorkspace(this.profileId));
        const after = last.after === -1 ? -1
            : (last.after != null && inSpace.has(last.after) ? last.after : null);
        const i = tabRecord.open(this, last, { as: 'reopen', after });
        visit.done?.();
        return i;
    },
    /** Ctrl+Shift+D: every web tab of this space into a new bookmarks folder
     *  on the bar, the way Chrome's "Bookmark all tabs" does. */
    async bookmarkAllTabs() {
        const items = [];
        for (const i of this.tabsInWorkspace(this.profileId)) {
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
        const wm = this.windowManager;
        const store = wm?.bookmarksFor(this.profileId || '1');
        if (!store)
            return null;
        const name = 'Tabs ' + new Date().toLocaleDateString();
        const id = await store.addFolderOfLinks(name, items);
        // Every surface redraws its bookmarks (the bar, the manager, panels);
        // extensions hear chrome.bookmarks events from the same diff.
        for (const wc of require('electron').webContents.getAllWebContents()) {
            try { wc.send('bookmarks-changed'); }
            catch (e) { log.debug('organize', 'bookmark all broadcast', e); }
        }
        try { require('../ext-events').bookmarksChanged(); }
        catch (e) { log.debug('organize', 'bookmark all ext events', e); }
        return id;
    },
    /** What "close other tabs" closes, seen from tab `index`: the rest of the
     *  space on show, but never a pinned tab or an Essential. */
    otherTabs(index) {
        return this.tabsInWorkspace(this.profileId)
            .filter(i => i !== index && !this.tab(i)?.pinned && this.essentialKeyOfTab(i) == null);
    },
    toggleCompact() {
        // A peek is compact mode's; it goes with it (the relayout is below).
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
    // Focus the active workspace after a switch: show its most-recent tab, or
    // open a fresh one if it has none. (this.profileId already points at it.)
    applyWorkspace() {
        const mine = this.tabsInWorkspace(this.profileId);
        if (!mine.length) {
            /* An empty space shows an EMPTY space. Hide EVERY tab view first —
               otherwise the space you came from keeps its active tab painted over
               the empty one (the "new space brought my current tab with it" bug).
               A window with no tabs is a supported state (CLAUDE.md): empty rail,
               card in the theme's colour. */
            this.records.forEach(({ view: tab }) => { try { tab.setVisible(false); } catch (e) { log.debug('organize', 'applyWorkspace hide', e); } });
            this.activeTabIndex = -1;
            try { this.mainWindow.webContents.send('tab-switched', { index: -1 }); }
            catch (e) { log.debug('organize', 'applyWorkspace', e); }
            // A space with no tab opens on a new-tab page, as a new window does
            // (an empty card had nothing to type into). Same as the native
            // build's switch; the hide above still runs first.
            try {
                if (this.openInternalPage('home') != null)
                    return;
            }
            catch (e) { log.warn('organize', 'applyWorkspace new-tab page', e); }
            // Its tab views are all hidden now, focused one included — without
            // this the keyboard went nowhere and Ctrl+Alt+1–9 stopped working.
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
