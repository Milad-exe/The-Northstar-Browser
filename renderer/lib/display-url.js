/**
 * displayUrl — how a URL is SHOWN in lists (ui-polish U1-5, principles §4):
 * host + the first path segment, e.g. `youtube.com/watch`. No scheme, no
 * `www.`, no query or fragment; the full URL belongs in a tooltip. Used by the
 * new-tab page, History and the address-bar dropdown so they agree.
 *
 * Non-web URLs (northstar://, file:, data:) and anything unparseable come back
 * unchanged — there is no "host" to show for them.
 *
 * Same UMD-ish wrapper as util.js: pages read window.Northstar.displayUrl,
 * tests/unit.js requires this file directly.
 */
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports)
        module.exports = api;
    root.Northstar = root.Northstar || {};
    root.Northstar.displayUrl = api.displayUrl;
    root.Northstar.rowText = api.rowText;
    root.Northstar.humanUrl = api.humanUrl;
    root.Northstar.emphasis = api.emphasis;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    // RFC 3492 decoder, for showing an xn-- label as the name it spells.
    function punyDecode(input) {
        const base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700;
        const out = [];
        let n = 128, i = 0, bias = 72;
        const d = input.lastIndexOf('-');
        for (let j = 0; j < Math.max(d, 0); j++) {
            if (input.charCodeAt(j) >= 0x80) throw new Error('not basic');
            out.push(input.charCodeAt(j));
        }
        const adapt = (delta, num, first) => {
            delta = first ? Math.floor(delta / damp) : delta >> 1;
            delta += Math.floor(delta / num);
            let k = 0;
            for (; delta > ((base - tMin) * tMax) >> 1; k += base)
                delta = Math.floor(delta / (base - tMin));
            return k + Math.floor((base - tMin + 1) * delta / (delta + skew));
        };
        for (let pos = d > 0 ? d + 1 : 0; pos < input.length;) {
            const oldi = i;
            for (let w = 1, k = base; ; k += base) {
                if (pos >= input.length) throw new Error('bad input');
                const c = input.charCodeAt(pos++);
                const digit = c - 48 < 10 ? c - 22 : c - 65 < 26 ? c - 65 : c - 97 < 26 ? c - 97 : base;
                if (digit >= base) throw new Error('bad digit');
                i += digit * w;
                const t = k <= bias ? tMin : k >= bias + tMax ? tMax : k - bias;
                if (digit < t) break;
                w *= base - t;
            }
            bias = adapt(i - oldi, out.length + 1, oldi === 0);
            n += Math.floor(i / (out.length + 1));
            i %= out.length + 1;
            out.splice(i++, 0, n);
        }
        return String.fromCodePoint(...out);
    }

    // A label is shown decoded only when it is ONE script that can't pass for
    // Latin: Cyrillic "аррӏе" would read as apple, so Cyrillic, Greek and the
    // other lookalike scripts, and any mix of scripts, stay as xn--.
    const SAFE_SCRIPTS = [/^[\p{Script=Latin}\d-]+$/u, /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\d-]+$/u,
        /^[\p{Script=Hangul}\d-]+$/u, /^[\p{Script=Arabic}\d-]+$/u, /^[\p{Script=Hebrew}\d-]+$/u,
        /^[\p{Script=Thai}\d-]+$/u, /^[\p{Script=Devanagari}\d-]+$/u, /^[\p{Script=Bengali}\d-]+$/u,
        /^[\p{Script=Tamil}\d-]+$/u, /^[\p{Script=Georgian}\d-]+$/u, /^[\p{Script=Ethiopic}\d-]+$/u];
    const lookalikeFree = name => SAFE_SCRIPTS.some(re => re.test(name));

    /** A host as people write it: xn--bcher-kva.example → bücher.example. */
    function unicodeHost(host) {
        return String(host || '').split('.').map((label) => {
            if (!/^xn--/i.test(label))
                return label;
            try {
                const name = punyDecode(label.slice(4).toLowerCase());
                return lookalikeFree(name) ? name : label;
            }
            catch { return label; }
        }).join('.');
    }

    /**
     * The full URL as the address bar shows it: the host in its own script and
     * escaped non-ASCII text in the path, query and fragment decoded
     * (?q=%E6%97%A5 → ?q=日). Escaped ASCII (%20, %2F, %3F…) stays escaped, so
     * the text still means the same address when you press Enter on it.
     */
    function humanUrl(raw) {
        const s = String(raw == null ? '' : raw);
        const m = s.match(/^(https?:\/\/(?:[^/?#@]*@)?)([^/?#:]+)([\s\S]*)$/i);
        if (!m)
            return s;
        const rest = m[3].replace(/(?:%[89a-f][0-9a-f])+/gi, (seq) => {
            try {
                const text = decodeURIComponent(seq);
                // Never reveal invisible or direction-changing characters.
                return /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/.test(text) ? seq : text;
            }
            catch { return seq; }
        });
        return m[1] + unicodeHost(m[2]) + rest;
    }

    function displayUrl(raw) {
        const s = String(raw == null ? '' : raw).trim();
        if (!s)
            return '';
        let u;
        try { u = new URL(s); }
        catch { return s; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return s;
        const host = unicodeHost(u.host.toLowerCase().replace(/^www\./, ''));
        const first = u.pathname.split('/').find(Boolean) || '';
        let seg = first;
        try { seg = decodeURIComponent(first); }
        catch { /* malformed escape: show it as written */ }
        return seg ? `${host}/${seg}` : host;
    }

    /**
     * A list row's two lines from a page's title and URL: the title, then
     * displayUrl. With no real title (missing, or just the URL again) the host
     * is the title and the path the secondary line — a URL is never a title.
     */
    function rowText(title, url) {
        const d = displayUrl(url);
        const t = String(title || '').trim();
        if (t && t !== url && t !== d)
            return { primary: t, secondary: d };
        let host = '';
        try { const u = new URL(url); if (/^https?:$/.test(u.protocol)) host = u.host.toLowerCase().replace(/^www\./, ''); }
        catch { /* not a web URL */ }
        if (!host)
            return { primary: d || String(url || ''), secondary: '' };
        return { primary: host, secondary: d.startsWith(host) ? d.slice(host.length) : d };
    }

    /**
     * Which parts of a suggestion's text to set in bold, as segments
     * [{ text, strong }]. Two rules, as a native address bar uses them:
     *   'match'      — a page row (title / URL): the characters you typed are
     *                  bold, so you can see WHY the row matched.
     *   'completion' — a search row: what the suggestion ADDS to your text is
     *                  bold; the part you already typed stays regular.
     * Case-insensitive, first occurrence only. No match → nothing bold for a
     * page row, everything bold for a search row (all of it is new).
     */
    function emphasis(text, query, mode) {
        const t = String(text == null ? '' : text);
        const q = String(query == null ? '' : query).trim().toLowerCase();
        const completion = mode === 'completion';
        const i = q ? t.toLowerCase().indexOf(q) : -1;
        if (i === -1)
            return t ? [{ text: t, strong: completion && !!q }] : [];
        const out = [];
        const push = (s, strong) => { if (s) out.push({ text: s, strong }); };
        push(t.slice(0, i), completion);
        push(t.slice(i, i + q.length), !completion);
        push(t.slice(i + q.length), completion);
        return out;
    }

    return { displayUrl, rowText, emphasis, humanUrl, unicodeHost };
});
