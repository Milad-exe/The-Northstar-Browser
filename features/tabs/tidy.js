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
const tabRecord = require('./tab-record');

const IDLE_MS = 24 * 3600_000;
const GROUP_MIN = 3; // pages of one site before a folder is worth it
const isBlank = (u) => !u || u === 'newtab' || u === 'home';
const isWebUrl = (u) => /^https?:/i.test(u || '');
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
        return this.seen.get(i) ?? this.tabs.tab(i)?.lastActive ?? null;
    }

    /** This space's tabs in strip order, without Essentials or private tabs. */
    _rows() {
        const tabs = this.tabs;
        if (tabs.isPrivateWindow)
            return [];
        return tabs.tabsInSpace(tabs.spaceId).filter(i => !tabs.tab(i)?.private
            && tabs.tab(i)?.searchFrom == null && tabs.essentialKeyOfTab(i) == null);
    }

    _blankClosable(i) {
        const tabs = this.tabs;
        return i !== tabs.activeTabIndex && !tabs.tab(i)?.pinned && !tabs.splitPair?.includes(i);
    }

    plan(now = Date.now()) {
        const tabs = this.tabs;
        const rows = this._rows();
        const url = (i) => tabs.tab(i)?.url || '';
        const canClose = (i) => (isBlank(url(i)) ? this._blankClosable(i) : tabs.archiver.isClosable(i, now));

        const same = new Map();
        for (const i of rows) {
            if (!isBlank(url(i)) && !isWebUrl(url(i))) continue;
            const key = isBlank(url(i)) ? '' : `${tabs.tab(i)?.container || ''}|${url(i)}`;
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
        const idle = rows.filter(i => !gone.has(i) && isWebUrl(url(i))
            && this.seenAt(i) != null && this.seenAt(i) <= now - IDLE_MS && tabs.archiver.isClosable(i, now));

        const loose = rows.filter(i => isWebUrl(url(i)) && !tabs.tab(i)?.pinned && !tabs.tab(i)?.folder);
        const bySite = new Map();
        for (const i of loose) bySite.set(siteOf(url(i)), [...(bySite.get(siteOf(url(i))) || []), i]);
        const folderOf = (name) => tabs.foldersForSpace(tabs.spaceId).find(f => !f.parent && f.name === name) || null;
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
        const undo = { space: this.tabs.spaceId, closed: [], folders: [], moved: [], order: [...this.tabs.tabOrder] };
        if (kind === 'sites') this._group(p.sites, undo);
        else if (kind === 'duplicates' || kind === 'idle') this._close(p[kind], kind === 'idle', undo);
        const n = undo.closed.length + undo.moved.length;
        if (n) this.last = undo;
        return n;
    }

    _group(sites, undo) {
        const tabs = this.tabs;
        for (const s of sites) {
            let id = s.folder;
            if (!id) {
                id = tabs.createFolder(s.name, tabs.spaceId);
                undo.folders.push(id);
            }
            for (const i of s.tabs) {
                tabs.setTabFolder(i, id);
                undo.moved.push({ i, to: id });
            }
        }
    }

    _close(list, toShelf, undo) {
        const tabs = this.tabs;
        for (const i of list) {
            const record = tabRecord.capture(tabs, i);
            const entry = toShelf ? this.shelf.archive({ url: record.url, title: record.title, space: tabs.spaceId }) : null;
            if (toShelf && !entry) continue;
            const top = tabs.closedTabHistory.at(-1);
            try { tabs.removeTab(i); }
            catch (e) {
                log.warn('tidy', 'close', e);
                if (entry) this.shelf.take(entry.id); // still open: don't list it twice
                continue;
            }
            // Undo takes it off the "reopen closed tab" list again.
            const closed = tabs.closedTabHistory.at(-1);
            undo.closed.push({ i, record, shelf: entry?.id || null, closed: closed !== top ? closed : null });
        }
    }

    /** Put the last run back. Returns the strip order to draw, or null. */
    undo() {
        const u = this.last;
        const tabs = this.tabs;
        this.last = null;
        if (!u)
            return null;
        for (const m of u.moved)
            if (tabs.records.has(m.i) && tabs.tab(m.i)?.folder === m.to) tabs.setTabFolder(m.i, null);
        for (const id of u.folders)
            if (![...tabs.records.values()].some(r => r.folder === id)) tabs.deleteFolder(id);

        const back = new Map(); // closed index → its new one
        for (const c of u.closed) {
            const i = tabRecord.open(tabs, c.record, { as: 'restore' });
            back.set(c.i, i);
            if (c.shelf) this.shelf.take(c.shelf);
            const at = c.closed ? tabs.closedTabHistory.indexOf(c.closed) : -1;
            if (at >= 0) tabs.closedTabHistory.splice(at, 1);
        }
        // The old order with each tab under its new number; tabs opened since
        // keep to the end, where they were added.
        const order = u.order.map(i => back.get(i) ?? i).filter(i => tabs.records.has(i));
        tabs.tabOrder = [...order, ...tabs.tabOrder.filter(i => !order.includes(i))];
        tabs.broadcastFolders();
        tabs.saveStateDebounced();
        return [...tabs.tabOrder];
    }
}

module.exports = { TabTidier, IDLE_MS };
