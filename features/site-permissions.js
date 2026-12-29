'use strict';
// allow/block per site, encrypted on disk. anything not in here is 'ask'
// emits 'change' so temporary grants can be dropped
const path = require('path');
const { EventEmitter } = require('events');
const { app } = require('electron');
const { createJsonStore } = require('./json-store');
const MANAGED = [
    { name: 'location', label: 'Location' },
    { name: 'camera', label: 'Camera' },
    { name: 'microphone', label: 'Microphone' },
    { name: 'notifications', label: 'Notifications' },
];
const MANAGED_NAMES = new Set(MANAGED.map(p => p.name));
const { parse: parseTld } = require('tldts');
class SitePermissions extends EventEmitter {
    MANAGED;
    store; // userData/site-permissions.dat
    data; // { perms: { origin -> { perm -> 'allow' | 'block' } }, sitesOff }
    loaded;
    _anyOff; // is protection turned off for any site at all?
    constructor() {
        super();
        this.data = { perms: {}, sitesOff: {} };
        this.loaded = false;
        this.MANAGED = MANAGED;
        this.store = createJsonStore({
            name: 'site-permissions',
            file: () => path.join(app.getPath('userData'), 'site-permissions.dat'),
            serialize: () => this.data,
            encrypted: true,
            mode: 0o600,
        });
    }
    _load() {
        if (this.loaded)
            return;
        const obj = this.store.load(null) || {};
        // the old format was only the perms
        this.data = obj.perms || obj.sitesOff
            ? { perms: obj.perms || {}, sitesOff: obj.sitesOff || {} }
            : { perms: obj, sitesOff: {} };
        this.loaded = true;
    }
    _save() { this.store.save(); }
    originOf(url) { try {
        return new URL(url).origin;
    }
    catch {
        return null;
    } }
    // protection is per eTLD+1
    siteOf(urlOrHost) {
        try {
            const host = urlOrHost.includes('://') ? new URL(urlOrHost).hostname : urlOrHost;
            return parseTld(host, { allowPrivateDomains: true }).domain || host;
        }
        catch {
            return null;
        }
    }
    // 'ask' if nothing is stored
    state(origin, name) { this._load(); return (this.data.perms[origin] && this.data.perms[origin][name]) || 'ask'; }
    set(origin, name, value) {
        this._load();
        if (!origin || !MANAGED_NAMES.has(name))
            return;
        if (!this.data.perms[origin])
            this.data.perms[origin] = {};
        if (value === 'allow' || value === 'block')
            this.data.perms[origin][name] = value;
        else
            delete this.data.perms[origin][name];
        if (Object.keys(this.data.perms[origin]).length === 0)
            delete this.data.perms[origin];
        this._save();
        this.emit('change', origin, name, value);
    }
    list(origin) {
        this._load();
        return MANAGED.map(p => ({ name: p.name, label: p.label, state: this.state(origin, p.name) }));
    }
    isProtectionOff(site) { this._load(); return !!(site && this.data.sitesOff[site]); }
    // checked on every request, so callers can skip parsing the url
    hasAnyProtectionOff() {
        this._load();
        if (this._anyOff === undefined)
            this._anyOff = Object.keys(this.data.sitesOff).length > 0;
        return this._anyOff;
    }
    setProtection(site, off) {
        this._load();
        if (!site)
            return;
        if (off)
            this.data.sitesOff[site] = true;
        else
            delete this.data.sitesOff[site];
        this._anyOff = Object.keys(this.data.sitesOff).length > 0;
        this._save();
    }
}

module.exports = new SitePermissions();