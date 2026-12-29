'use strict';
/**
 * The address bar's local suggestion engine: which of your open tabs,
 * bookmarks and history match what you typed, in what order, and whether a
 * site is a confident enough guess to complete inline.
 *
 * A faithful port of the native build's ns_core::suggest (rank, frecency,
 * completion_sites, complete): the same input gives the same rows.
 * - Matching is per word. Every typed word must match somewhere in the row
 *   ("git rust" finds "rust-lang/rust · GitHub"), and how well counts: the
 *   start of the site's name beats the start of a word in the title, which
 *   beats a word in the path, which beats a match inside a word (only from
 *   three letters, so "a" doesn't match everything).
 * - Frecency (how often and how recently, typed visits weighted five times a
 *   link visit) orders rows of similar match quality.
 * Inline completion is offered only for a site typed before, visited three
 * times or more, or bookmarked. Pure and local; the network is the caller's.
 */
const { normalizeUrl, isLowValueMatch } = require('../renderer/lib/util');

const SOURCE = Object.freeze({ TAB: 'tab', BOOKMARK: 'bookmark', HISTORY: 'history' });

/** A candidate row: { source, url, title, visits, typed, ageDays, tab, profile }. */
function candidate(source, url, title, extra = {}) {
    return { source, url: url || '', title: title || '', visits: 0, typed: 0, ageDays: null, tab: null, profile: null, ...extra };
}

function parse(s) {
    try { return new URL(s); }
    catch { return null; }
}

const stripWww = (h) => (h.startsWith('www.') ? h.slice(4) : h);
const charCount = (s) => [...s].length;
// Rust's char::is_alphanumeric: Alphabetic or Numeric (Nd, Nl, No).
const NON_WORD = /[^\p{Alphabetic}\p{N}]/u;
const LABEL_BREAK = /[.-]/;
const escapeRegExp = (s) => s.replace(/[\^$\\.*+?()[\]{}|/]/g, '\\$&');

/**
 * A regex that finds `term` at the start of a piece of text, the pieces
 * being separated by `breakClass`: the same answer as splitting the text and
 * asking whether some piece starts with `term`, without the split on every
 * row. null when `term` holds a break itself (then no piece can start with it).
 */
function pieceStart(term, breakRe, breakClass) {
    if (breakRe.test(term))
        return null;
    return new RegExp('(?:^|' + breakClass + ')' + escapeRegExp(term), 'u');
}

/**
 * One typed word, compiled once per ranking so matching a row does no
 * allocation: its text, whether it is long enough to match inside a word
 * (three letters, so "a" doesn't match everything), and whether it is the
 * first word.
 */
function probe(term, first) {
    return {
        term,
        first,
        long: charCount(term) >= 3,
        labelStart: pieceStart(term, LABEL_BREAK, '[.-]'),
        wordStart: pieceStart(term, NON_WORD, '[^\\p{Alphabetic}\\p{N}]'),
    };
}

/** How strongly one typed word matches a row's prepared facts (0 = not at all). */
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

/** Recency weight of the last visit, in the buckets other browsers use. */
function recency(ageDays) {
    if (ageDays == null)
        return 0;
    if (ageDays < 4) return 1;
    if (ageDays < 14) return 0.7;
    if (ageDays < 31) return 0.5;
    if (ageDays < 90) return 0.3;
    return 0.1;
}

/** 0 for never, growing with visits (typed ones count five times), fading with time. */
function frecency(visits, typed, ageDays) {
    const weighted = Math.max(0, visits - typed) + 5 * typed;
    return Math.log(1 + weighted) * recency(ageDays);
}

/**
 * What matching needs from a candidate's address and title, worked out once
 * per candidate object and remembered (parsing a URL per row per keystroke is
 * what made ranking a large history slow). A candidate's url, title and
 * profile must not change after it is first ranked; build a new one instead.
 * - key: address identity, host without www + path, and the container profile
 * - host, path, title: lower-cased; host is without www (the whole address
 *   when it does not parse, with an empty path)
 * - site: the host when the address is http(s), else null (inline completion)
 */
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

/**
 * An address as matching sees it, lower-cased: { host (without www.), path
 * (path + query), site (the host when http(s), else null) }. An address that
 * does not parse is all host, with an empty path. Also used by the History
 * page's search (ipc/history.js).
 */
function addressParts(url) {
    const u = parse(url);
    if (!u)
        return { host: url.toLowerCase(), path: '', site: null };
    const host = stripWww(u.hostname).toLowerCase();
    const isWebUrl = u.protocol === 'http:' || u.protocol === 'https:';
    return { host, path: (u.pathname + u.search).toLowerCase(), site: isWebUrl && host ? host : null };
}

/** The typed words: lower-cased, a leading scheme and www. dropped from the first. */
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

/** How a first word with a slash matches: as part of an address, as written. */
function addressMatch(term, { host, path }) {
    const bare = host + path;
    return bare.startsWith(term) ? 10 : bare.includes(term) ? 3 : 0;
}

/** The typed words compiled for matching (see probe). */
const probes = (queryTerms) => queryTerms.map((t, k) => probe(t, k === 0));

/** Score one candidate (with its prepared facts) against the typed words; null hides it. */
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
    // A short address with a real title reads cleaner; it breaks near-ties.
    const tidy = (!c.title || c.title === c.url ? -0.5 : 0) - Math.min(c.url.length / 200, 1);
    return { score: quality * 2 + frecency(c.visits, c.typed, c.ageDays) * 1.5 + bonus + tidy, hostMatch };
}

const precedence = (s) => (s === SOURCE.TAB ? 2 : s === SOURCE.BOOKMARK ? 1 : 0);
const minAge = (a, b) => (a != null && b != null ? Math.min(a, b) : (a != null ? a : b));

/** Visits, typed visits and the newest visit history holds per address key. */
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

/** A tab or bookmark row takes the visits history has for its address (a copy). */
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

/** Does `r` take the address from `prev`? An open tab wins its address (you
 *  switch rather than reopen), then a bookmark, then history; else the better score. */
function shouldReplace(r, prev) {
    if (!prev)
        return true;
    const a = precedence(r.c.source), b = precedence(prev.c.source);
    return a > b || (a === b && !(prev.score >= r.score));
}

/**
 * Rank `candidates` for `query`: matched, merged by address (a tab or bookmark
 * takes the visits history has for it), best first, at most `limit`.
 * Returns [{ c, score, hostMatch }]; each `c` is a copy, the candidates are
 * never changed.
 */
function rank(query, candidates, limit) {
    const queryTerms = terms(query);
    if (!queryTerms.length)
        return [];
    const queryProbes = probes(queryTerms);
    const known = historyTotals(candidates);
    const best = new Map(); // insertion order = first sight of each address
    for (const orig of candidates) {
        if (!orig.url)
            continue;
        const facts = prepare(orig);
        // History rows are scored as they are; only a matching one is copied.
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

/**
 * The sites confident enough to complete inline, most used first: typed
 * before, visited three times or more, or bookmarked. One per host.
 * Returns [{ host, score }].
 */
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

/** The completion for `typed` from `sites` (most used first), or null. */
function complete(typed, sites) {
    let t = String(typed || '').toLowerCase();
    if (!t || /\s/.test(t) || t.includes('://'))
        return null;
    if (t.startsWith('www.'))
        t = t.slice(4);
    const s = sites.find(x => x.host.length > t.length && x.host.startsWith(t));
    return s ? s.host : null;
}

/** A ranked row as the chrome's dropdown takes it (history.rs row()). */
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
