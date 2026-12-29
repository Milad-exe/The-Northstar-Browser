'use strict';
// "Always mute this site" (features/site-mute.js).
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const sm = require(path.join(root, 'features/site-mute'));
    const store = () => { const d = {}; return { get: (k) => d[k], set: (k, v) => { d[k] = v; } }; };
    const fakeWc = (url, muted = false) => ({ url, muted, getURL() { return this.url; }, isAudioMuted() { return this.muted; }, setAudioMuted(v) { this.muted = v; }, isDestroyed: () => false });
    const fakeTabs = (wcs) => tabsWith(wcs.map((wc) => ({ view: { webContents: wc } })), { sendMediaIndicators() { } });
    test('site mute: the rule mutes the site and lifts only its own mute', () => {
        const p = store(); sm._reset(p);
        p.set('mutedSites', ['example.com']);
        const wc = fakeWc('https://www.example.com/a'), tabs = fakeTabs([wc]);
        sm.apply(tabs, wc);
        assert.strictEqual(wc.muted, true, 'www. is the same site');
        wc.url = 'https://other.org/';
        sm.apply(tabs, wc);
        assert.strictEqual(wc.muted, false, 'leaving the site unmutes');
        const manual = fakeWc('https://other.org/', true);
        sm.apply(fakeTabs([manual]), manual);
        assert.strictEqual(manual.muted, true, 'a hand mute stays');
    });
    test('site mute: only web pages have a site', () => {
        assert.strictEqual(sm.hostKey('northstar://home'), '');
        assert.strictEqual(sm.hostKey('file:///C:/a.html'), '');
        assert.strictEqual(sm.hostKey('https://WWW.Example.com:8443/x'), 'example.com');
    });
};
