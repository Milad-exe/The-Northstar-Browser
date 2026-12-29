'use strict';
// ranks open tabs, bookmarks and history for the address bar
// every typed word has to match somewhere, best to worst: start of the host, start of a word
// in the title, start of a word in the path, inside a word (3+ letters)
// frecency (how often + how recent, typed counts x5) decides between similar matches
const { normalizeUrl, isLowValueMatch } = require('../renderer/lib/util');

const SOURCE = Object.freeze({ TAB: 'tab', BOOKMARK: 'bookmark', HISTORY: 'history' });

function candidate(source, url, title, extra = {}) {
    return { source, url: url || '', title: title || '', visits: 0, typed: 0, ageDays: null, tab: null, profile: null, ...extra };
}

function parse(s) {
    try { return new URL(s); }
    catch { return null; }
}

const stripWww = (h) => (h.startsWith('www.') ? h.slice(4) : h);
const charCount = (s) => [...s].length;
// not a letter or a digit
const NON_WORD = /[^\p{Alphabetic}\p{N}]/u;
const LABEL_BREAK = /[.-]/;
const escapeRegExp = (s) => s.replace(/[\^$\\.*+?()[\]{}|/]/g, '\\$&');

// is `term` at the start of a piece, w/o splitting the text for every row
// null if `term` has a separator in it, then it can't be
function pieceStart(term, breakRe, breakClass) {
    if (breakRe.test(term))
        return null;
    return new RegExp('(?:^|' + breakClass + ')' + escapeRegExp(term), 'u');
}

// a typed word prepared once, so matching a row doesn't allocate anything
// under 3 letters it doesn't match inside words, or "a" would match everything
function probe(term, first) {
    return {
        term,
        first,
        long: charCount(term) >= 3,
        labelStart: pieceStart(term, LABEL_BREAK, '[.-]'),
        wordStart: pieceStart(term, NON_WORD, '[^\\p{Alphabetic}\\p{N}]'),
    };
}

// 0 = no match
function wordMatch(p, { host, title, path }) {
    const { term } = p;
    if (p.first && host.startsWith(term))
        return 10;
    if (p.labelStart?.test(host))
        return 7;
    if (p.wordStart?.test(title))
        return 6;
    if (p.wordStart?.test(path))
        return 4;
    if (p.long && (host.includes(term) || title.includes(term)))
        return 2.5;
    if (p.long && path.includes(term))
        return 1.5;
    return 0;
}

function recency(ageDays) {
    if (ageDays == null)
        return 0;
    if (ageDays < 4) return 1;
    if (ageDays < 14) return 0.7;
    if (ageDays < 31) return 0.5;
    if (ageDays < 90) return 0.3;
    return 0.1;
}

// typed visits count x5, fades with age
function frecency(visits, typed, ageDays) {
    const weighted = Math.max(0, visits - typed) + 5 * typed;
    return Math.log(1 + weighted) * recency(ageDays);
}

// parsed once per candidate and kept, parsing every url on every key press was slow
// so don't change a candidate's url, title or profile after ranking it
// key: host w/o www + path + container
// site: host if it's http(s), else null
const preparedFacts = new WeakMap();
function prepare(c) {
    let facts = preparedFacts.get(c);
    if (!facts) {
        facts = factsOf(c);
        preparedFacts.set(c, facts);
    }
    return facts;
}

function factsOf(c) {
    const { host, path, site } = addressParts(c.url);
    return { key: normalizeUrl(c.url) + '|' + (c.profile || ''), host, path, title: c.title.toLowerCase(), site };
}

// lowercase { host (w/o www), path (+ query), site (host if http(s), else null) }
// if it can't be parsed it's all host. ipc/history.js uses this too
function addressParts(url) {
    const u = parse(url);
    if (!u)
        return { host: url.toLowerCase(), path: '', site: null };
    const host = stripWww(u.hostname).toLowerCase();
    const isWebUrl = u.protocol === 'http:' || u.protocol === 'https:';
    return { host, path: (u.pathname + u.search).toLowerCase(), site: isWebUrl && host ? host : null };
}

// drops https:// and www. from the first word
function terms(query) {
    const out = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (out.length) {
        for (const pre of ['https://', 'http://'])
            if (out[0].startsWith(pre))
                out[0] = out[0].slice(pre.length);
        if (out[0].startsWith('www.'))
            out[0] = out[0].slice(4);
    }
    return out.filter(Boolean);
}

// a first word with a slash in it matches as part of the address
function addressMatch(term, { host, path }) {
    const bare = host + path;
    return bare.startsWith(term) ? 10 : bare.includes(term) ? 3 : 0;
}

const probes = (queryTerms) => queryTerms.map((t, k) => probe(t, k === 0));

