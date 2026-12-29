// the strings come with the settings payload since the chrome needs them during startup
// the html has the English text, so that's what shows if a translation is missing
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports)
        module.exports = api;
    root.Northstar = root.Northstar || {};
    root.Northstar.i18n = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    let strings = {};
    // pages that only format things never call init(), so use the OS locale
    let locale = (typeof navigator !== 'undefined' && navigator.language) || 'en';

    function init({ catalogue, locale: loc } = {}) {
        strings = catalogue || {};
        locale = loc || (typeof navigator !== 'undefined' ? navigator.language : 'en') || 'en';
        return locale;
    }

    // returns the key if it's unknown
    function t(key, vars) {
        const value = strings[key] ?? key;
        if (!vars)
            return value;
        return String(value).replace(/\{(\w+)\}/g, (m, name) => (name in vars ? String(vars[name]) : m));
    }

    // leave the text alone if the key is unknown, the html already has the English
    function apply(scope) {
        const roots = scope || document;
        const has = (key) => key && Object.prototype.hasOwnProperty.call(strings, key);
        for (const el of roots.querySelectorAll('[data-i18n]'))
            if (has(el.dataset.i18n))
                el.textContent = t(el.dataset.i18n);
        for (const el of roots.querySelectorAll('[data-i18n-title]'))
            if (has(el.dataset.i18nTitle))
                el.title = t(el.dataset.i18nTitle);
        for (const el of roots.querySelectorAll('[data-i18n-label]'))
            if (has(el.dataset.i18nLabel))
                el.setAttribute('aria-label', t(el.dataset.i18nLabel));
        for (const el of roots.querySelectorAll('[data-i18n-placeholder]'))
            if (has(el.dataset.i18nPlaceholder))
                el.placeholder = t(el.dataset.i18nPlaceholder);
    }

    const fmt = (kind, opts) => {
        try {
            return new Intl[kind](locale, opts);
        }
        catch {
            return new Intl[kind]('en', opts);
        }
    };

    // 12 or 24 hours, depending on the locale
    function time(date = new Date()) {
        return fmt('DateTimeFormat', { hour: 'numeric', minute: '2-digit' }).format(date);
    }

    function dateTime(date) {
        const d = date instanceof Date ? date : new Date(date);
        return fmt('DateTimeFormat', { dateStyle: 'medium', timeStyle: 'short' }).format(d);
    }

    function date(d) {
        const value = d instanceof Date ? d : new Date(d);
        return fmt('DateTimeFormat', { dateStyle: 'medium' }).format(value);
    }

    // "3 minutes ago", or a date if it's over a week
    function relative(when) {
        const then = when instanceof Date ? when : new Date(when);
        const secs = Math.round((then.getTime() - Date.now()) / 1000);
        const absSecs = Math.abs(secs);
        if (absSecs > 7 * 86400)
            return date(then);
        const units = [['second', 60], ['minute', 60], ['hour', 24], ['day', 7]];
        let value = secs, unit = 'second';
        for (const [name, size] of units) {
            if (Math.abs(value) < size) {
                unit = name;
                break;
            }
            value = Math.round(value / size);
            unit = name === 'day' ? 'week' : units[units.findIndex(u => u[0] === name) + 1][0];
        }
        try {
            return new Intl.RelativeTimeFormat(locale, { numeric: 'auto' }).format(value, unit);
        }
        catch {
            return date(then);
        }
    }

    function number(n, opts) {
        return fmt('NumberFormat', opts).format(Number(n) || 0);
    }

    function bytes(n) {
        const size = Number(n) || 0;
        const units = ['B', 'KB', 'MB', 'GB', 'TB'];
        let i = 0, value = size;
        while (value >= 1024 && i < units.length - 1) {
            value /= 1024;
            i++;
        }
        const digits = i === 0 ? 0 : (value < 10 ? 1 : 0);
        return `${number(value, { minimumFractionDigits: digits, maximumFractionDigits: digits })} ${units[i]}`;
    }

    const currentLocale = () => locale;

    return { init, t, apply, time, date, dateTime, relative, number, bytes, currentLocale };
});
