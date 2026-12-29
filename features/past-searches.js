'use strict';
// your past searches in one space, offered as you type. never sent anywhere
// best first: how often you searched it, each time counting half as much a month later
// they all fade at the same rate, so the order only changes when you search
const path = require('path');
const { app } = require('electron');
const { createJsonStore } = require('./json-store');

const HALF_LIFE_MS = 30 * 86400000;
// page 2, reload or back is the same search
const SAME_SEARCH_MS = 5 * 60000;
const MAX_SEARCHES = 5000;
const SAVE_DELAY_MS = 3000;
const WORD_BREAK = /[^\p{Alphabetic}\p{N}\p{M}]+/gu;

const normalizeSearch = (text) => String(text || '').normalize('NFKC').trim().replace(/\s+/g, ' ');
const keyOf = (text) => normalizeSearch(text).toLowerCase();
// space before every word, so " how" matches the start of a word
const wordsOf = (key) => ' ' + key.replace(WORD_BREAK, ' ').trim();

// don't remember pasted text, addresses, long numbers, keys or passwords
// it's a guess, a password made of normal words gets through
function looksPrivate(text) {
    const s = String(text || '').trim();
    const words = s.split(/\s+/);
    if (s.length > 100 || words.length > 12 || /[\r\n\t]/.test(s))
        return true;
    if (/\S@\S+\.\S/.test(s) || /^[a-z][a-z0-9+.-]*:\/\//i.test(s))
        return true;
    if (/(^|\s)(password|passwd|pwd|passcode|pin|secret|token|api[_ -]?key)\s*[:=]\s*\S/i.test(s))
        return true;
    if (/^\d{7,}$/.test(s.replace(/[\s().+-]/g, '')))
        return true;
    if ((s.match(/\d[\d -]{7,}\d/g) || []).some((run) => run.replace(/\D/g, '').length >= 9))
        return true;
    return words.some(looksLikeKey);
}

// looks like an access key or a random password
function looksLikeKey(word) {
    if (/^(sk|pk|rk|ghp|gho|ghs|xox[abp]|AKIA|ASIA|eyJ|glpat|npm)[-_A-Za-z0-9]{12,}/.test(word))
        return true;
    if (word.length >= 24 && !/^\p{L}+$/u.test(word))
        return true;
    const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^\p{L}\p{N}.'’-]/u].filter((k) => k.test(word)).length;
    return word.length >= 8 && kinds >= 3 && /\d/.test(word);
}

class PastSearches {
    // '' = first space, same as history
    constructor(fileSuffix = '') {
        const file = path.join(app.getPath('userData'), `past-searches${fileSuffix}.json`);
        this._entriesByKey = null;
        this._sorted = [];  // same entries, best first
        this._store = createJsonStore({
            name: 'past-searches',
            file: () => file,
            serialize: () => this._sorted.map((e) => [e.text, Number(e.weight.toFixed(3)), e.last]),
            encrypted: true,
            delayMs: SAVE_DELAY_MS,
        });
    }

    // don't call this for private tabs
    note(text, now = Date.now()) {
        const key = keyOf(text);
        if (!key || looksPrivate(text))
            return;
        this._load();
        const entry = this._entriesByKey.get(key) || { key, words: wordsOf(key), weight: 0, last: 0 };
        if (now - entry.last >= SAME_SEARCH_MS)
            entry.weight = entry.weight * 2 ** ((entry.last - now) / HALF_LIFE_MS) + 1;
        entry.last = Math.max(entry.last, now);
        entry.text = normalizeSearch(text);
        this._remove(entry);
        this._insert(entry);
        if (this._sorted.length > MAX_SEARCHES)
            this._remove(this._sorted.at(-1));
        this._store.save();
    }

    // starts-with matches first, then ones where every typed word starts a word
    // leaves out the typed text itself
    suggest(typed, limit) {
        this._load();
        // a trailing space means the word is finished, "rust " shouldn't find "rusty"
        const start = String(typed || '').normalize('NFKC').replace(/\s+/g, ' ').trimStart().toLowerCase();
        const whole = start.trim();
        if (!whole)
            return [];
        const wordStarts = wordsOf(whole).split(' ').filter(Boolean).map((w) => ' ' + w);
        const starting = [], containing = [];
        for (const e of this._sorted) {
            if (e.key === whole)
                continue;
            if (e.key.startsWith(start)) {
                starting.push(e.text);
                if (starting.length === limit)
                    break;
            }
            else if (containing.length < limit && wordStarts.length && wordStarts.every((w) => e.words.includes(w)))
                containing.push(e.text);
        }
        return [...starting, ...containing].slice(0, limit);
    }

    // until you search for it again
    forget(text) {
        this._load();
        const entry = this._entriesByKey.get(keyOf(text));
        if (!entry)
            return;
        this._remove(entry);
        this._store.saveForgetting();
    }

    // ms
    clearBetween(from, to = Infinity) {
        this._load();
        if (this._keep((e) => e.last < from || e.last > to))
            this._store.saveForgetting();
    }

    // `cutoff` in ms
    trimBefore(cutoff) {
        this._load();
        if (this._keep((e) => e.last >= cutoff))
            this._store.save();
    }

    // also deletes the file
    clear() {
        this._entriesByKey = new Map();
        this._sorted = [];
        this._store.remove();
    }

    _load() {
        if (this._entriesByKey)
            return;
        this._entriesByKey = new Map();
        const saved = this._store.load([]);
        for (const row of Array.isArray(saved) ? saved : []) {
            const [text, weight, last] = Array.isArray(row) ? row : [];
            const key = keyOf(text);
            if (!key || !(weight > 0) || !Number.isFinite(last) || this._entriesByKey.has(key))
                continue;
            this._insert({ key, words: wordsOf(key), text, weight, last });
        }
    }

    _insert(entry) {
        entry.rank = Math.log2(entry.weight) + entry.last / HALF_LIFE_MS;
        let lo = 0, hi = this._sorted.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (this._sorted[mid].rank < entry.rank) hi = mid;
            else lo = mid + 1;
        }
        this._sorted.splice(lo, 0, entry);
        this._entriesByKey.set(entry.key, entry);
    }

    _remove(entry) {
        const at = this._sorted.indexOf(entry);
        if (at !== -1)
            this._sorted.splice(at, 1);
        this._entriesByKey.delete(entry.key);
    }

    // true if any were removed
    _keep(wanted) {
        const kept = this._sorted.filter(wanted);
        if (kept.length === this._sorted.length)
            return false;
        this._sorted = kept;
        this._entriesByKey = new Map(kept.map((e) => [e.key, e]));
        return true;
    }
}

module.exports = { PastSearches, looksPrivate };
