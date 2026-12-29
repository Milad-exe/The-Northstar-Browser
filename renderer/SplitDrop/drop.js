(() => {
    'use strict';
    // share of the page along each edge that splits, the middle does nothing
    // same value as DROP_EDGE in ipc/tabs-drag.js
    const EDGE = 0.32;
    let zone = null;
    const setZone = (z) => {
        zone = z;
        if (z)
            document.body.dataset.zone = z;
        else
            delete document.body.dataset.zone;
    };
    const zoneAt = (x, y) => {
        const w = window.innerWidth, h = window.innerHeight;
        if (!w || !h)
            return null;
        const fx = x / w, fy = y / h;
        const d = { left: fx, right: 1 - fx, top: fy, bottom: 1 - fy };
        let best = null;
        for (const k of Object.keys(d))
            if (best === null || d[k] < d[best])
                best = k;
        return d[best] <= EDGE ? best : null;
    };
    // the drag starts in the chrome, so there's never a pointerdown here
    document.addEventListener('pointermove', (e) => {
        document.body.classList.add('armed');
        setZone(zoneAt(e.clientX, e.clientY));
    });
    document.addEventListener('pointerup', (e) => {
        window.splitDrop.drop(zoneAt(e.clientX, e.clientY));
    });
    document.addEventListener('pointerleave', () => {
        document.body.classList.remove('armed');
        setZone(null);
    });
    document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape')
            window.splitDrop.cancel();
    });
    // a drag from another window sends no pointer events here, so main tells us the zone
    window.splitDrop.onHint?.((z) => {
        document.body.classList.add('armed');
        setZone(z);
    });
    // the view is reused between drags
    window.splitDrop.onReset?.(() => {
        document.body.classList.remove('armed');
        setZone(null);
    });
})();
