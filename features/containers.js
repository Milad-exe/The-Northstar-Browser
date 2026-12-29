'use strict';
// one login jar per container, each on its own persist: partition
// named ones are the user's Profiles, unnamed ones are one-off copies of a site
const log = require('./log');
const path = require('path');
const { app } = require('electron');
const { createJsonStore } = require('./json-store');
const { parse: parseTld } = require('tldts');
const { setup } = require('./private-session');
const adBlocker = require('./ad-blocker');
const downloadManager = require('./download-manager');

const sessions = new Map(); // container id -> Electron Session

const COLORS = ['#e0894a', '#4a9eff', '#3fbf7f', '#c86fe0', '#e05a7a', '#e0c341', '#5ad0d0', '#9a7bff'];
const MAX_NAME = 32;

let _registry = null; // { nextId, list: [{ id, name, color, site, space?, named?, partition? }] }
const store = createJsonStore({
    name: 'containers',
    file: () => path.join(app.getPath('userData'), 'northstar', 'containers.json'),
    serialize: () => _registry,
    indent: 2,
});

function load() {
    if (_registry)
        return _registry;
    const raw = store.load(null);
    if (raw && Array.isArray(raw.list)) {
        _registry = { nextId: Number(raw.nextId) || (raw.list.length + 1), list: raw.list };
        // older files call the owning space "profile"
        for (const c of _registry.list)
            if (c && c.profile !== undefined && c.space === undefined) { c.space = c.profile; delete c.profile; }
        return _registry;
    }
    _registry = { nextId: 1, list: [] };
    return _registry;
}

function save() { store.save(); }

function list() {
    return load().list.map(c => ({ ...c }));
}

function getContainer(id) {
    if (id == null)
        return null;
    const c = load().list.find(x => x.id === String(id));
    return c ? { ...c } : null;
}

function _sanitizeColor(color) {
    return (typeof color === 'string' && /^#[0-9a-fA-F]{6}$/.test(color)) ? color : null;
}

// perf.successfactors.com -> "Successfactors", "Instance" for IPs and blanks
function labelForUrl(url) {
    try {
        const base = parseTld(url, { allowPrivateDomains: true }).domainWithoutSuffix;
        if (base && /[a-z]/i.test(base))
            return base.charAt(0).toUpperCase() + base.slice(1);
    }
    catch (e) { log.debug('containers', 'labelForUrl', e); }
    return 'Instance';
}

// "Site", then "Site · 2"
function _uniqueName(base, space = '1') {
    const registry = load();
    const taken = new Set(registry.list.filter(c => (c.space || '1') === String(space)).map(c => c.name));
    let name = base;
    for (let n = 2; taken.has(name); n++) {
        const suffix = ` · ${n}`;
        // cut the name, not the number
        name = base.slice(0, MAX_NAME - suffix.length) + suffix;
    }
    return name;
}

// always a new one, so you can keep two logins for the same site
function createForUrl(url, space = '1') {
    return _create(_uniqueName(labelForUrl(url), space), url, space);
}

function _create(name, site, space = '1') {
    const registry = load();
    const id = String(registry.nextId++);
    const c = {
        id,
        name: (name || 'Instance').slice(0, MAX_NAME),
        color: COLORS[registry.list.length % COLORS.length],
        site: (typeof site === 'string' && /^https?:/i.test(site)) ? (() => { try { return new URL(site).hostname; } catch { return null; } })() : null,
        // missing = space 1
        ...(String(space) !== '1' ? { space: String(space) } : {}),
    };
    registry.list.push(c);
    save();
    return { ...c };
}

function createNamed(name) {
    // not tied to a space, two spaces can share one Profile
    const c = _create(_uniqueName((name || 'Container').trim().slice(0, MAX_NAME), '1'), null, '1');
    const record = load().list.find(x => x.id === c.id);
    if (record) { record.named = true; save(); }
    return { ...c, named: true };
}
function listNamed() {
    return load().list.filter(c => c.named).map(c => ({ ...c }));
}
// keeps the old partition so nobody gets signed out
function adoptNamed(name, partition) {
    const c = _create(_uniqueName((name || 'Profile').trim().slice(0, MAX_NAME), '1'), null, '1');
    const record = load().list.find(x => x.id === c.id);
    if (record) { record.named = true; record.partition = String(partition); save(); }
    return { ...record };
}
function partitionOf(id) {
    return load().list.find(x => x.id === String(id))?.partition || `persist:container-${id}`;
}
function update(id, patch = {}) {
    const registry = load();
    const c = registry.list.find(x => x.id === String(id));
    if (!c)
        return null;
    if (typeof patch.name === 'string' && patch.name.trim())
        c.name = patch.name.trim().slice(0, MAX_NAME);
    const col = _sanitizeColor(patch.color);
    if (col)
        c.color = col;
    save();
    return { ...c };
}

// wipes cookies and storage too, so this signs you out
function remove(id) {
    const registry = load();
    const key = String(id);
    const i = registry.list.findIndex(x => x.id === key);
    if (i === -1)
        return false;
    const partition = partitionOf(key);
    registry.list.splice(i, 1);
    save();
    try {
        const sess = sessions.get(key) || require('electron').session.fromPartition(partition);
        sess.clearStorageData();
        sess.clearCache();
    }
    catch (e) { log.debug('containers', 'remove', e); }
    sessions.delete(key);
    return true;
}

function getSession(id) {
    const key = String(id);
    if (sessions.has(key))
        return sessions.get(key);
    const { session } = require('electron');
    const sess = session.fromPartition(partitionOf(key));
    setup(sess, { persist: true });
    try { adBlocker.enableBlockingInSession(sess); }
    catch (e) { log.debug('containers', 'getSession', e); }
    try { downloadManager.attach(sess); }
    catch (e) { log.debug('containers', 'getSession', e); }
    for (const [preloadId, f] of [
        [`chrome-spoof-ctr-${key}`, 'chrome-spoof.js'],
        [`adblock-cosmetic-ctr-${key}`, 'ad-block-cosmetic.js'],
    ]) {
        try {
            sess.registerPreloadScript({ type: 'frame', id: preloadId, filePath: path.join(__dirname, '../preload', f) });
        }
        catch (e) { log.debug('containers', 'register a preload', e); }
    }
    sessions.set(key, sess);
    return sess;
}

// drops unnamed containers with no open tabs and no cookies
// run after tabs are restored, otherwise they all look unused
async function removeUnused(activeIds) {
    const { session } = require('electron');
    const active = new Set([...(activeIds || [])].map(String));
    for (const c of [...load().list]) {
        // a space can still be using a named one
        if (c.named || active.has(c.id))
            continue;
        try {
            const sess = session.fromPartition(`persist:container-${c.id}`);
            const cookies = await sess.cookies.get({});
            if (!cookies || cookies.length === 0)
                remove(c.id);
        }
        catch (e) { log.debug('containers', 'removeUnused', e); }
    }
}

function colorFor(id) {
    const m = getContainer(id);
    if (m)
        return m.color;
    const n = parseInt(String(id).replace(/\D/g, ''), 10) || 0;
    return COLORS[n % COLORS.length];
}

module.exports = { getSession, colorFor, list, getContainer, createForUrl, createNamed, adoptNamed, partitionOf, listNamed, update, remove, removeUnused, COLORS };
