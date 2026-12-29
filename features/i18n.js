// translations and locale formatting for our own UI
// missing strings fall back to English, then to the key
// to add a language, drop a file in locales/
// Accept-Language is left alone, changing it makes you easier to fingerprint
'use strict';
const fs = require('fs');
const path = require('path');
const log = require('./log');

const LOCALES_DIR = path.join(__dirname, '..', 'locales');
const FALLBACK = 'en';

let catalogues = null; // lang -> { key: string }
let available = null;  // [{ id, name, coverage }]
let current = FALLBACK;
let persistence = null;

function loadCatalogues() {
    if (catalogues)
        return catalogues;
    catalogues = {};
    available = [];
    let files = [];
    try { files = fs.readdirSync(LOCALES_DIR).filter(f => f.endsWith('.json')); }
    catch (e) { log.warn('i18n', 'no locales directory', e); }
    for (const file of files) {
        const id = path.basename(file, '.json');
        try {
            const data = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8'));
            catalogues[id] = data.strings || {};
            available.push({
                id,
                name: data.name || id,
                // so nobody switches to a half-translated UI w/o knowing
                coverage: data.coverage || 'partial',
            });
        }
        catch (e) {
            log.warn('i18n', `could not read locale ${id}`, e);
        }
    }
    if (!catalogues[FALLBACK])
        catalogues[FALLBACK] = {};
    return catalogues;
}

// closest match for a tag like "pt-BR"
function resolve(tag) {
    loadCatalogues();
    const want = String(tag || '').toLowerCase();
    if (catalogues[want])
        return want;
    const base = want.split('-')[0];
    if (catalogues[base])
        return base;
    return FALLBACK;
}

function init(p) {
    persistence = p;
    loadCatalogues();
    let chosen = 'system';
    try { chosen = p?.get('language') || 'system'; }
    catch (e) { log.debug('i18n', 'language setting unreadable', e); }
    let tag = chosen;
    if (chosen === 'system') {
        try { tag = require('electron').app.getLocale(); }
        catch { tag = FALLBACK; }
    }
    current = resolve(tag);
    log.info('i18n', `interface language: ${current} (setting: ${chosen})`);
    return current;
}

function setLanguage(id) {
    try { persistence?.set('language', id || 'system'); }
    catch (e) { log.warn('i18n', 'could not save the language setting', e); }
    return init(persistence);
}

// `vars` fills in {name}
function t(key, vars) {
    loadCatalogues();
    const value = catalogues[current]?.[key] ?? catalogues[FALLBACK]?.[key] ?? key;
    if (!vars)
        return value;
    return String(value).replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
}

// the renderer needs strings synchronously, so send it all of them
function catalogue() {
    loadCatalogues();
    return { ...catalogues[FALLBACK], ...(catalogues[current] || {}) };
}

function locales() {
    loadCatalogues();
    return available.slice().sort((a, b) => a.id === FALLBACK ? -1 : a.name.localeCompare(b.name));
}

const currentLocale = () => current;

module.exports = { init, t, setLanguage, catalogue, locales, currentLocale, resolve, FALLBACK };
