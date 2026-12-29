// permission checks for the chrome.* APIs we add ourselves, the library only checks its own
// only required permissions count, nothing here can grant optional ones
// also tracks which tab an extension was clicked on, tabCapture needs that
'use strict';
const log = require('./log');

// the WithHostAccess one can do everything plain DNR can
const IMPLIED_BY = {
    declarativeNetRequest: ['declarativeNetRequestWithHostAccess'],
};

function manifestHasPermission(manifest, perm) {
    const perms = Array.isArray(manifest?.permissions) ? manifest.permissions : [];
    if (perms.includes(perm))
        return true;
    return (IMPLIED_BY[perm] || []).some(p => perms.includes(p));
}

// prefer the caller's own session, every space loads the same set anyway
function findExtension(extensionId, session) {
    if (!extensionId)
        return null;
    const permissionsOf = (s) => {
        try { return (s?.extensions || s)?.getExtension?.(extensionId) || null; }
        catch { return null; }
    };
    const own = permissionsOf(session);
    if (own)
        return own;
    try {
        return require('./extensions').find(extensionId);
    }
    catch (e) { log.debug('ext-permissions', 'findExtension', e); }
    return null;
}

function hasPermission(extensionId, perm, session) {
    return manifestHasPermission(findExtension(extensionId, session)?.manifest, perm);
}

function requirePermission(extensionId, perm, session) {
    if (!hasPermission(extensionId, perm, session))
        throw new Error(`'${perm}' permission is required to use this API`);
}

const grants = new Map();

function grantActionClick(extensionId, tabWc) {
    if (!extensionId || !tabWc || tabWc.isDestroyed?.())
        return;
    const tabId = tabWc.id;
    let set = grants.get(extensionId);
    if (!set)
        grants.set(extensionId, (set = new Set()));
    if (set.has(tabId))
        return;
    set.add(tabId);
    // like activeTab, it ends when the tab navigates or closes
    const revoke = () => {
        grants.get(extensionId)?.delete(tabId);
        try {
            tabWc.removeListener('did-navigate', revoke);
            tabWc.removeListener('destroyed', revoke);
        }
        catch (e) { log.debug('ext-permissions', 'revoke', e); }
    };
    try {
        tabWc.once('did-navigate', revoke);
        tabWc.once('destroyed', revoke);
    }
    catch (e) { log.debug('ext-permissions', 'grantActionClick', e); }
}

function hasActionGrant(extensionId, tabId) {
    return !!grants.get(extensionId)?.has(Number(tabId));
}

function revokeAll(extensionId) {
    grants.delete(extensionId);
}

module.exports = {
    manifestHasPermission, findExtension, hasPermission, requirePermission,
    grantActionClick, hasActionGrant, revokeAll,
};
