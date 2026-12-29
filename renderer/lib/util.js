// no DOM or shared state in here, so the tests can use it
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports)
        module.exports = api;
    root.Northstar = root.Northstar || {};
    root.Northstar.util = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    function debounce(fn, delay = 150) {
        let timer = null;
        const wrapped = (...args) => {
            clearTimeout(timer);
            timer = setTimeout(() => fn(...args), delay);
        };
        wrapped.cancel = () => clearTimeout(timer);
        return wrapped;
    }

    // runs right away, then at most once per interval with the latest arguments
    function throttle(fn, interval = 100) {
        let last = 0;
        let timer = null;
        let lastArgs = null;
        const run = (args) => { last = Date.now(); fn(...args); };
        const wrapped = (...args) => {
            lastArgs = args;
            const remaining = interval - (Date.now() - last);
            if (remaining <= 0) {
                clearTimeout(timer);
                timer = null;
                run(args);
            }
            else if (!timer) {
                timer = setTimeout(() => { timer = null; run(lastArgs); }, remaining);
            }
        };
        wrapped.cancel = () => {
            clearTimeout(timer);
            timer = null;
            last = 0;
            lastArgs = null;
        };
        return wrapped;
    }

    function looksLikeUrl(q) {
        if (/^https?:\/\//i.test(q))
            return true;
        // other schemes toNavigableUrl opens
        if (/^(file|about|data|blob|northstar):/i.test(q))
            return true;
        if (/\s/.test(q))
            return false;
        // an IP or host:port is a local server, not a search
        if (/^(\d{1,3}(\.\d{1,3}){3}|[a-z0-9-]+(\.[a-z0-9-]+)*:\d{2,5})([:/?#].*)?$/i.test(q))
            return true;
        // example.com, with an optional port and path
        return /^[^\s/]+\.[a-z]{2,}([:/].*)?$/i.test(q) || /^localhost([:/].*)?$/i.test(q);
    }

    // for comparing: host w/o www + path, lowercase, no trailing slash
    function normalizeUrl(u) {
        try {
            const n = new URL(u);
            return (n.hostname.replace(/^www\./, '') + n.pathname).toLowerCase().replace(/\/$/, '');
        }
        catch {
            return (u || '').toLowerCase();
        }
    }

    // hides sign-in redirects and long tracking urls, but only for weak matches (score >= 2)
    function isLowValueMatch(url, score) {
        if (score < 2)
            return false;
        const u = url || '';
        if (u.length > 90)
            return true;
        if (/[?&](continue|dsh|ifkv|flowName|flowEntry|checkConnection|gclid|gclsrc|gad_)/i.test(u))
            return true;
        if (/\/(signin|oauth2?|auth|login|challenge)\b/i.test(u))
            return true;
        return false;
    }

    // returns [dimmed, host, dimmed], or null if it isn't a plain http(s) url
    // splits the raw string, new URL() would rewrite IDN hosts and credentials
    // the strongest hue in the icon's pixels (RGBA), null if it's only black, white or gray
    function brandColor(px) {
        const hues = Array.from({ length: 12 }, () => [0, 0, 0, 0]);
        let opaque = 0, coloured = 0;
        for (let i = 0; i < px.length; i += 4) {
            if (px[i + 3] < 128) continue;
            opaque++;
            const [r, g, b] = [px[i], px[i + 1], px[i + 2]];
            const max = Math.max(r, g, b), d = max - Math.min(r, g, b);
            if (max < 50 || d / max < 0.3) continue;
            coloured++;
            const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
            const bucket = hues[Math.floor(h * 2) % 12], w = d / max;
            bucket[0] += r * w; bucket[1] += g * w; bucket[2] += b * w; bucket[3] += w;
        }
        if (!opaque || coloured / opaque < 0.1) return null;
        const top = hues.reduce((a, b) => (b[3] > a[3] ? b : a));
        return `rgb(${top.slice(0, 3).map((v) => Math.round(v / top[3])).join(', ')})`;
    }
    // whichever has the higher contrast (WCAG)
    function inkOn(hex) {
        const [r, g, b] = [1, 3, 5].map((i) => {
            const c = parseInt(hex.slice(i, i + 2), 16) / 255;
            return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
        });
        const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return (lum + 0.05) / 0.05 > 1.05 / (lum + 0.05) ? '#000000' : '#ffffff';
    }
    function urlDisplayParts(url) {
        let u;
        try {
            u = new URL(url);
        }
        catch {
            return null;
        }
        if (u.protocol !== 'https:' && u.protocol !== 'http:')
            return null;
        const m = String(url).match(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/(?:[^/?#@]*@)?)([^/?#]+)([\s\S]*)$/);
        return m ? [m[1], m[2], m[3]] : null;
    }

    // "w electron" -> Wikipedia, null for a keyword w/o a query
    function keywordEngine(text, engines) {
        const raw = String(text || '');
        const i = raw.indexOf(' ');
        if (i <= 0 || !raw.slice(i + 1).trim())
            return null;
        const head = raw.slice(0, i).toLowerCase();
        return (engines || []).find(e => e.keyword && e.keyword === head) || null;
    }

    function searchUrl(text, engines, defaultId) {
        const list = (engines && engines.length) ? engines : [];
        const raw = String(text || '').trim();
        const via = keywordEngine(raw, list);
        const engine = via || list.find(e => e.id === defaultId) || list[0];
        if (!engine)
            return '';
        const query = via ? raw.slice(raw.indexOf(' ') + 1).trim() : raw;
        return String(engine.url).replace(/%s/g, encodeURIComponent(query));
    }

    // ignores keywords, for repeating a past search
    function exactSearchUrl(query, engines, defaultId) {
        return searchUrl(query, (engines || []).map(e => ({ ...e, keyword: '' })), defaultId);
    }

    // shared by the address bar and the new-tab page
    function toNavigableUrl(text, engines, defaultId) {
        const t = String(text || '').trim();
        if (!t)
            return '';
        // a leading "?" always means search
        if (t.startsWith('?')) {
            const q = t.slice(1).trim();
            return q ? searchUrl(q, engines, defaultId) : '';
        }
        if (/^https?:\/\//i.test(t))
            return t;
        if (/^northstar:\/\//i.test(t))
            return t;
        if (/^(file|about|data|blob):/i.test(t))
            return t;
        // local servers rarely have TLS, so use http
        if (/^(localhost|\d{1,3}(\.\d{1,3}){3})([:/].*)?$/i.test(t))
            return 'http://' + t;
        // host:port, with or w/o a dot
        if (/^[a-z0-9-]+(\.[a-z0-9-]+)*:\d{2,5}([/?#].*)?$/i.test(t))
            return 'http://' + t;
        if (t.includes('.') && !/\s/.test(t))
            return 'https://' + t;
        return searchUrl(t, engines, defaultId);
    }

    // scales with the window, but has a fixed minimum
    function sidebarLimits(winW) {
        const w = Number(winW) || 0;
        if (!w)
            return { min: 180, max: 460 };
        const min = Math.max(178, Math.round(w * 0.105));
        // at most a quarter of a narrow window, going up to the full range between 800 and 1100 px
        if (w < 1100) {
            const cap = w <= 800 ? w * 0.25 : 200 + (w - 800) * (126 / 300);
            return { min, max: Math.max(min, Math.round(cap)) };
        }
        return { min, max: Math.max(320, Math.round(w * 0.296)) };
    }

    // main uses this too when the pointer is over the page, so both stop at the same width
    function clampSidebarWidth(px, winW) {
        const { min, max } = sidebarLimits(winW);
        const w = Math.round(Number(px) || min);
        return Math.max(min, Math.min(max, w));
    }

    // the url, or type + query for a search row
    // lets the selection stay on the same row when more rows arrive
    function suggestionKey(item) {
        if (!item)
            return '';
        return item.url || `${item.type || ''}:${item.query || ''}`;
    }

    // 0 if the row is gone, -1 for an empty list
    function reindexActive(prevList, prevIndex, nextList) {
        if (!Array.isArray(nextList) || !nextList.length)
            return -1;
        const prev = Array.isArray(prevList) ? prevList[prevIndex] : null;
        if (!prev)
            return 0;
        const key = suggestionKey(prev);
        const i = nextList.findIndex(it => suggestionKey(it) === key);
        return i >= 0 ? i : 0;
    }

    // returns null if there's nothing safe to connect to
    // only the origin, never a path or query
    function preconnectOrigin(item, engineOrigin) {
        if (!item || item.type === 'switch-tab' || item.profile)
            return null;
        if (item.url) {
            try {
                const u = new URL(item.url);
                return (u.protocol === 'http:' || u.protocol === 'https:') ? u.origin : null;
            }
            catch { return null; }
        }
        if (item.type === 'navigate' && item.query) {
            const q = item.query.trim();
            try { return new URL(/^https?:\/\//i.test(q) ? q : 'https://' + q).origin; }
            catch { return null; }
        }
        if (item.type === 'action' || item.type === 'past-search')
            return engineOrigin || null;
        return null;
    }

    // open tabs, then bookmarks, then history, one row per url
    // sources = { tabs: [{ index, url, title }], bookmarks: [{ url, title }], history: [{ url, title }] }
    function ntpSuggestions(query, sources, limit = 6) {
        const q = String(query || '').trim().toLowerCase();
        if (!q)
            return [];
        const out = [];
        const seen = new Set();
        const add = (kind, it) => {
            if (out.length >= limit || !it || !it.url || seen.has(it.url))
                return;
            if (!(String(it.title || '').toLowerCase().includes(q) || String(it.url).toLowerCase().includes(q)))
                return;
            seen.add(it.url);
            out.push(kind === 'tab'
                ? { kind, url: it.url, title: it.title || '', index: it.index }
                : { kind, url: it.url, title: it.title || '' });
        };
        for (const t of (sources && sources.tabs) || []) add('tab', t);
        for (const b of (sources && sources.bookmarks) || []) add('bookmark', b);
        for (const h of (sources && sources.history) || []) add('history', h);
        return out;
    }

    // not deduped, two tabs on the same page are two places to go
    function tabSearchRows(query, tabs, limit = 12) {
        const q = String(query || '').trim().toLowerCase();
        const out = [];
        for (const t of tabs || []) {
            if (out.length >= limit)
                break;
            if (!t || t.index == null)
                continue;
            if (q && !(String(t.title || '').toLowerCase().includes(q) || String(t.url || '').toLowerCase().includes(q)))
                continue;
            out.push({ kind: 'tab', url: t.url || '', title: t.title || '', index: t.index });
        }
        return out;
    }


    // every typed word has to match somewhere in the label or keywords, in any order
    // returns nothing for an empty query
    function commandRows(query, actions, limit = 5) {
        const words = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length)
            return [];
        const scored = [];
        for (const a of actions || []) {
            if (!a || !a.id || !a.label)
                continue;
            const label = String(a.label).toLowerCase();
            const hay = label + ' ' + String(a.keywords || '').toLowerCase();
            if (!words.every(w => hay.includes(w)))
                continue;
            const starts = words.every(w => label.startsWith(w) || label.includes(' ' + w));
            scored.push({ a, score: label.startsWith(words[0]) ? 0 : starts ? 1 : 2 });
        }
        scored.sort((x, y) => x.score - y.score);
        return scored.slice(0, limit).map(({ a }) => ({
            kind: 'cmd', id: a.id, title: a.label, url: '', accelerator: a.accelerator || '',
        }));
    }


    // "session" lists all of them, nothing for an empty query
    // shelf = { archive: [{ id, url, title, at }], sessions: [{ id, name, at, tabs }] }
    function shelfRows(query, shelf, limit = 6) {
        const words = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
        if (!words.length || !shelf)
            return [];
        const has = (hay) => words.every(w => hay.includes(w));
        const out = [];
        const wantsSessions = words.every(w => 'sessions'.startsWith(w) || 'saved'.startsWith(w));
        for (const s of shelf.sessions || []) {
            if (!s || !s.id || !Array.isArray(s.tabs))
                continue;
            const hay = (String(s.name || '') + ' ' + s.tabs.map(t => (t.title || '') + ' ' + (t.url || '')).join(' ')).toLowerCase();
            if (wantsSessions || has(hay))
                out.push({ kind: 'session', id: s.id, title: s.name || 'Session', url: '', count: s.tabs.length, at: s.at || 0 });
        }
        for (const a of shelf.archive || []) {
            if (!a || !a.id || !a.url)
                continue;
            if (has((String(a.title || '') + ' ' + a.url).toLowerCase()))
                out.push({ kind: 'archived', id: a.id, title: a.title || '', url: a.url, at: a.at || 0 });
        }
        return out.slice(0, limit);
    }

    function timeAgo(at, now = Date.now(), locale = 'en') {
        const s = Math.max(0, Math.round((now - (at || now)) / 1000));
        let rtf;
        try { rtf = new Intl.RelativeTimeFormat(locale || 'en', { numeric: 'auto' }); }
        catch (e) { rtf = new Intl.RelativeTimeFormat('en', { numeric: 'auto' }); }
        if (s < 60) return rtf.format(0, 'second');
        if (s < 3600) return rtf.format(-Math.floor(s / 60), 'minute');
        if (s < 86400) return rtf.format(-Math.floor(s / 3600), 'hour');
        return rtf.format(-Math.floor(s / 86400), 'day');
    }

    // your own tiles, then Essentials, then most visited
    // `hidden` only applies to the last two
    function ntpTiles(config, sources, max = 10) {
        const hidden = new Set((config && config.hidden) || []);
        const seen = new Set();
        const out = [];
        const add = (source, it, honourHidden) => {
            if (out.length >= max || !it || !it.url || seen.has(it.url))
                return;
            if (honourHidden && hidden.has(it.url))
                return;
            seen.add(it.url);
            out.push({ source, url: it.url, title: it.title || '' });
        };
        for (const t of (config && config.tiles) || []) add('custom', t, false);
        for (const e of (sources && sources.essentials) || []) add('essential', e, true);
        for (const f of (sources && sources.frequent) || []) add('frequent', f, true);
        return out;
    }

    // '' if it's a search or not http(s)
    function tileUrl(text) {
        const t = String(text || '').trim();
        if (!t)
            return '';
        let candidate = t;
        if (!/^[a-z][a-z0-9+.-]*:/i.test(t)) {
            if (/\s/.test(t) || !t.includes('.'))
                return '';
            candidate = 'https://' + t;
        }
        try {
            const u = new URL(candidate);
            return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname ? u.href : '';
        }
        catch { return ''; }
    }

    // did-fail-load error code -> text, `key` is used for the translations
    // (error.<key>.title and .detail)
    const ERROR_COPY = {
        notFound: ['This site can’t be found', 'Check the address for typos, or try again in a moment.'],
        offline: ['You’re offline', 'Check your Wi-Fi or network cable, then try again.'],
        timedOut: ['This site took too long to respond', 'It may be busy. Try again in a moment.'],
        interrupted: ['The connection was interrupted', 'Try again. If it keeps happening, the site may be down.'],
        redirects: ['This page keeps redirecting', 'Clearing this site’s cookies sometimes fixes it.'],
        default: ['This page couldn’t load', 'Try again.'],
    };
    const ERROR_KEY_BY_CODE = {
        '-105': 'notFound', '-3': 'notFound',
        '-106': 'offline', '-2': 'offline', '-100': 'offline',
        '-7': 'timedOut', '-118': 'timedOut',
        '-102': 'interrupted', '-101': 'interrupted', '-6': 'interrupted',
        '-310': 'redirects',
    };
    function errorCopy(code) {
        const key = ERROR_KEY_BY_CODE[String(code)] || 'default';
        const [title, detail] = ERROR_COPY[key];
        return { key, title, detail };
    }

    // reorders just these tabs, everything else keeps its place
    // unknown indexes and duplicates are ignored
    function mergeOrder(full, partial) {
        const inFull = new Set(full);
        const seen = new Set();
        const wanted = [];
        for (const i of partial || []) {
            if (inFull.has(i) && !seen.has(i)) {
                seen.add(i);
                wanted.push(i);
            }
        }
        let k = 0;
        return full.map(i => (seen.has(i) ? wanted[k++] : i));
    }

    // no path and no query
    function isRootPage(url) {
        try {
            const u = new URL(url);
            return (u.pathname === '/' || u.pathname === '') && !u.search;
        }
        catch {
            return false;
        }
    }
    // "en.wikipedia.org" -> "Wikipedia", "bbc.co.uk" -> "Bbc"
    function siteName(host) {
        // an IP has no name
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host || '') || String(host || '').includes(':'))
            return host;
        const labels = String(host || '').toLowerCase().replace(/^www\./, '').split('.').filter(Boolean);
        if (labels.length < 2)
            return host || '';
        let i = labels.length - 2;
        if (i > 0 && labels[i].length <= 3 && ['co', 'com', 'org', 'net', 'gov', 'ac', 'edu', 'ne', 'or'].includes(labels[i]))
            i--;
        const name = labels[i];
        return name.charAt(0).toUpperCase() + name.slice(1);
    }
    function mostVisited(history, n = 8, exclude = null) {
        const pages = new Map();
        (history || []).forEach((e, i) => {
            if (!e || !/^https?:/i.test(e.url || ''))
                return;
            if (exclude && exclude.has(e.url))
                return;
            // sign-in pages and redirects aren't worth a tile
            if (isLowValueMatch(e.url, 2))
                return;
            let host;
            try {
                const u = new URL(e.url);
                if (/\/search$/.test(u.pathname) && u.searchParams.has('q'))
                    return;
                host = u.hostname.toLowerCase().replace(/^www\./, '');
            }
            catch { return; }
            // typed visits count more and old ones less, no count = one visit
            const visits = Math.max(1, Number(e.visitCount) || 0);
            const typed = Math.max(0, Number(e.typedCount) || 0);
            const age = e.timestamp ? (Date.now() - Date.parse(e.timestamp)) / 86400000 : 0;
            const fade = !(age >= 0) ? 1 : age < 4 ? 1 : age < 14 ? 0.7 : age < 31 ? 0.5 : age < 90 ? 0.3 : 0.1;
            const weight = (visits + 4 * typed) * fade;
            const s = pages.get(e.url);
            if (s)
                s.count += weight;
            else
                pages.set(e.url, { url: e.url, title: e.title || '', host, count: weight, first: i });
        });
        const byCount = (a, b) => (b.count - a.count) || (a.first - b.first);
        const sites = new Map();
        for (const p of [...pages.values()].sort(byCount)) {
            const site = sites.get(p.host);
            const isRoot = isRootPage(p.url);
            if (site) {
                site.count += p.count;
                site.first = Math.min(site.first, p.first);
                if (isRoot && !site.root)
                    site.root = p;
            }
            else
                sites.set(p.host, { ...p, best: p, root: isRoot ? p : null });
        }
        // one tile per site, opens the front page
        // unless you mostly go to one page there, e.g. an inbox
        return [...sites.values()]
            .sort(byCount)
            .slice(0, n)
            .map((site) => {
                if (site.best.count >= 0.6 * site.count || site.root === site.best)
                    return { url: site.best.url, title: site.best.title || siteName(site.host) };
                let origin = site.best.url;
                try { origin = new URL(site.best.url).origin + '/'; }
                catch { /* keep the page */ }
                return site.root
                    ? { url: site.root.url, title: site.root.title || siteName(site.host) }
                    : { url: origin, title: siteName(site.host) };
            });
    }

    // '' if it isn't local. localhost, 127.x, [::1], *.localhost, *.test and *.local count
    function devHost(url) {
        let u;
        try { u = new URL(String(url || '')); }
        catch { return ''; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return '';
        const h = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (h === 'localhost' || h === '::1' || h === '0.0.0.0' || /^127(\.\d{1,3}){3}$/.test(h))
            return h;
        return ['.localhost', '.test', '.local'].some((s) => h.endsWith(s)) ? h : '';
    }

    return {
        devHost, inkOn, brandColor,
        throttle, looksLikeUrl, normalizeUrl, isLowValueMatch,
        urlDisplayParts, keywordEngine, searchUrl, exactSearchUrl, toNavigableUrl,
        sidebarLimits, clampSidebarWidth, suggestionKey, reindexActive, preconnectOrigin,
        ntpSuggestions, mostVisited, tabSearchRows, commandRows, shelfRows, timeAgo, ntpTiles, tileUrl, mergeOrder, errorCopy,
    };
});
