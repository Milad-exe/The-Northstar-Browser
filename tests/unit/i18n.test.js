'use strict';
/** Translations. */
module.exports = ({ test, assert, root, path }) => {
    const chromeI18n = require(path.join(root, 'renderer/lib/i18n'));
    const i18n = require(path.join(root, 'features/i18n'));

    // ── Localisation ─────────────────────────────────────────────────────────────
    test('every English string has a Spanish counterpart', () => {
        const en = require(path.join(root, 'locales/en.json')).strings;
        const es = require(path.join(root, 'locales/es.json')).strings;
        const missing = Object.keys(en).filter(k => !(k in es));
        assert.deepStrictEqual(missing, [], 'untranslated keys fall back to English, but the shipped locale should be complete');
        const extra = Object.keys(es).filter(k => !(k in en));
        assert.deepStrictEqual(extra, [], 'a Spanish key with no English source is a typo');
    });

    test('placeholders survive translation', () => {
        const en = require(path.join(root, 'locales/en.json')).strings;
        const es = require(path.join(root, 'locales/es.json')).strings;
        for (const [key, value] of Object.entries(en)) {
            const holes = (value.match(/\{\w+\}/g) || []).sort();
            const theirs = ((es[key] || '').match(/\{\w+\}/g) || []).sort();
            assert.deepStrictEqual(theirs, holes, `${key} must keep the same placeholders`);
        }
    });

    test('a missing key renders as the key, never as blank', () => {
        chromeI18n.init({ catalogue: { 'a.b': 'Hello' }, locale: 'en' });
        assert.strictEqual(chromeI18n.t('a.b'), 'Hello');
        assert.strictEqual(chromeI18n.t('nope.missing'), 'nope.missing');
    });

    test('translation fills placeholders', () => {
        chromeI18n.init({ catalogue: { 'greet': 'Continue to {host} anyway' }, locale: 'en' });
        assert.strictEqual(chromeI18n.t('greet', { host: 'example.com' }), 'Continue to example.com anyway');
    });

    test('the clock follows the locale rather than a fixed 24-hour format', () => {
        const at = new Date('2026-08-17T15:04:00');
        chromeI18n.init({ catalogue: {}, locale: 'en-US' });
        const us = chromeI18n.time(at);
        chromeI18n.init({ catalogue: {}, locale: 'de-DE' });
        const de = chromeI18n.time(at);
        assert.ok(/PM/i.test(us), `expected a 12-hour clock in en-US, got ${us}`);
        assert.ok(!/PM/i.test(de) && de.includes('15'), `expected a 24-hour clock in de-DE, got ${de}`);
    });

    test('file sizes use the locale decimal separator', () => {
        chromeI18n.init({ catalogue: {}, locale: 'en-US' });
        assert.strictEqual(chromeI18n.bytes(1536000), '1.5 MB');
        chromeI18n.init({ catalogue: {}, locale: 'es-ES' });
        assert.strictEqual(chromeI18n.bytes(1536000), '1,5 MB');
        chromeI18n.init({ catalogue: {}, locale: 'en-US' });
        assert.strictEqual(chromeI18n.bytes(512), '512 B', 'bytes stay whole');
    });

    test('locale resolution falls back from a region to its language, then English', () => {
        assert.strictEqual(i18n.resolve('es-419'), 'es');
        assert.strictEqual(i18n.resolve('es'), 'es');
        assert.strictEqual(i18n.resolve('sv-SE'), 'en', 'no catalogue → English, not a blank UI');
    });
};
