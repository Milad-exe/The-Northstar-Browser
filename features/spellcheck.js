'use strict';
// applies the spellcheck setting to every session, including new ones
// no languages set = OS language + English. on macOS the system picks the language
// the dictionary is per session in Electron, so add words to all of them
const { app, session } = require('electron');
const log = require('./log');

let persistence = null;
const live = new Set(); // not private ones, they're gone soon anyway

const IS_MAC = process.platform === 'darwin';

function config() {
    const c = (persistence && persistence.get('spellcheck')) || {};
    return {
        enabled: c.enabled !== false,
        languages: Array.isArray(c.languages) ? c.languages.filter(l => typeof l === 'string') : [],
    };
}

function automatic(sess) {
    const available = sess.availableSpellCheckerLanguages || [];
    const wanted = [...new Set([app.getLocale(), 'en-US'].filter(Boolean))];
    const langs = wanted.filter(l => !available.length || available.includes(l));
    return langs.length ? langs : ['en-US'];
}

function apply(sess) {
    if (!sess)
        return;
    try {
        if (sess.isPersistent())
            live.add(sess);
    }
    catch (e) { log.debug('spellcheck', 'isPersistent', e); }
    const c = config();
    // languages first, setting them turns the spellchecker back on
    if (!IS_MAC) {
        try {
            const available = sess.availableSpellCheckerLanguages || [];
            const chosen = c.languages.filter(l => !available.length || available.includes(l));
            sess.setSpellCheckerLanguages(chosen.length ? chosen : automatic(sess));
        }
        catch (e) { log.warn('spellcheck', 'could not set spell-check languages', e); }
    }
    try { sess.setSpellCheckerEnabled(c.enabled); }
    catch (e) { log.warn('spellcheck', 'could not switch spell check', e); }
}

function init(p) {
    persistence = p;
    apply(session.defaultSession);
    app.on('session-created', apply);
}

function state() {
    const c = config();
    const def = session.defaultSession;
    let active = [];
    try { active = IS_MAC ? [] : def.getSpellCheckerLanguages(); }
    catch (e) { log.debug('spellcheck', 'getSpellCheckerLanguages', e); }
    return {
        enabled: c.enabled,
        automatic: !c.languages.length,
        languages: c.languages.length ? c.languages : active,
        available: IS_MAC ? [] : (def.availableSpellCheckerLanguages || []),
        systemLanguages: IS_MAC,
    };
}

// `patch` is { enabled?, languages? }
function set(patch) {
    if (!persistence)
        return state();
    const c = { ...config(), ...(patch || {}) };
    persistence.set('spellcheck', {
        enabled: !!c.enabled,
        languages: [...new Set((c.languages || []).filter(l => typeof l === 'string'))],
    });
    apply(session.defaultSession);
    for (const s of live)
        apply(s);
    return state();
}

async function words() {
    try {
        const list = await session.defaultSession.listWordsInSpellCheckerDictionary();
        return [...new Set(list)].sort((a, b) => a.localeCompare(b));
    }
    catch (e) {
        log.warn('spellcheck', 'could not read the dictionary', e);
        return [];
    }
}

const forEachSession = (fn) => {
    const all = new Set([session.defaultSession, ...live]);
    for (const s of all) {
        try { fn(s); }
        catch (e) { log.debug('spellcheck', 'dictionary', e); }
    }
};
function addWord(word, extra) {
    const w = String(word || '').trim();
    if (!w || /\s/.test(w))
        return false;
    forEachSession(s => s.addWordToSpellCheckerDictionary(w));
    // a private tab's session isn't in `live`, so pass it in
    if (extra) {
        try { extra.addWordToSpellCheckerDictionary(w); }
        catch (e) { log.debug('spellcheck', 'addWord extra', e); }
    }
    return true;
}
function removeWord(word) {
    const w = String(word || '').trim();
    if (!w)
        return false;
    forEachSession(s => s.removeWordFromSpellCheckerDictionary(w));
    return true;
}

module.exports = { init, apply, state, set, words, addWord, removeWord };
