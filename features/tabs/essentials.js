'use strict';
// the link between an Essential's tile and its tab
// clicking the tile goes to its tab, clicking it again goes back to its home page
// tiles are the same in every space but each space has its own tab for them
// what a tile is (url, title, icon) is stored in spaces.js
const log = require('../log');
const rules = require('./essential-rules');

// required late so the tests don't need Electron
function stored(spaceId) {
    try { return require('../spaces').essentials(spaceId || '1') || []; }
    catch (e) { log.debug('essentials', 'stored', e); return []; }
}

module.exports = {
    // per space, or a tile could open the tab from another space
    _essentialKey(key) {
        return rules.bindingKey(this.spaceId || '1', key);
    },
    _essentialMap() {
        if (!this.essentialTabs)
            this.essentialTabs = new Map();
        return this.essentialTabs;
    },
    // null if it has none here
    essentialTabIndex(key) {
        const idx = this._essentialMap().get(this._essentialKey(key));
        return (idx != null && this.records.has(idx)) ? idx : null;
    },
    // null if it isn't one
    essentialKeyOfTab(index) {
        for (const [composite, idx] of this._essentialMap())
            if (idx === index)
                return rules.keyOfBinding(composite);
        return null;
    },
    _essentialHomeOfTab(index) {
        if (!this.essentialTabs || !this.essentialTabs.size)
            return null;
        const key = this.essentialKeyOfTab(index);
        if (!key)
            return null;
        const it = stored(this.spaceId).find(e => rules.identity(e.url, e.profile) === key);
        return it ? (it.home || it.url) : null;
    },
    bindEssentialTab(key, index) {
        if (typeof index !== 'number')
            return null;
        this._essentialMap().set(this._essentialKey(key), index);
        this.sendEssentialTabs();
        return index;
    },
    // in every space, or the tab stays hidden with no tile to get to it
    unbindEssential(key) {
        const map = this._essentialMap();
        let hit = false;
        for (const composite of [...map.keys()])
            if (rules.keyOfBinding(composite) === key) { map.delete(composite); hit = true; }
        if (hit)
            this.sendEssentialTabs();
        return hit;
    },
    // a tab that's on this page already, or we'd open it a second time
    // happens after a restore, and when you make a tile from an open tab
    adoptEssentialTab(key, home) {
        if (this.essentialTabIndex(key) != null)
            return this.essentialTabIndex(key);
        const own = rules.urlOfIdentity(key);
        const wanted = new Set([home, own].filter(Boolean));
        const space = String(this.spaceId || '1');
        const taken = new Set(this._essentialMap().values());
        for (const idx of this.tabOrder) {
            if (!this.records.has(idx) || taken.has(idx))
                continue;
            if (String(this.tab(idx)?.workspace || '1') !== space)
                continue;
            if (this.tab(idx)?.private)
                continue;
            if (!wanted.has(this.tab(idx)?.url))
                continue;
            return this.bindEssentialTab(key, idx);
        }
        return null;
    },
    // key: `${url}|${profile ?? ''}`
    // home: page to open
    // container: container id or null
    // returns the tab index
    openEssential(key, home, container = null) {
        const bound = this.essentialTabIndex(key);
        if (bound != null) {
            const alreadyHere = bound === this.activeTabIndex;
            const wandered = home && this.tab(bound)?.url !== home;
            this.showTab(bound);
            // already there, so go back to its home page
            if (alreadyHere && wandered)
                this.loadUrl(bound, home);
            return bound;
        }
        const adopted = this.adoptEssentialTab(key, home);
        if (adopted != null) {
            this.showTab(adopted);
            return adopted;
        }
        // createTab() takes a position and not a url, so load it after
        // set before creating the tab, otherwise its row shows up for a moment
        this._creatingEssential = true;
        let idx;
        try {
            idx = container
                ? this.openInContainer(home, container)
                : this.createTab(null, true, false);
        }
        finally {
            this._creatingEssential = false;
        }
        if (typeof idx !== 'number')
            return null;
        if (!container && home)
            this.loadUrl(idx, home);
        this.bindEssentialTab(key, idx);
        return idx;
    },
    // opens the tab first if there isn't one
    goHomeEssential(key, home, container = null) {
        const idx = this.openEssential(key, home, container);
        if (typeof idx !== 'number')
            return false;
        if (home && this.tab(idx)?.url !== home)
            this.loadUrl(idx, home);
        return true;
    },
    sendEssentialTabs() {
        try {
            const live = [];
            const prefix = rules.bindingKey(this.spaceId || '1', '');
            for (const [composite, idx] of this._essentialMap()) {
                // only the ones in this space
                if (!composite.startsWith(prefix) || !this.records.has(idx))
                    continue;
                live.push({ key: composite.slice(prefix.length), index: idx, active: idx === this.activeTabIndex });
            }
            this.mainWindow.webContents.send('essential-tabs', live);
        }
        catch (e) { log.debug('essentials', 'sendEssentialTabs', e); }
    },
    // called by removeTab
    _forgetEssentialTab(index) {
        if (!this.essentialTabs)
            return;
        for (const [key, idx] of this.essentialTabs)
            if (idx === index)
                this.essentialTabs.delete(key);
        this.sendEssentialTabs();
    },
    // a restore brings back the tabs but not which tile they belong to
    // they're saved at the tile's own page, so the url matches exactly
    _scheduleEssentialRebind() {
        if (this._essentialRebindPending)
            return;
        this._essentialRebindPending = true;
        setImmediate(() => {
            this._essentialRebindPending = false;
            try { this._rebindRestoredEssentials(); }
            catch (e) { log.debug('essentials', 'rebind', e); }
        });
    },
    _rebindRestoredEssentials() {
        const items = stored(this.spaceId);
        if (!items.length || !this.records.size)
            return;
        const map = this._essentialMap();
        const taken = new Set(map.values());
        let hit = false;
        for (const idx of this.tabOrder) {
            if (!this.records.has(idx) || taken.has(idx) || this.tab(idx)?.private)
                continue;
            const url = this.tab(idx)?.url;
            if (!url || url === 'newtab')
                continue;
            const space = String(this.tab(idx)?.workspace || '1');
            const it = items.find(e => (url === (e.home || e.url) || url === e.url)
                && !map.has(rules.bindingKey(space, rules.identity(e.url, e.profile))));
            if (!it)
                continue;
            map.set(rules.bindingKey(space, rules.identity(it.url, it.profile)), idx);
            taken.add(idx);
            hit = true;
        }
        if (hit)
            this.sendEssentialTabs();
    },
    _essentialPeek(index, target) {
        if (!this.essentialTabs || !this.essentialTabs.size)
            return false;
        if (index !== this.activeTabIndex || this.isGlancing?.())
            return false;
        if (this.persistence && this.persistence.get('essentialsPeek') === false)
            return false;
        const home = this._essentialHomeOfTab(index);
        if (!home)
            return false;
        return rules.shouldPeek(home, this.tab(index)?.url || '', target);
    },
};
