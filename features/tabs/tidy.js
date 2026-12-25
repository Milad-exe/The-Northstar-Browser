'use strict';
/**
 * Tidy: what could be cleared up in this space's tabs, and doing it.
 *
 *  - duplicates — the same page open twice (and spare empty tabs). The copy you
 *                 used last stays.
 *  - idle       — not looked at for a day. They go on the shelf
 *                 (features/tab-shelf.js), where tab search finds them.
 *  - sites      — loose tabs of a site you have several pages of open, put in a
 *                 folder named for it.
 *
 * Every run can be undone until the next one: tabs come back in their place and
 * folder, with their history, unloaded until you visit them.
 *
 * A COLLABORATOR (see features/tabs/sleep.js). Which tabs may be closed is the
 * archiver's rule (TabArchiver.closable): never a pinned, playing, split,
 * private or half-filled one.
 */
const log = require('../log');

const IDLE_MS = 24 * 3600_000;
const GROUP_MIN = 3; // pages of one site before a folder is worth it
const isBlank = (u) => !u || u === 'newtab' || u === 'home';
const isWeb = (u) => /^https?:/i.test(u || '');
const siteOf = (url) => {
    try { return new URL(url).hostname.replace(/^www\./, ''); }
    catch { return ''; }
};

class TabTidier {
    constructor(tabs, shelf = require('../tab-shelf')) {
        this.tabs = tabs;
        this.shelf = shelf;
        this.seen = new Map(); // restored tab → when it was last looked at, in an earlier run
        this.last = null;      // how to undo the last run
    }

    /** When tab `i` was last looked at. A restored tab you haven't opened yet
     *  keeps the time it was saved with, not the moment it was restored. */
    seenAt(i) {
        return this.seen.get(i) ?? this.tabs.tabLastActive.get(i) ?? null;
    }

    /** This space's tabs in strip order, without Essentials or private tabs. */
    _rows() {
        const t = this.tabs;
        if (t.isPrivateWindow)
            return [];
        return t.tabsInWorkspace(t.profileId).filter(i => !t.privateTabs.has(i)
            && !t.tabSearchFrom?.has(i) && t.essentialKeyOfTab(i) == null);
    }

    _blankClosable(i) {
        const t = this.tabs;
        return i !== t.activeTabIndex && !t.pinnedTabs.has(i) && !t.splitPair?.includes(i);
    }

    plan(now = Date.now()) {
        const t = this.tabs;
        const rows = this._rows();
        const url = (i) => t.tabUrls.get(i) || '';
        const canClose = (i) => (isBlank(url(i)) ? this._blankClosable(i) : t.archiver.closable(i, now));

        const same = new Map();
        for (const i of rows) {
            if (!isBlank(url(i)) && !isWeb(url(i))) continue;
            const key = isBlank(url(i)) ? '' : `${t.tabContainers.get(i) || ''}|${url(i)}`;
            same.set(key, [...(same.get(key) || []), i]);
        }
        const duplicates = [];
        for (const group of same.values()) {
            if (group.length < 2) continue;
            const spare = group.filter(canClose);
            if (spare.length === group.length) { // all could go: keep the one used last
                const keep = spare.reduce((a, b) => ((this.seenAt(b) || 0) > (this.seenAt(a) || 0) ? b : a));
                spare.splice(spare.indexOf(keep), 1);
            }
            duplicates.push(...spare);
        }

        const gone = new Set(duplicates);
        const idle = rows.filter(i => !gone.has(i) && isWeb(url(i))
            && this.seenAt(i) != null && this.seenAt(i) <= now - IDLE_MS && t.archiver.closable(i, now));

        const loose = rows.filter(i => isWeb(url(i)) && !t.pinnedTabs.has(i) && !t.tabFolders.has(i));
        const bySite = new Map();
        for (const i of loose) bySite.set(siteOf(url(i)), [...(bySite.get(siteOf(url(i))) || []), i]);
        const folderOf = (name) => t.foldersForWorkspace(t.profileId).find(f => !f.parent && f.name === name) || null;
        let sites = [...bySite].filter(([name, list]) => name
            && (folderOf(name) || new Set(list.map(url)).size >= GROUP_MIN))
            .map(([name, tabs]) => ({ name, tabs, folder: folderOf(name)?.id || null }));
        // One folder around every tab there is sorts nothing.
        if (sites.length === 1 && !sites[0].folder && sites[0].tabs.length === loose.length)
            sites = [];

        return { count: rows.length, duplicates, idle, sites };
    }

