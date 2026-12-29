'use strict';
// spaces: each has its own logins, history, bookmarks, tabs and theme
// settings and extensions are shared
// space 1 uses the default session and the original files, the others get their own
// a container (containers.js) is a login jar, a space can use one of those instead of its own
const log = require('./log');
const path = require('path');
const fs = require('fs');
const { app } = require('electron');
const { createJsonStore } = require('./json-store');
const { setup } = require('./private-session');
const adBlocker = require('./ad-blocker');
const downloadManager = require('./download-manager');

const COLORS = ['#e0894a', '#4a9eff', '#3fbf7f', '#c86fe0', '#e05a7a', '#e0c341', '#5ad0d0', '#9a7bff'];
// these all have a drawn icon in space-glyphs.js
const EMOJIS = ['🏠', '💼', '🎨', '🚀', '🌙', '🎧', '💡', '🔥'];
const sessions = new Map(); // space id -> Session, w/o the default one

let cachedRegistry = null; // { nextId, list: [{ id, name, color }], essentials: [{ url, title, profile }] }
const store = createJsonStore({
    name: 'profiles',
    file: () => path.join(app.getPath('userData'), 'northstar', 'profiles.json'),
    serialize: () => cachedRegistry,
    indent: 2,
});

function load() {
    if (cachedRegistry)
        return cachedRegistry;
    const raw = store.load(null);
    if (raw && Array.isArray(raw.list) && raw.list.length) {
        // copy the essentials too, or they're gone after every launch
        cachedRegistry = { nextId: Number(raw.nextId) || (raw.list.length + 1), list: raw.list };
        if (Array.isArray(raw.essentials)) {
            cachedRegistry.essentials = raw.essentials;
            // old name of the field
            for (const e of cachedRegistry.essentials)
                if (e && e.container !== undefined && e.profile === undefined) { e.profile = e.container; delete e.container; }
        }
        // after the essentials, this can save
        _adoptOwnJars(cachedRegistry.list);
        return cachedRegistry;
    }
    cachedRegistry ={ nextId: 2, list: [{ id: '1', name: 'Personal', color: COLORS[0], emoji: EMOJIS[0], essentials: [], container: 'default' }] };
    save();
    return cachedRegistry;
}

// older spaces have their own jar and no container
// if it has data, turn it into a container named after the space so nobody gets signed out
// else use Default. only does anything once
function _adoptOwnJars(list) {
    let changed = false;
    for (const p of list) {
        if (p.container)
            continue;
        changed = true;
        if (p.id === '1') { p.container = 'default'; continue; }
        const partition = `persist:profile-${p.id}`;
        let used = false;
        try { used = fs.existsSync(path.join(app.getPath('userData'), 'Partitions', `profile-${p.id}`)); }
        catch (e) { log.debug('profiles', 'adopt: check jar', e); }
        if (!used) { p.container = 'default'; continue; }
        try { p.container = require('./containers').adoptNamed(p.name, partition).id; }
        catch (e) { log.warn('profiles', 'could not keep a space’s own logins as a profile', e); }
    }
    if (changed) save();
}

function save() { store.save(); }

function findSpace(id) { return load().list.find(p => p.id === String(id)) || null; }

// theme = accent id or #rrggbb, look = { mode, glow, tint }, null = use the one from Settings
const cleanLook = (l) => (l && typeof l === 'object' && !Array.isArray(l) && Object.keys(l).length ? { ...l } : null);
const publicFields = (p) => ({ id: p.id, name: p.name, color: p.color, emoji: p.emoji || null, container: p.container || null, theme: p.theme || null, look: cleanLook(p.look), locked: !!p.locked });
function list() { return load().list.map(publicFields); }
function getSpace(id) { const p = findSpace(id); return p ? publicFields(p) : null; }

function create(name) {
    const registry = load();
    const id = String(registry.nextId++);
    const p = {
        id,
        name: (typeof name === 'string' && name.trim()) ? name.trim().slice(0, 24) : `Profile ${id}`,
        color: COLORS[registry.list.length % COLORS.length],
        emoji: EMOJIS[registry.list.length % EMOJIS.length],
        essentials: [],
        container: 'default',
    };
    registry.list.push(p);
    save();
    return publicFields(p);
}

