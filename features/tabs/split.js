// split view: two tabs next to each other or stacked
// the divider and handles are their own views, nothing in the chrome can draw over a page
'use strict';
const log = require('../log');
const path = require('path');
const { WebContentsView } = require('electron');
const { resolveAppFile } = require('../../app-paths');

const SPLIT_GAP = 6; // px between the panes
const SPLIT_GRIP = 14; // divider, centered on the gap
const SPLIT_HANDLE_W = 108; // handle at the top of a pane
const SPLIT_HANDLE_H = 26;
const SPLIT_MIN = 0.2; // min share of a pane
const SPLIT_MAX = 0.8;
const SPLIT_DROP_IDLE_MS = 8000; // ms to keep the hidden drop zones around

module.exports = {
    _splitHalves() {
        const b = this.getTabBounds();
        const gap = SPLIT_GAP;
        const r = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, this.splitRatio || 0.5));
        if (this.splitOrient === 'col') {
            const h = Math.max(0, Math.round((b.height - gap) * r));
            return [
                { x: b.x, y: b.y, width: b.width, height: h },
                { x: b.x, y: b.y + h + gap, width: b.width, height: Math.max(0, b.height - h - gap) },
            ];
        }
        const w = Math.max(0, Math.round((b.width - gap) * r));
        return [
            { x: b.x, y: b.y, width: w, height: b.height },
            { x: b.x + w + gap, y: b.y, width: Math.max(0, b.width - w - gap), height: b.height },
        ];
    },
    _layoutSplit() {
        if (!this.splitPair)
            return;
        const [l, r] = this.splitPair;
        if (!this.records.has(l) || !this.records.has(r)) {
            this._clearSplit();
            return;
        }
        const halves = this._splitHalves();
        const radius = this._pageRadius();
        const place = (idx, bounds) => {
            const tab = this.tab(idx)?.view;
            if (tab.slept)
                this.sleeper.wake(tab);
            tab.setBounds(bounds);
            try { tab.setBorderRadius(radius); } catch (e) { log.debug('split', 'place', e); }
            tab.setVisible(true);
        };
        place(l, halves[0]);
        place(r, halves[1]);
        this._layoutSplitControls(halves);
        this.raiseFloatingViews();
    },
    _splitControlView(hash) {
        const view = new WebContentsView({
            webPreferences: {
                preload: resolveAppFile('preload/split-preload.js'),
                contextIsolation: true,
                nodeIntegration: false,
            },
        });
        view.setBackgroundColor('#00000000');
        this.mainWindow.contentView.addChildView(view);
        view.webContents.loadFile(resolveAppFile('renderer/SplitBar/index.html'), { hash });
        view.webContents.once('did-finish-load', () => {
            try { view.webContents.send('split:orient', this.splitOrient); } catch (e) { log.debug('split', '_splitControlView', e); }
        });
        return view;
    },
    _sendSplitOrient() {
        for (const v of [this.splitDivider, ...this.splitHandles]) {
            try { v?.webContents.send('split:orient', this.splitOrient); } catch (e) { log.debug('split', '_sendSplitOrient', e); }
        }
    },
    _ensureSplitControls() {
        try {
            if (!this.splitDivider)
                this.splitDivider = this._splitControlView('divider');
            for (let i = 0; i < 2; i++)
                if (!this.splitHandles[i])
                    this.splitHandles[i] = this._splitControlView('pane' + i);
        }
        catch (e) { log.debug('split', '_ensureSplitControls', e); }
    },
    _destroySplitControls() {
        const views = [this.splitDivider, ...this.splitHandles];
        this.splitDivider = null;
        this.splitHandles = [null, null];
        for (const v of views) {
            if (!v)
                continue;
            try { this.mainWindow.contentView.removeChildView(v); } catch (e) { log.debug('split', '_destroySplitControls', e); }
            try { v.webContents.close?.(); } catch (e) { log.debug('split', '_destroySplitControls', e); }
        }
    },
    _layoutSplitControls(halves) {
        this._ensureSplitControls();
        this._sendSplitOrient();
        const gap = SPLIT_GAP;
        const translate = SPLIT_GRIP;
        const [a, b] = halves;
        try {
            if (this.splitOrient === 'col') {
                this.splitDivider?.setBounds({
                    x: a.x, y: Math.round(a.y + a.height + gap / 2 - translate / 2),
                    width: a.width, height: translate,
                });
            }
            else {
                this.splitDivider?.setBounds({
                    x: Math.round(a.x + a.width + gap / 2 - translate / 2), y: a.y,
                    width: translate, height: a.height,
                });
            }
        }
        catch (e) { log.debug('split', '_layoutSplitControls', e); }
        const hw = SPLIT_HANDLE_W, hh = SPLIT_HANDLE_H;
        halves.forEach((p, i) => {
            const w = Math.min(hw, p.width);
            try {
                this.splitHandles[i]?.setBounds({
                    x: Math.round(p.x + (p.width - w) / 2), y: p.y,
                    width: Math.max(0, w), height: Math.min(hh, p.height),
                });
            }
            catch (e) { log.debug('split', '_layoutSplitControls', e); }
        });
    },
    // doesn't change which tab is shown
    _clearSplit() {
        this.splitPair = null;
        // a drag that's still going listens to both panes
        if (this._splitResize) {
            for (const { wc, onInput } of this._splitResize)
                try { wc.removeListener('input-event', onInput); } catch (e) { log.debug('split', '_clearSplit', e); }
            this._splitResize = null;
        }
        this._destroySplitControls();
        try { this.mainWindow.webContents.send('split-changed', null); } catch (e) { log.debug('split', '_clearSplit', e); }
    },
    // `position` is where the ACTIVE tab goes: right, left, bottom or top
    splitWithActive(otherIdx, position = 'right') {
        const a = this.activeTabIndex;
        if (otherIdx == null || otherIdx === a || !this.records.has(otherIdx) || !this.records.has(a))
            return;
        // same space only, and no private tabs
        if ((this.tab(a)?.workspace || '1') !== (this.tab(otherIdx)?.workspace || '1'))
            return;
        if (this.tab(a)?.private || this.tab(otherIdx)?.private)
            return;
        this.splitOrient = (position === 'top' || position === 'bottom') ? 'col' : 'row';
        this.splitRatio = 0.5;
        this.splitPair = (position === 'left' || position === 'top') ? [a, otherIdx] : [otherIdx, a];
        this.showTab(a); // also lays out the split
        this._sendSplitState();
    },
    // the other half is the tab you used before, dragging already switched to this one
    splitDropped(draggedIdx, zone) {
        if (!['left', 'right', 'top', 'bottom'].includes(zone))
            return;
        if (draggedIdx == null || !this.records.has(draggedIdx))
            return;
        const space = this.tab(draggedIdx)?.workspace || '1';
        let partner = null, bestAt = -1;
        for (const [idx] of this.records) {
            if (idx === draggedIdx || (this.tab(idx)?.workspace || '1') !== space)
                continue;
            if (this.tab(idx)?.private || this.tab(draggedIdx)?.private)
                continue;
            const at = this.tab(idx)?.lastActive || 0;
            if (at > bestAt) {
                bestAt = at;
                partner = idx;
            }
        }
        if (partner === null)
            return;
        if (this.activeTabIndex !== draggedIdx)
            this.showTab(draggedIdx);
        this.splitWithActive(partner, zone);
    },
    // the other pane gets what's left
    moveSplitPane(pane, dir) {
        if (!this.splitPair || (pane !== 0 && pane !== 1))
            return;
        if (!['left', 'right', 'top', 'bottom'].includes(dir))
            return;
        const [a, b] = this.splitPair;
        const me = pane === 0 ? a : b, other = pane === 0 ? b : a;
        const wantFirst = (dir === 'left' || dir === 'top');
        const orient = (dir === 'top' || dir === 'bottom') ? 'col' : 'row';
        const next = wantFirst ? [me, other] : [other, me];
        // it's there already
        if (this.splitOrient === orient && next[0] === a && next[1] === b)
            return;
        // keep its size when it changes sides
        if (next[0] !== a)
            this.splitRatio = 1 - this.splitRatio;
        this.splitOrient = orient;
        this.splitPair = next;
        this._layoutSplit();
        this._sendSplitState();
    },
    setSplitRatio(r) {
        if (!this.splitPair || !Number.isFinite(r))
            return;
        const next = Math.min(SPLIT_MAX, Math.max(SPLIT_MIN, r));
        if (Math.abs(next - this.splitRatio) < 0.001)
            return;
        this.splitRatio = next;
        this._layoutSplit();
    },
    _sendSplitState() {
        try {
            this.mainWindow.webContents.send('split-changed', this.splitPair ? this.splitPair.slice() : null);
        }
        catch (e) { log.debug('split', '_sendSplitState', e); }
    },
    closeSplit() {
        if (!this.splitPair)
            return;
        const keep = this.splitPair.includes(this.activeTabIndex) ? this.activeTabIndex : this.splitPair[0];
        this._clearSplit();
        this.showTab(keep);
    },
    isSplit() { return !!this.splitPair; },
    showSplitDrop(draggedIdx) {
        this._dragTabIndex = draggedIdx;
        if (!this.records.size)
            return;
        // creating this takes ~9 ms, so keep it around hidden for the next drag
        clearTimeout(this._splitDropIdle);
        if (this.splitDrop) {
            try {
                this.splitDrop.setBounds(this.getTabBounds());
                this.splitDrop.webContents.send('split-drop:reset');
                this.splitDrop.setVisible(true);
            }
            catch (e) { log.debug('split', 'showSplitDrop', e); }
            this.raiseFloatingViews();
            return;
        }
        try {
            const view = new WebContentsView({
                webPreferences: {
                    preload: resolveAppFile('preload/split-drop-preload.js'),
                    contextIsolation: true,
                    nodeIntegration: false,
                },
            });
            try { view.setBorderRadius(this._pageRadius()); } catch (e) { log.debug('split', 'showSplitDrop', e); }
            view.setBackgroundColor('#00000000');
            this.mainWindow.contentView.addChildView(view);
            view.setBounds(this.getTabBounds());
            view.webContents.loadFile(resolveAppFile('renderer/SplitDrop/index.html'));
            this.splitDrop = view;
            this.raiseFloatingViews();
        }
        catch (e) { log.debug('split', 'showSplitDrop', e); }
    },
    // for a window you're dragging over, it gets no mouse events
    // so the cursor poll in ipc/tabs-drag.js calls this
    hintSplitDrop(zone) {
        let visible = false;
        try { visible = !!this.splitDrop?.getVisible(); }
        catch (e) { log.debug('split', 'hintSplitDrop', e); }
        if (!visible) {
            this.showSplitDrop(null);
            this._splitDropHint = undefined;
        }
        if (this._splitDropHint === (zone || null))
            return; // no change
        this._splitDropHint = zone || null;
        const send = () => {
            try { this.splitDrop?.webContents.send('split-drop:hint', this._splitDropHint); }
            catch (e) { log.debug('split', 'send', e); }
        };
        if (this.splitDrop?.webContents.isLoading())
            this.splitDrop.webContents.once('did-finish-load', send);
        else
            send();
    },
    hideSplitDrop() {
        this._dragTabIndex = null;
        this._splitDropHint = undefined;
        if (!this.splitDrop)
            return;
        const v = this.splitDrop;
        // 0x0 as well, so it can't be in the way of the page
        try { v.setVisible(false); } catch (e) { log.debug('split', 'hideSplitDrop', e); }
        try { v.setBounds({ x: 0, y: 0, width: 0, height: 0 }); } catch (e) { log.debug('split', 'hideSplitDrop', e); }
        clearTimeout(this._splitDropIdle);
        this._splitDropIdle = setTimeout(() => this._destroySplitDrop(), SPLIT_DROP_IDLE_MS);
    },
    _destroySplitDrop() {
        clearTimeout(this._splitDropIdle);
        const v = this.splitDrop;
        this.splitDrop = null;
        if (!v)
            return;
        try { this.mainWindow.contentView.removeChildView(v); } catch (e) { log.debug('split', '_destroySplitDrop', e); }
        try { v.webContents.close?.(); } catch (e) { log.debug('split', '_destroySplitDrop', e); }
    },
    handleSplitDrop(zone) {
        const dragged = this._dragTabIndex;
        this._splitDropAt = Date.now(); // see tab-drag-drop
        this.hideSplitDrop();
        if (dragged != null && zone)
            this.splitDropped(dragged, zone);
    },
    // with the tab you used before this one
    toggleSplit() {
        if (this.splitPair) {
            this.closeSplit();
            return;
        }
        const active = this.activeTabIndex;
        let best = null;
        let bestAt = -1;
        for (const [idx] of this.records) {
            if (idx === active)
                continue;
            // splitWithActive would refuse these
            if ((this.tab(idx)?.workspace || '1') !== (this.tab(active)?.workspace || '1'))
                continue;
            if (this.tab(idx)?.private || this.tab(active)?.private)
                continue;
            const at = this.tab(idx)?.lastActive || 0;
            if (at > bestAt) {
                bestAt = at;
                best = idx;
            }
        }
        if (best !== null)
            this.splitWithActive(best);
    },
};
