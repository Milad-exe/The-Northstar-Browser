'use strict';
/** Downloads: files that need a yes first. */
module.exports = ({ test, assert, electronStub }) => {
    // ── Downloads: dangerous-file confirm (P1-5) ─────────────────────────────────
    // shell.openPath must never run for an executable/script unless the user has
    // explicitly confirmed a second time.
    const downloadManager = require('../../features/download-manager');

    test('the dangerous-file list catches executables and scripts, spares documents', () => {
        for (const n of ['setup.exe', 'a.msi', 'x.bat', 'y.cmd', 'z.com', 's.ps1', 'p.scr',
                         'v.vbs', 'app.js', 'tool.jar', 'disk.dmg', 'pkg.pkg', 'run.sh',
                         'Foo.AppImage', 'lib.deb', 'pkg.rpm'])
            assert.ok(downloadManager.isDangerousFile(n), `${n} should be flagged dangerous`);
        for (const n of ['report.pdf', 'photo.png', 'notes.txt', 'sheet.xlsx', 'archive.zip', 'song.mp3'])
            assert.ok(!downloadManager.isDangerousFile(n), `${n} should be safe`);
        assert.ok(downloadManager.isDangerousFile('SETUP.EXE'), 'extension match is case-insensitive');
        assert.ok(!downloadManager.isDangerousFile(''), 'no name → not dangerous');
    });

    test('openFile refuses a dangerous file until it is confirmed', () => {
        const dm = downloadManager;
        const opened = [];
        electronStub.shell.openPath = (p) => { opened.push(p); return Promise.resolve(''); };
        dm.items.set(901, { id: 901, state: 'completed', savePath: 'C:/dl/evil.exe', filename: 'evil.exe', dangerous: true });
        dm.openFile(901);        // no confirm → refused
        assert.deepStrictEqual(opened, [], 'shell.openPath is never reached for a dangerous file');
        dm.openFile(901, true);  // confirmed → opens
        assert.deepStrictEqual(opened, ['C:/dl/evil.exe'], 'a confirmed dangerous file opens');
        dm.items.set(902, { id: 902, state: 'completed', savePath: 'C:/dl/report.pdf', filename: 'report.pdf', dangerous: false });
        dm.openFile(902);        // safe → opens on the first call
        assert.deepStrictEqual(opened, ['C:/dl/evil.exe', 'C:/dl/report.pdf'], 'a safe file needs no confirm');
        dm.items.delete(901); dm.items.delete(902);
    });

    // Private means silent (chrome-ux rule 8): a private download is listed only in
    // a window that has something private, and is forgotten once nothing private
    // is left open.
    test('private downloads stay out of normal windows and are forgotten', () => {
        const dm = downloadManager;
        dm.items.set(911, { id: 911, state: 'completed', filename: 'a.pdf', startTime: 2, private: false });
        dm.items.set(912, { id: 912, state: 'completed', filename: 'secret.pdf', startTime: 3, private: true });
        assert.deepStrictEqual(dm.getAll().map(r => r.id).filter(i => i > 900), [911], 'a normal window does not list private downloads');
        assert.deepStrictEqual(dm.getAll({ includePrivate: true }).map(r => r.id).filter(i => i > 900), [912, 911]);
        dm.forgetPrivate();
        assert.ok(!dm.items.has(912), 'forgotten once nothing private is open');
        assert.ok(dm.items.has(911), 'normal downloads stay');
        dm.items.delete(911);
    });
};