// emoji '' clears it, the space gets a dot
function update(id, patch) {
    const p = findSpace(id);
    if (!p)
        return null;
    if (patch && typeof patch.name === 'string' && patch.name.trim())
        p.name = patch.name.trim().slice(0, 24);
    if (patch && 'emoji' in patch)
        p.emoji = (patch.emoji || '').trim().slice(0, 8) || null;
    // container: a container id, 'default' for the shared session, null for the space's own jar
    // only takes effect the next time the session is looked up
    if (patch && 'theme' in patch)
        p.theme = patch.theme ? String(patch.theme) : null;
    // already checked by theme-runtime.lookPatch
    if (patch && 'look' in patch) {
        const l = cleanLook(patch.look);
        if (l) p.look = l;
        else delete p.look;
    }
    // space-lock.js verifies before it calls this. space 1 never locks
    if (patch && 'locked' in patch) {
        if (patch.locked && String(id) !== '1') p.locked = true;
        else delete p.locked;
    }
    if (patch && 'container' in patch) {
        const v = patch.container;
        p.container = (v === null || v === undefined || v === '') ? null : String(v);
        sessions.delete(String(id)); // look it up again next time
    }
    save();
    return publicFields(p);
}

function reorder(ids) {
    const registry = load();
    const wanted = (ids || []).map(String);
    const byId = new Map(registry.list.map(p => [p.id, p]));
    const ordered = wanted.map(id => byId.get(id)).filter(Boolean);
    if (ordered.length !== registry.list.length)
        return false; // the list is out of date, using it would drop a space
    registry.list = ordered;
    save();
    return true;
}

function rename(id, name) {
    const p = findSpace(id);
    if (!p)
        return null;
    if (typeof name === 'string' && name.trim())
        p.name = name.trim().slice(0, 24);
    save();
    return publicFields(p);
}

// space 1 is the default session, so old cookies keep working
function sessionFor(id) {
    const key = String(id);
    const { session } = require('electron');
    // two spaces on the same container share their logins
    const bound = findSpace(key)?.container;
    if (bound) {
        if (bound === 'default')
            return session.defaultSession;
        const containers = require('./containers');
        // the container was deleted, use Default and not a fresh empty one
        if (!containers.getContainer(bound))
            return session.defaultSession;
        return containers.getSession(bound);
    }
    if (key === '1')
        return session.defaultSession;
    if (sessions.has(key))
        return sessions.get(key);
    const sess = session.fromPartition(`persist:profile-${key}`);
    setup(sess, { persist: true });
    try { adBlocker.enableBlockingInSession(sess); }
    catch (e) { log.debug('profiles', 'ad blocking', e); }
    try { downloadManager.attach(sess); }
    catch (e) { log.debug('profiles', 'downloads', e); }
    for (const [preloadId, f] of [
        [`chrome-spoof-prof-${key}`, 'chrome-spoof.js'],
        [`adblock-cosmetic-prof-${key}`, 'ad-block-cosmetic.js'],
    ]) {
        try {
            sess.registerPreloadScript({ type: 'frame', id: preloadId, filePath: path.join(__dirname, '../preload', f) });
        }
        catch (e) { log.debug('profiles', 'register a preload', e); }
    }
    sessions.set(key, sess);
    return sess;
}

// each once: default, containers, and any a space still has to itself
function allSessions() {
    const containers = require('./containers');
    const { session } = require('electron');
    return [...new Set([
        session.defaultSession,
        ...containers.list().map(c => containers.getSession(c.id)),
        ...load().list.map(p => sessionFor(p.id)),
    ])];
}

// won't remove the last space or space 1, that's the default session
// a container's cookies stay, other spaces may use it
function remove(id) {
    const key = String(id);
    const registry = load();
    if (key === '1' || registry.list.length <= 1)
        return false;
    const i = registry.list.findIndex(p => p.id === key);
    if (i === -1)
        return false;
    const [gone] = registry.list.splice(i, 1);
    sessions.delete(key);
    save();
    if (!gone.container) {
        try {
            const { session } = require('electron');
            session.fromPartition(`persist:profile-${key}`).clearStorageData();
        }
        catch (e) { log.debug('profiles', 'clear a removed profile', e); }
    }
    return true;
}

