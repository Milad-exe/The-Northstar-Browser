/**
 * A site's icon at the left of a list row (History, Bookmarks): the first
 * letter of its host at once, then the icon we have kept for it, if any.
 */
(() => {
    'use strict';

    window.Northstar = window.Northstar || {};

    /** Add the icon for `host` to `row`. `page` names the caller in the log. */
    window.Northstar.addSiteIcon = async (row, host, page) => {
        const fallback = document.createElement('span');
        fallback.className = 'icon-fallback';
        fallback.textContent = (host || '·').charAt(0).toUpperCase();
        row.appendChild(fallback);
        try {
            const data = await window.faviconCache?.get(host);
            if (!data) return;
            const img = document.createElement('img');
            img.className = 'icon';
            img.src = data;
            img.alt = '';
            fallback.replaceWith(img);
        }
        catch (e) { window.northstarLog?.debug(page, 'favicon: ' + e); }
    };
})();