// null = no match
function score(c, facts, queryProbes) {
    let quality = 0;
    let hostMatch = false;
    for (let k = 0; k < queryProbes.length; k++) {
        const p = queryProbes[k];
        const m = k === 0 && p.term.includes('/') ? addressMatch(p.term, facts) : wordMatch(p, facts);
        if (m === 0)
            return null;
        if (k === 0 && m >= 10)
            hostMatch = true;
        quality += m;
    }
    quality /= queryProbes.length;
    if (quality < 5 && isLowValueMatch(c.url, 2))
        return null;
    const bonus = c.source === SOURCE.BOOKMARK ? 1.5 : c.source === SOURCE.TAB ? 1 : 0;
    // breaks ties, short address and a real title win
    const tidy = (!c.title || c.title === c.url ? -0.5 : 0) - Math.min(c.url.length / 200, 1);
    return { score: quality * 2 + frecency(c.visits, c.typed, c.ageDays) * 1.5 + bonus + tidy, hostMatch };
}

const precedence = (s) => (s === SOURCE.TAB ? 2 : s === SOURCE.BOOKMARK ? 1 : 0);
const minAge = (a, b) => (a != null && b != null ? Math.min(a, b) : (a != null ? a : b));

// visits, typed visits and last visit per address
function historyTotals(candidates) {
    const known = new Map();
    for (const c of candidates) {
        if (c.source !== SOURCE.HISTORY)
            continue;
        const k = prepare(c).key;
        const e = known.get(k) || { visits: 0, typed: 0, age: null };
        e.visits += c.visits;
        e.typed += c.typed;
        e.age = minAge(e.age, c.ageDays);
        known.set(k, e);
    }
    return known;
}

// returns a copy
function withHistory(c, h) {
    const out = { ...c };
    if (h) {
        out.visits = Math.max(out.visits, h.visits);
        out.typed = Math.max(out.typed, h.typed);
        if (out.ageDays == null)
            out.ageDays = h.age;
    }
    return out;
}

// for the same address: open tab, then bookmark, then history, then the better score
function shouldReplace(r, prev) {
    if (!prev)
        return true;
    const a = precedence(r.c.source), b = precedence(prev.c.source);
    return a > b || (a === b && !(prev.score >= r.score));
}

// returns [{ c, score, hostMatch }], best first
// every `c` is a copy, `candidates` isn't changed
function rank(query, candidates, limit) {
    const queryTerms = terms(query);
    if (!queryTerms.length)
        return [];
    const queryProbes = probes(queryTerms);
    const known = historyTotals(candidates);
    const best = new Map(); // keeps the order they were first seen in
    for (const orig of candidates) {
        if (!orig.url)
            continue;
        const facts = prepare(orig);
        // only copy history rows that match
        const c = orig.source === SOURCE.HISTORY ? orig : withHistory(orig, known.get(facts.key));
        const s = score(c, facts, queryProbes);
        if (!s)
            continue;
        const r = { c: c === orig ? { ...orig } : c, score: s.score, hostMatch: s.hostMatch };
        if (shouldReplace(r, best.get(facts.key)))
            best.set(facts.key, r);
    }
    return [...best.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

// sites we'd complete inline: typed before, 3+ visits, or bookmarked
// one per host, most used first
function completionSites(candidates, limit) {
    const byHost = new Map();
    for (const c of candidates) {
        if (c.source === SOURCE.TAB)
            continue;
        const host = prepare(c).site;
        if (!host)
            continue;
        const e = byHost.get(host) || { visits: 0, typed: 0, age: null, bookmarked: false };
        e.visits += c.visits;
        e.typed += c.typed;
        e.age = minAge(e.age, c.ageDays);
        e.bookmarked = e.bookmarked || c.source === SOURCE.BOOKMARK;
        byHost.set(host, e);
    }
    const out = [];
    for (const [host, e] of byHost) {
        if (!(e.typed >= 1 || e.visits >= 3 || e.bookmarked))
            continue;
        out.push({ host, score: frecency(e.visits, e.typed, e.age != null ? e.age : 0) + (e.bookmarked ? 1 : 0) });
    }
    out.sort((a, b) => (b.score - a.score) || (a.host.length - b.host.length));
    return out.slice(0, limit);
}

// `sites` is most used first
function complete(typed, sites) {
    let t = String(typed || '').toLowerCase();
    if (!t || /\s/.test(t) || t.includes('://'))
        return null;
    if (t.startsWith('www.'))
        t = t.slice(4);
    const s = sites.find(x => x.host.length > t.length && x.host.startsWith(t));
    return s ? s.host : null;
}

function toRow(r) {
    const c = r.c;
    const title = c.title || c.url;
    let v;
    if (c.source === SOURCE.TAB)
        v = { type: 'switch-tab', tabIndex: c.tab, url: c.url, title };
    else if (c.source === SOURCE.BOOKMARK)
        v = { type: 'bookmark', url: c.url, title };
    else
        v = { type: 'history', url: c.url, title };
    if (c.profile)
        v.profile = c.profile;
    v.hostMatch = r.hostMatch;
    return v;
}

module.exports = { SOURCE, candidate, prepare, addressParts, frecency, rank, completionSites, complete, row: toRow, terms };
