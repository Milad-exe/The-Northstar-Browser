// shows the first letter of the host until the saved icon loads
(() => {
    'use strict';

    window.Northstar = window.Northstar || {};

    // `page` is only used for logging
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
