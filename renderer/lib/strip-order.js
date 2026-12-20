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
 *
 * The sidebar is the strip turned on its side — left → right there is
 * bottom → top here — so it holds each run of tabs (the loose tabs, each
 * folder's tabs) in REVERSE; the pinned block keeps its order. Main's tabOrder
 * is always strip order: stripOrder() converts what the sidebar holds back to
 * it, and flipRuns() turns the runs over when the layout changes.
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

    const PINNED = 'pinned';
    const LOOSE = 'loose';

    const tabIndexOf = (btn) => +btn.dataset.index;

    /**
     * Consecutive rows that share a run key: 'pinned', a folder id, or 'loose'.
     * @param {Iterable<object>} rows   tab buttons in drawn order
     * @param {Map<number, string>} assign  tab index → folder id
     * @returns {{ key: string, btns: object[] }[]}
     */
    function tabRuns(rows, assign) {
        const runs = [];
        for (const btn of rows) {
            const key = btn.classList.contains(PINNED) ? PINNED : (assign.get(tabIndexOf(btn)) || LOOSE);
            const last = runs[runs.length - 1];
            if (last && last.key === key) last.btns.push(btn);
            else runs.push({ key, btns: [btn] });
        }
        return runs;
    }

    /**
     * Strip order (main's tabOrder) of what is drawn. In the sidebar every run
     * but the pinned block is held reversed, so it is turned back here.
     * @param {{ key: string, btns: object[] }[]} runs  from tabRuns()
     * @param {boolean} sideways  the tab bar is the sidebar
     * @returns {number[]} tab indexes
     */
    function stripOrder(runs, sideways) {
        const ordered = runs.map((run) => (sideways && run.key !== PINNED ? [...run.btns].reverse() : run.btns));
        return ordered.flat().map(tabIndexOf);
    }

    /**
     * Turn every run but the pinned block over in place, inside `container`.
     * Used when the layout switches between the top strip and the sidebar.
     * @param {{ insertBefore: Function }} container  the rows' parent
     * @param {{ key: string, btns: object[] }[]} runs  from tabRuns()
     */
    function flipRuns(container, runs) {
        for (const run of runs) {
            if (run.key === PINNED || run.btns.length < 2) continue;
            const anchor = run.btns[run.btns.length - 1].nextSibling;
            for (const btn of run.btns.slice().reverse()) container.insertBefore(btn, anchor);
        }
    }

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
     * folders' own order.
     * @param {{ id: string, parent?: string | null }[]} folders
     * @returns {Map<string | null, object[]>}
     */
    function childrenByParent(folders) {
        const children = new Map();
        for (const folder of folders) {
            const parentId = folder.parent || null;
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

    return { tabRuns, stripOrder, flipRuns, drawnOrder, bucketByFolder, childrenByParent, folderIndicators };
});