const ESSENTIALS_MAX = 12;
// space 1 and 'default' are the same jar, so they need the same name
function jarOf(id) {
    const key = String(id || '1');
    const bound = findSpace(key)?.container;
    if (bound)
        return 'c:' + bound;
    return key === '1' ? 'c:default' : 's:' + key;
}
function _essentials() {
    const registry = load();
    if (!Array.isArray(registry.essentials)) {
        const seen = new Set();
        registry.essentials = [];
        for (const p of registry.list) {
            for (const e of (p.essentials || [])) {
                const key = `${e.url}|${e.profile || ''}`;
                if (seen.has(key))
                    continue;
                seen.add(key);
                registry.essentials.push({ ...e });
            }
            delete p.essentials;
        }
        save();
    }
    // entries from before essentials had a jar, they showed up everywhere
    // so add them to every jar
    if (registry.essentials.some(e => !e.jar)) {
        const jars = [...new Set(registry.list.map(p => jarOf(p.id)))];
        const legacy = registry.essentials.filter(e => !e.jar);
        registry.essentials = registry.essentials.filter(e => e.jar);
        for (const e of legacy)
            for (const jar of jars)
                registry.essentials.push({ ...e, jar });
        save();
    }
    return registry.essentials;
}
// the same essentials show in every space. `jar` is still stored but not used
const _identity = (a, url, profile) =>
    a.url === url && (a.profile || null) === (profile || null);
function _uniqueCount() {
    return new Set(_essentials().map(e => `${e.url}|${e.profile || ''}`)).size;
}
function essentials(/* id */) {
    const seen = new Set();
    const out = [];
    for (const e of _essentials()) {
        const key = `${e.url}|${e.profile || ''}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        // older ones have no home
        out.push({ ...e, home: e.home || e.url });
    }
    return out;
}
function addEssential(_id, e) {
    if (!e || !e.url)
        return false;
    const list = _essentials();
    if (list.some(x => _identity(x, e.url, e.profile)))
        return false;
    if (_uniqueCount() >= ESSENTIALS_MAX)
        return false;
    list.push({ url: e.url, title: e.title || e.url, profile: e.profile || null, jar: 'global' });
    save();
    return true;
}
// `home` is where "go back to its page" goes, the url stays its key
function setEssentialHome(_id, url, profile, home) {
    const matches = _essentials().filter(x => _identity(x, url, profile));
    if (!matches.length)
        return false;
    const next = String(home || '').trim();
    if (next && !/^https?:\/\//i.test(next))
        return false;
    for (const e of matches)
        e.home = next || null;   // null = use its own url
    save();
    return true;
}
// only the label, the url stays its key
function renameEssential(_id, url, profile, title) {
    const matches = _essentials().filter(x => _identity(x, url, profile));
    if (!matches.length)
        return false;
    // a tile w/o a label looks broken
    const next = String(title || '').trim().slice(0, 60) || url;
    for (const e of matches)
        e.title = next;
    save();
    return true;
}
// used instead of the site's favicon
function setEssentialIcon(_id, url, profile, icon) {
    const matches = _essentials().filter(x => _identity(x, url, profile));
    if (!matches.length)
        return false;
    const val = (icon || '').trim().slice(0, 8) || null;
    for (const e of matches)
        e.icon = val;
    save();
    return true;
}
function removeEssential(_id, url, profile = null) {
    const list = _essentials();
    const keep = list.filter(x => !_identity(x, url, profile));
    if (keep.length === list.length)
        return false;
    load().essentials = keep;
    save();
    return true;
}

module.exports = { list, getSpace, create, remove, reorder, rename, update, sessionFor, allSessions, jarOf, essentials, addEssential, removeEssential, setEssentialIcon, setEssentialHome, renameEssential, COLORS, EMOJIS };
