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
const NON_WORD = /[^\p{Alphabetic}\p{N}]+/u;
const words = (s) => s.split(NON_WORD).filter(Boolean);

/** How strongly one typed word matches a row (0 = not at all). */
function wordMatch(term, host, title, path, first) {
    const long = charCount(term) >= 3;
    if (first && host.startsWith(term))
        return 10;
    if (host.split(/[.-]/).some(l => l.startsWith(term)))
        return 7;
    if (words(title).some(w => w.startsWith(term)))
        return 6;
    if (words(path).some(w => w.startsWith(term)))
        return 4;
    if (long && (host.includes(term) || title.includes(term)))
        return 2.5;
    if (long && path.includes(term))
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

/** [host without www, path+query, title], all lower-cased. */
function parts(c) {
    const title = c.title.toLowerCase();
    const u = parse(c.url);
    if (!u)
        return [c.url.toLowerCase(), '', title];
    return [stripWww(u.hostname).toLowerCase(), (u.pathname + u.search).toLowerCase(), title];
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

/** Score one candidate against the typed words; null hides it. */
function score(c, ts) {
    const [host, path, title] = parts(c);
    let quality = 0;
    let hostMatch = false;
    for (let k = 0; k < ts.length; k++) {
        const t = ts[k];
        let m;
        // A word with a slash is part of an address: match it as written.
        if (k === 0 && t.includes('/')) {
            const bare = host + path;
            m = bare.startsWith(t) ? 10 : bare.includes(t) ? 3 : 0;
        }
        else
            m = wordMatch(t, host, title, path, k === 0);
        if (m === 0)
            return null;
        if (k === 0 && m >= 10)
            hostMatch = true;
        quality += m;
    }
    quality /= ts.length;
    if (quality < 5 && isLowValueMatch(c.url, 2))
        return null;
    const bonus = c.source === SOURCE.BOOKMARK ? 1.5 : c.source === SOURCE.TAB ? 1 : 0;
    // A short address with a real title reads cleaner; it breaks near-ties.
    const tidy = (!c.title || c.title === c.url ? -0.5 : 0) - Math.min(c.url.length / 200, 1);
    return { score: quality * 2 + frecency(c.visits, c.typed, c.ageDays) * 1.5 + bonus + tidy, hostMatch };
}

const precedence = (s) => (s === SOURCE.TAB ? 2 : s === SOURCE.BOOKMARK ? 1 : 0);
/** Address identity: host without www + path, and the container profile. */
const key = (c) => normalizeUrl(c.url) + '|' + (c.profile || '');
const minAge = (a, b) => (a != null && b != null ? Math.min(a, b) : (a != null ? a : b));

/**
 * Rank `candidates` for `query`: matched, merged by address (a tab or bookmark
 * takes the visits history has for it), best first, at most `limit`.
 * Returns [{ c, score, hostMatch }].
 */
function rank(query, candidates, limit) {
    const ts = terms(query);
    if (!ts.length)
        return [];
    const known = new Map();
    for (const c of candidates) {
        if (c.source !== SOURCE.HISTORY)
            continue;
        const k = key(c);
        const e = known.get(k) || { visits: 0, typed: 0, age: null };
        e.visits += c.visits;
        e.typed += c.typed;
        e.age = minAge(e.age, c.ageDays);
        known.set(k, e);
    }
    const best = new Map(); // insertion order = first sight of each address
    for (const orig of candidates) {
        if (!orig.url)
            continue;
        const c = { ...orig };
        const k = key(c);
        if (c.source !== SOURCE.HISTORY) {
            const h = known.get(k);
            if (h) {
                c.visits = Math.max(c.visits, h.visits);
                c.typed = Math.max(c.typed, h.typed);
                if (c.ageDays == null)
                    c.ageDays = h.age;
            }
        }
        const s = score(c, ts);
        if (!s)
            continue;
        const r = { c, score: s.score, hostMatch: s.hostMatch };
        const prev = best.get(k);
        // An open tab wins its address (you switch rather than reopen), then
        // a bookmark, then history; else the better score.
        if (prev && precedence(prev.c.source) > precedence(c.source))
            continue;
        if (prev && precedence(prev.c.source) === precedence(c.source) && prev.score >= r.score)
            continue;
        best.set(k, r);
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
        const u = parse(c.url);
        if (!u || !['http:', 'https:'].includes(u.protocol))
            continue;
        const host = stripWww(u.hostname).toLowerCase();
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
function row(r) {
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

module.exports = { SOURCE, candidate, frecency, rank, completionSites, complete, row, terms };