    /** The plan as numbers, for the chrome. */
    summary() {
        const p = this.plan();
        return { count: p.count, duplicates: p.duplicates.length, idle: p.idle.length,
            sites: p.sites.reduce((n, s) => n + s.tabs.length, 0) };
    }

    /** Do one part of the plan. Returns how many tabs it touched. */
    run(kind) {
        const p = this.plan();
        const undo = { space: this.tabs.profileId, closed: [], folders: [], moved: [], order: [...this.tabs.tabOrder] };
        if (kind === 'sites') this._group(p.sites, undo);
        else if (kind === 'duplicates' || kind === 'idle') this._close(p[kind], kind === 'idle', undo);
        const n = undo.closed.length + undo.moved.length;
        if (n) this.last = undo;
        return n;
    }

    _group(sites, undo) {
        const t = this.tabs;
        for (const s of sites) {
            let id = s.folder;
            if (!id) {
                id = t.createFolder(s.name, t.profileId);
                undo.folders.push(id);
            }
            for (const i of s.tabs) {
                t.setTabFolder(i, id);
                undo.moved.push({ i, to: id });
            }
        }
    }

    _close(list, toShelf, undo) {
        const t = this.tabs;
        for (const i of list) {
            const tab = t.tabMap.get(i);
            const url = t.tabUrls.get(i) || 'home';
            const title = t.computeDisplayTitleFor(i) || tab.lazyTitle || '';
            const entry = toShelf ? this.shelf.archive({ url, title, space: t.profileId }) : null;
            if (toShelf && !entry) continue;
            const was = {
                i, url, title, shelf: entry?.id || null, seen: this.seenAt(i),
                folder: t.tabFolders.get(i) || null, container: t.tabContainers.get(i) || null,
                label: t.tabLabels.get(i) || null, icon: t.tabIcons.get(i) || null,
            };
            const top = t.closedTabHistory.at(-1);
            try { t.removeTab(i); }
            catch (e) {
                log.warn('tidy', 'close', e);
                if (entry) this.shelf.take(entry.id); // still open: don't list it twice
                continue;
            }
            // Its "reopen closed tab" record carries its history and scroll.
            const record = t.closedTabHistory.at(-1);
            was.record = record !== top ? record : null;
            undo.closed.push(was);
        }
    }

    /** Put the last run back. Returns the strip order to draw, or null. */
    undo() {
        const u = this.last;
        const t = this.tabs;
        this.last = null;
        if (!u)
            return null;
        for (const m of u.moved)
            if (t.tabMap.has(m.i) && t.tabFolders.get(m.i) === m.to) t.setTabFolder(m.i, null);
        for (const id of u.folders)
            if (![...t.tabFolders.values()].includes(id)) t.deleteFolder(id);

        const back = new Map(); // closed index → its new one
        for (const c of u.closed) {
            const i = t.createLazyTab(c.url, c.title, false, false, false, false, c.container, u.space);
            back.set(c.i, i);
            const h = c.record?.history;
            if (h?.entries?.length) t.navigationHistory.restoreTab(i, h.entries, h.at);
            if (c.record?.scroll > 0) t.tabScroll.set(i, c.record.scroll);
            if (c.folder && t.folders.some(f => f.id === c.folder)) t.tabFolders.set(i, c.folder);
            if (c.label) t.setTabLabel(i, c.label);
            if (c.icon) t.setTabIcon(i, c.icon);
            if (c.seen != null) this.seen.set(i, c.seen);
            if (c.shelf) this.shelf.take(c.shelf);
            const at = c.record ? t.closedTabHistory.indexOf(c.record) : -1;
            if (at >= 0) t.closedTabHistory.splice(at, 1);
        }
        // The old order with each tab under its new number; tabs opened since
        // keep to the end, where they were added.
        const order = u.order.map(i => back.get(i) ?? i).filter(i => t.tabMap.has(i));
        t.tabOrder = [...order, ...t.tabOrder.filter(i => !order.includes(i))];
        t.broadcastFolders();
        t.saveStateDebounced();
        return [...t.tabOrder];
    }
}

module.exports = { TabTidier, IDLE_MS };
