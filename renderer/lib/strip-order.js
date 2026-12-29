/**
 * Browser chrome — tab strip order and folder grouping, as pure functions.
 *
 * Split out of renderer/renderer.js so the ordering rules can be required by
 * the unit tests (hence the UMD-ish wrapper, as in util.js). Nothing here
 * reads shared chrome state: callers pass the rows and the folder data in.
 *
 * A "row" is a tab button: anything with `classList.contains(name)` and
 * `dataset.index` (a stringified tab index). Folder assignment is the chrome's
 * `folderState.assign` (Map: tab index → folder id).
 */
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

    /**
     * The order the tabs are DRAWN in, top to bottom — what Ctrl+1–9 and
     * Ctrl+Tab follow.
     * @param {Iterable<object>} rows  tab buttons in DOM order
     * @returns {number[]}
     */
    function drawnOrder(rows) {
        return [...rows].map((btn) => parseInt(btn.dataset.index, 10));
    }

    /**
     * Rows grouped by the folder they are assigned to, each bucket in row
     * order. Rows in no folder are left out.
     * @param {Iterable<object>} rows
     * @param {Map<number, string>} assign  tab index → folder id
     * @returns {Map<string, object[]>}
     */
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

    /**
     * Folders keyed by their parent id (null for top level), each list in the
     * folders' own order. One whose parent isn't in the list is top level, or
     * it and its tabs would not be drawn at all.
     * @param {{ id: string, parent?: string | null }[]} folders
     * @returns {Map<string | null, object[]>}
     */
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

    /**
     * The media indicator each folder's chip carries: the loudest of its shown
     * members. Recording (mic, camera) outranks audio, and the first recording
     * member found wins; otherwise a later audible member replaces a muted one.
     * Members that are another space's tab or an Essential have no row here
     * and do not count.
     * @param {Map<number, string>} assign  tab index → folder id
     * @param {Map<number, object>} rowsByIndex  tab index → tab button
     * @returns {Map<string, string>} folder id → 'mic' | 'camera' | 'audio' | 'muted'
     */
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
