'use strict';
module.exports = ({ test, assert, root, path, tabsWith }) => {
    const { add: addTab } = require(path.join(root, 'features/tabs/tab-record'));

    const { TabSleeper } = require('../../features/tabs/sleep');

    function stubTabs(overrides = {}) {
        const now = Date.now();
        const tab = (props) => ({
            slept: false, lazyLoaded: true, hasPlayingMedia: false,
            webContents: {
                isDestroyed: () => false, isCrashed: () => false,
                isCurrentlyAudible: () => false, isDevToolsOpened: () => false,
                forcefullyCrashRenderer() { this._crashed = true; },
            },
            ...props,
        });
        const tabs = tabsWith({}, {
            mainWindow: { isDestroyed: () => false },
            persistence: { get: (k) => (k === 'tabSleepMinutes' ? 30 : undefined) },
            activeTabIndex: 0,
            ...overrides,
        });
        tabs._mk = tab;
        return tabs;
    }

    test('the sleeper discards an idle background web tab', () => {
        const t = stubTabs();
        const tab = t._mk({});
        addTab(t, 1, tab, { url: 'https://example.com', lastActive: Date.now() - 60 * 60_000 }); // an hour ago
        new TabSleeper(t).scan();
        assert.strictEqual(tab.slept, true, 'a stale background tab is slept');
    });

    test('the sleeper never sleeps the active tab', () => {
        const t = stubTabs({ activeTabIndex: 1 });
        const tab = t._mk({});
        addTab(t, 1, tab, { url: 'https://example.com', lastActive: Date.now() - 60 * 60_000 });
        new TabSleeper(t).scan();
        assert.strictEqual(tab.slept, false);
    });

    test('the sleeper never sleeps a pinned, audible, or recently-active tab', () => {
        for (const setup of [
            (t, tab) => t.updateTab(1, { pinned: true }),
            (t, tab) => { tab.webContents.isCurrentlyAudible = () => true; },
            (t, tab) => t.updateTab(1, { lastActive: Date.now() }), // just now
            (t, tab) => t.updateTab(1, { url: 'northstar://settings' }), // not a web page
        ]) {
            const t = stubTabs();
            const tab = t._mk({});
            addTab(t, 1, tab, { url: 'https://example.com', lastActive: Date.now() - 60 * 60_000 });
            setup(t, tab);
            new TabSleeper(t).scan();
            assert.strictEqual(tab.slept, false, 'protected tab was slept anyway');
        }
    });

    test('sleeping is skippable by setting, and stops when the window is gone', () => {
        const off = stubTabs({ persistence: { get: (k) => (k === 'tabSleepEnabled' ? false : 30) } });
        const tab = off._mk({});
        addTab(off, 1, tab, { url: 'https://e.example', lastActive: 0 });
        new TabSleeper(off).scan();
        assert.strictEqual(tab.slept, false, 'the setting turns sleeping off');

        const gone = stubTabs({ mainWindow: { isDestroyed: () => true } });
        const s = new TabSleeper(gone); s.start();
        s.scan();
        assert.strictEqual(s.timer, null, 'a destroyed window stops the scan');
    });

    // one tab that would be put to sleep, each test adds a reason not to
    function staleTab(overrides = {}) {
        const t = stubTabs(overrides);
        const tab = t._mk(overrides.tabProps || {});
        addTab(t, 1, tab, { url: overrides.url || 'https://example.com', lastActive: Date.now() - 60 * 60_000 });
        return { t, tab };
    }

    test('a tab with half-typed form text is never slept', () => {
        const { t, tab } = staleTab({ tabProps: { dirty: true } });
        new TabSleeper(t).scan();
        assert.strictEqual(tab.slept, false, 'kUserEdits: a dirty page keeps its process');
    });

    test('a tab capturing camera/mic/screen is never slept', () => {
        const { t, tab } = staleTab({ tabProps: { capturing: new Set(['video']) } });
        new TabSleeper(t).scan();
        assert.strictEqual(tab.slept, false, 'kCapturing*: a live capture keeps the tab awake');
    });

    test('a tab in Picture-in-Picture is never slept', () => {
        const { t, tab } = staleTab({ tabProps: { inPiP: true } });
        new TabSleeper(t).scan();
        assert.strictEqual(tab.slept, false, 'kPictureInPicture');
    });

    test('recently-audible is a 60 s window, not forever', () => {
        const recent = staleTab({ tabProps: { lastAudibleAt: Date.now() - 30_000 } });
        new TabSleeper(recent.t).scan();
        assert.strictEqual(recent.tab.slept, false, 'stopped 30 s ago → still protected');

        const old = staleTab({ tabProps: { lastAudibleAt: Date.now() - 90_000 } });
        new TabSleeper(old.t).scan();
        assert.strictEqual(old.tab.slept, true, 'stopped 90 s ago → eligible again');
    });

    test('a tab whose origin may show notifications is never slept', () => {
        const { t, tab } = staleTab({
            url: 'https://chat.example.com/room',
            sitePermissions: {
                originOf: (u) => { try { return new URL(u).origin; } catch { return null; } },
                state: (origin, name) => (name === 'notifications' && origin === 'https://chat.example.com' ? 'allow' : 'ask'),
            },
        });
        new TabSleeper(t).scan();
        assert.strictEqual(tab.slept, false, 'kNotificationsEnabled: a granted origin keeps running');
    });
};
