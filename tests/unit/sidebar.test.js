'use strict';
/** Sidebar width, and the words on shortcuts and permission chips. */
module.exports = ({ test, assert, root, path }) => {
    const chromeUtil = require(path.join(root, 'renderer/lib/util'));

    // ── Sidebar clamp ────────────────────────────────────────────────────────────
    // The drag in the chrome and the main process (which takes over once the
    // pointer is over the page view) MUST agree, or the sidebar keeps shrinking on
    // screen after the page has stopped moving.
    test('the sidebar clamp stops at its minimum however far you drag', () => {
        assert.strictEqual(chromeUtil.clampSidebarWidth(40, 1440), 178);
        assert.strictEqual(chromeUtil.clampSidebarWidth(-500, 1440), 178);
        assert.strictEqual(chromeUtil.clampSidebarWidth(0, 1440), 178);
    });

    test('…and at its maximum', () => {
        assert.strictEqual(chromeUtil.clampSidebarWidth(5000, 1440), 426);
    });

    test('the limits scale with the window but keep absolute floors', () => {
        const wide = chromeUtil.sidebarLimits(2560);
        assert.ok(wide.min > 178 && wide.max > 426, 'a wide window gets a wider band');
        const tiny = chromeUtil.sidebarLimits(600);
        assert.strictEqual(tiny.min, 178, 'never narrower than usable');
        assert.strictEqual(tiny.max, 178, 'a narrow window caps the sidebar at its floor');
        assert.strictEqual(chromeUtil.sidebarLimits(800).max, 200, 'a quarter of a narrow window');
        assert.strictEqual(chromeUtil.sidebarLimits(1100).max, 326, 'the full band from 1100 up');
    });

    test('a width inside the band is left alone', () => {
        assert.strictEqual(chromeUtil.clampSidebarWidth(256, 1440), 256);
    });

    // ── Shortcut hint format (ui-polish U1-1) ────────────────────────────────────
    // One format for every menu: Ctrl+Shift+N on Windows/Linux, ⇧⌘N on macOS,
    // built from an Electron accelerator string in one place.
    test('formatAccelerator renders one hint format per platform', () => {
        const { formatAccelerator: f } = require(path.join(root, 'renderer/lib/keys'));
        assert.strictEqual(f('CmdOrCtrl+Shift+N', 'win32'), 'Ctrl+Shift+N');
        assert.strictEqual(f('CmdOrCtrl+Shift+N', 'darwin'), '⇧⌘N');
        assert.strictEqual(f('CmdOrCtrl+Alt+T', 'linux'), 'Ctrl+Alt+T');
        assert.strictEqual(f('CmdOrCtrl+Alt+T', 'darwin'), '⌥⌘T');
        assert.strictEqual(f('Shift+CmdOrCtrl+t', 'win32'), 'Ctrl+Shift+T', 'modifier order normalised, key upper-cased');
        assert.strictEqual(f('Ctrl+Tab', 'darwin'), '⌃Tab');
        assert.strictEqual(f('Alt+Left', 'win32'), 'Alt+←');
        assert.strictEqual(f('CmdOrCtrl+Plus', 'win32'), 'Ctrl++');
        assert.strictEqual(f('CmdOrCtrl+,', 'win32'), 'Ctrl+,');
        assert.strictEqual(f('F11', 'win32'), 'F11');
        assert.strictEqual(f('', 'win32'), '');
        assert.strictEqual(f(null, 'win32'), '');
        // Electron templates carry their accelerator into the overlay's rows.
        const { toRows } = require(path.join(root, 'features/overlay-menu'));
        const rows = toRows([{ label: 'Reload', accelerator: 'CmdOrCtrl+R' }, { label: 'Plain' }, { type: 'separator' }]);
        assert.strictEqual(rows[0].accelerator, 'CmdOrCtrl+R');
        assert.ok(!('accelerator' in rows[1]));
    });

    // ── Permission chip wording (chrome-ux P2-2) ─────────────────────────────────
    test('permission chip names what was decided', () => {
        const { chipText } = require(path.join(root, 'renderer/lib/permission-icons'));
        assert.strictEqual(chipText('camera', true), 'Camera allowed');
        assert.strictEqual(chipText('microphone', false), 'Microphone blocked');
        assert.strictEqual(chipText('location', true), 'Location allowed');
        assert.strictEqual(chipText('notifications', false), 'Notifications blocked');
        assert.strictEqual(chipText('nonsense', true), 'Permission allowed');
    });

    test('brandColor finds an icon\u2019s hue and leaves grey icons alone', () => {
        const icon = (...runs) => runs.flatMap(([n, ...rgba]) => Array(n).fill(rgba).flat());
        assert.strictEqual(chromeUtil.brandColor(icon([200, 255, 102, 0, 255], [56, 255, 255, 255, 255])), 'rgb(255, 102, 0)');
        assert.strictEqual(chromeUtil.brandColor(icon([100, 20, 20, 20, 255], [156, 240, 240, 240, 255])), null, 'black and white');
        assert.strictEqual(chromeUtil.brandColor(icon([250, 255, 0, 0, 0], [6, 10, 10, 10, 255])), null, 'transparent pixels do not count');
        assert.strictEqual(chromeUtil.brandColor([]), null);
    });

    // ── Shortcut rebinds (P1-7) ──────────────────────────────────────────────────
    // Compact moves off Ctrl+Shift+C (inspect element) to Ctrl+\. The
    // produced-character matcher keys off input.key, so pin the new combo and that
    // the old one no longer fires it.
    test('compact mode binds to Ctrl+\\, not Ctrl+Shift+C', () => {
        const Shortcuts = require(path.join(root, 'features/shortcuts'));
        const match = (input, accel) => Shortcuts.prototype.matchesAccelerator.call({}, input, accel);
        const base = { meta: false, control: true, shift: false, alt: false };
        assert.ok(match({ ...base, key: '\\' }, 'CmdOrCtrl+\\'), 'Ctrl+\\ triggers compact');
        assert.ok(!match({ ...base, shift: true, key: 'C' }, 'CmdOrCtrl+\\'), 'Ctrl+Shift+C no longer does');
        assert.ok(!match({ ...base, key: '\\' }, 'CmdOrCtrl+Shift+C'), 'the old binding is gone');
    });
};
