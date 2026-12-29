// tab order and folder grouping as plain functions, so the tests can use them
// a "row" is a tab button, `assign` maps a tab index to a folder id
(function (root, factory) {
    'use strict';
    const api = factory();
    if (typeof module === 'object' && module.exports)
        module.exports = api;
    root.Northstar = root.Northstar || {};
    root.Northstar.stripOrder = api;
})(typeof window !== 'undefined' ? window : globalThis, function () {
    'use strict';

    const tabIndexOf = (btn) => +btn.dataset.index;

    // what Ctrl+1-9 and Ctrl+Tab follow
    function drawnOrder(rows) {
        return [...rows].map((btn) => parseInt(btn.dataset.index, 10));
    }

    // folder id -> rows, tabs w/o a folder are left out
    function bucketByFolder(rows, assign) {
        const buckets = new Map();
        for (const btn of rows) {
            const folderId = assign.get(tabIndexOf(btn));
            if (folderId === undefined) continue;
            const bucket = buckets.get(folderId);
            if (bucket) bucket.push(btn);
            else buckets.set(folderId, [btn]);
        }
        return buckets;
    }

    // parent id -> folders, null = top level
    // one with a missing parent counts as top level, otherwise it'd never be drawn
    function childrenByParent(folders) {
        const children = new Map();
        const ids = new Set(folders.map((folder) => folder.id));
        for (const folder of folders) {
            const parentId = ids.has(folder.parent) ? folder.parent : null;
            const list = children.get(parentId);
            if (list) list.push(folder);
            else children.set(parentId, [folder]);
        }
        return children;
    }

    const isRecording = (kind) => kind === 'mic' || kind === 'camera';

    // folder id -> 'mic', 'camera', 'audio' or 'muted'
    // recording beats audio, audio beats muted, hidden tabs don't count
    function folderIndicators(assign, rowsByIndex) {
        const kinds = new Map();
        for (const [index, folderId] of assign) {
            const current = kinds.get(folderId);
            if (isRecording(current)) continue;
            const btn = rowsByIndex.get(index);
            if (!btn || btn.classList.contains('ws-hidden') || btn.classList.contains('is-essential') || !btn._indicator)
                continue;
            if (isRecording(btn._indicator) || !current || current === 'muted')
                kinds.set(folderId, btn._indicator);
        }
        return kinds;
    }

    return { drawnOrder, bucketByFolder, childrenByParent, folderIndicators };
});
