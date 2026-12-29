// chrome.proxy on top of session.setProxy
// per session, so an extension in one space doesn't reroute the others
// `system` gives control back to the system settings
'use strict';
const log = require('./log');

// session -> [{ extensionId, config }], the last one wins
// when they're all gone the session gets its original proxy back
const stacks = new Map();

// --proxy-server if it was set, else the system settings
// Electron can't read a session's current proxy, so work it out again
function baselineConfig() {
    try {
        const { app } = require('electron');
        const server = app.commandLine.hasSwitch('proxy-server') ? app.commandLine.getSwitchValue('proxy-server') : '';
        if (server) {
            const bypass = app.commandLine.hasSwitch('proxy-bypass-list') ? app.commandLine.getSwitchValue('proxy-bypass-list') : '';
            return { proxyRules: server, ...(bypass ? { proxyBypassRules: bypass } : {}) };
        }
    }
    catch (e) { log.debug('ext-proxy', 'baselineConfig', e); }
    return { mode: 'system' };
}

function rulesFromFixedServers(rules = {}) {
    const proxySpec = (s) => {
        if (!s)
            return null;
        const scheme = s.scheme && s.scheme !== 'http' ? `${s.scheme}://` : '';
        return `${scheme}${s.host}${s.port ? ':' + s.port : ''}`;
    };
    if (rules.singleProxy)
        return proxySpec(rules.singleProxy);
    const parts = [];
    for (const [key, prefix] of [['proxyForHttp', 'http'], ['proxyForHttps', 'https'], ['proxyForFtp', 'ftp']]) {
        const v = proxySpec(rules[key]);
        if (v)
            parts.push(`${prefix}=${v}`);
    }
    const fallback = proxySpec(rules.fallbackProxy);
    if (fallback)
        parts.push(fallback);
    return parts.join(';') || null;
}

function electronConfigFor(config = {}) {
    switch (config.mode) {
        case 'direct':
            return { proxyRules: 'direct://' };
        case 'auto_detect':
            return { mode: 'pac_script' };
        case 'pac_script': {
            const pac = config.pacScript || {};
            // Electron wants a url, so an inline PAC goes in as data:
            if (pac.url)
                return { pacScript: pac.url };
            if (pac.data)
                return { pacScript: 'data:application/x-ns-proxy-autoconfig;base64,' + Buffer.from(pac.data).toString('base64') };
            return { mode: 'direct' };
        }
        case 'fixed_servers': {
            const proxyRules = rulesFromFixedServers(config.rules);
            if (!proxyRules)
                return { mode: 'direct' };
            const bypass = config.rules?.bypassList;
            return {
                proxyRules,
                ...(Array.isArray(bypass) && bypass.length ? { proxyBypassRules: bypass.join(',') } : {}),
            };
        }
        case 'system':
        default:
            return { mode: 'system' };
    }
}

async function set(extensionId, session, value = {}) {
    if (!session)
        throw new Error('no session for this extension');
    const config = value.value || value.config || value;
    const electronConfig = electronConfigFor(config);
    await session.setProxy(electronConfig);
    const stack = (stacks.get(session) || []).filter(r => r.extensionId !== extensionId);
    stack.push({ extensionId, config });
    stacks.set(session, stack);
    log.debug('ext-proxy', `${extensionId} set mode=${config.mode || 'system'}`);
    return true;
}

function get(extensionId, session) {
    const stack = (session && stacks.get(session)) || [];
    const top = stack[stack.length - 1];
    const mine = stack.find(r => r.extensionId === extensionId);
    let levelOfControl = 'controllable_by_this_extension';
    if (top && top.extensionId === extensionId)
        levelOfControl = 'controlled_by_this_extension';
    else if (top)
        levelOfControl = 'controlled_by_other_extensions';
    return { value: (top || mine)?.config || { mode: 'system' }, levelOfControl };
}

// also when the extension is disabled or removed, so it can't keep routing traffic
// no session = everywhere
async function clear(extensionId, session) {
    for (const [sess, stack] of [...stacks]) {
        if (session && sess !== session)
            continue;
        const idx = stack.findIndex(r => r.extensionId === extensionId);
        if (idx < 0)
            continue;
        const wasActive = idx === stack.length - 1;
        stack.splice(idx, 1);
        if (!stack.length)
            stacks.delete(sess);
        if (!wasActive)
            continue;
        const next = stack[stack.length - 1];
        try { await sess.setProxy(next ? electronConfigFor(next.config) : baselineConfig()); }
        catch (e) { log.debug('ext-proxy', 'clear', e); }
    }
    return true;
}

module.exports = { set, get, clear, baselineConfig, electronConfigFor, rulesFromFixedServers };
