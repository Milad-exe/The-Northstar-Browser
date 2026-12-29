// short url for lists: host + first path segment, e.g. youtube.com/watch
// anything that isn't http(s) is returned as is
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

    // punycode decoder, RFC 3492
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

    // only decode a label if it can't be mistaken for Latin, a Cyrillic "аррӏе" looks just like apple
    // everything else stays xn--
    const SAFE_SCRIPTS = [/^[\p{Script=Latin}\d-]+$/u, /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\u30fc\d-]+$/u,
        /^[\p{Script=Hangul}\d-]+$/u, /^[\p{Script=Arabic}\d-]+$/u, /^[\p{Script=Hebrew}\d-]+$/u,
        /^[\p{Script=Thai}\d-]+$/u, /^[\p{Script=Devanagari}\d-]+$/u, /^[\p{Script=Bengali}\d-]+$/u,
        /^[\p{Script=Tamil}\d-]+$/u, /^[\p{Script=Georgian}\d-]+$/u, /^[\p{Script=Ethiopic}\d-]+$/u];
    const lookalikeFree = name => SAFE_SCRIPTS.some(re => re.test(name));

    // xn--bcher-kva.example -> bücher.example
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

    // decodes the host and any non-ASCII in the rest (?q=%E6%97%A5 -> ?q=日)
    // escaped ASCII like %20 stays, otherwise it could turn into a different address
    function humanUrl(raw) {
        const s = String(raw == null ? '' : raw);
        const m = s.match(/^(https?:\/\/(?:[^/?#@]*@)?)([^/?#:]+)([\s\S]*)$/i);
        if (!m)
            return s;
        const rest = m[3].replace(/(?:%[89a-f][0-9a-f])+/gi, (seq) => {
            try {
                const text = decodeURIComponent(seq);
                // never decode invisible or direction-changing characters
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
        catch { /* malformed escape, show it as is */ }
        return seg ? `${host}/${seg}` : host;
    }

    // falls back to the host when there's no real title, a url never counts as one
    function rowText(title, url) {
        const d = displayUrl(url);
        const t = String(title || '').trim();
        if (t && t !== url && t !== d)
            return { primary: t, secondary: d };
        let host = '';
        try { const u = new URL(url); if (/^https?:$/.test(u.protocol)) host = u.host.toLowerCase().replace(/^www\./, ''); }
        catch { /* not a web url */ }
        if (!host)
            return { primary: d || String(url || ''), secondary: '' };
        return { primary: host, secondary: d.startsWith(host) ? d.slice(host.length) : d };
    }

    // 'match': bold the part you typed (page rows)
    // 'completion': bold the part you didn't type (search rows)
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
