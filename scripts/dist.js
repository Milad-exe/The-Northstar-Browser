// npm run dist [mac|win|linux|all] [x64|arm64|universal]
// one electron-builder run per target, so each one gets its own signature
// a .dmg can only be built on macOS
// set SKIP_VMP=1 to build w/o signing, DRM playback won't work then
// code signing uses electron-builder's usual env vars (CSC_LINK, APPLE_ID etc.)
'use strict';

const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const builder = require('electron-builder');
const { Platform, Arch } = builder;

const HOST = process.platform; // 'darwin' | 'win32' | 'linux'
const ROOT = path.join(__dirname, '..');
const STAMP = path.join(ROOT, 'build-stamp.json');

// lets the app report its exact build, see features/build-info.js. removed again after the build
function writeBuildStamp() {
    let commit = 'unknown';
    try { commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT }).toString().trim(); }
    catch (e) { /* not a checkout */ }
    try {
        if (execFileSync('git', ['status', '--porcelain'], { cwd: ROOT }).toString().trim()) commit += '+';
    }
    catch (e) { /* ignore */ }
    fs.writeFileSync(STAMP, JSON.stringify({ commit, builtAt: new Date().toISOString() }, null, 2));
    console.log(`build stamp: ${commit} @ ${new Date().toISOString()}`);
}
function clearBuildStamp() {
    try { fs.unlinkSync(STAMP); } catch (e) { /* already gone */ }
}

// vmp is false for Linux because EVS can only sign macOS and Windows builds
const PLATFORMS = {
    mac:   { label: 'macOS',   target: Platform.MAC,     ext: '.dmg',      buildableOn: ['darwin'],                   arch: ['arm64'], vmp: true },
    win:   { label: 'Windows', target: Platform.WINDOWS, ext: '.exe',      buildableOn: ['darwin', 'linux', 'win32'], arch: ['x64'],   vmp: true },
    linux: { label: 'Linux',   target: Platform.LINUX,   ext: '.AppImage', buildableOn: ['darwin', 'linux', 'win32'], arch: ['x64'],   vmp: false },
};

function resolvePython() {
    for (const cmd of [['python3'], ['python'], ['py', '-3']]) {
        try { execFileSync(cmd[0], [...cmd.slice(1), '--version'], { stdio: 'ignore' }); return cmd; }
        catch { /* next */ }
    }
    return null;
}

// the signing hook only warns, so w/o this check you'd ship a build where DRM is broken
function assertSigningReady() {
    if (process.env.SKIP_VMP === '1') {
        console.warn('\n⚠  SKIP_VMP=1 — building WITHOUT VMP signing. DRM video will not work.\n');
        return;
    }
    const py = resolvePython();
    const hint =
        '\n   Set up once (free):  pip install castlabs-evs\n' +
        '                        python -m castlabs_evs.account signup   (or `reauth` on CI)\n' +
        '   Or build unsigned:   SKIP_VMP=1 npm run dist ...\n';
    if (!py) { console.error('✗ Python 3 not found — required for VMP signing.' + hint); process.exit(1); }
    try {
        execFileSync(py[0], [...py.slice(1), '-c', 'import castlabs_evs'], { stdio: 'ignore' });
    } catch {
        console.error('✗ castlabs-evs is not installed — VMP signing would fail.' + hint);
        process.exit(1);
    }
}

// looks for the signing hook's output, so the summary can say if it worked
async function buildWatchingSignature(platform, archNames) {
    const archs = archNames.map(a => Arch[a] ?? Arch.x64);
    const target = platform.target.createTarget(null, ...archs);
    const origOut = process.stdout.write.bind(process.stdout);
    const origErr = process.stderr.write.bind(process.stderr);
    const seen = { signed: false, warned: false };
    const sniff = (s) => {
        if (s.includes('production VMP signature applied')) seen.signed = true;
        if (s.includes('[vmp-sign] WARNING')) seen.warned = true;
    };
    process.stdout.write = (c, ...a) => { sniff(c.toString()); return origOut(c, ...a); };
    process.stderr.write = (c, ...a) => { sniff(c.toString()); return origErr(c, ...a); };
    try {
        const publish = process.argv.includes('--publish') ? 'always' : 'never';
        const artifacts = await builder.build({ targets: target, publish });
        return { artifacts, ...seen };
    } finally {
        process.stdout.write = origOut;
        process.stderr.write = origErr;
    }
}

async function main() {
    const args = process.argv.slice(2).map(a => a.toLowerCase());
    const archOverride = ['x64', 'arm64', 'universal'].find(a => args.includes(a)) || null;
    let wanted = args.filter(a => PLATFORMS[a]);
    if (args.includes('all') || wanted.length === 0) wanted = Object.keys(PLATFORMS);
    wanted = [...new Set(wanted)];

    const skipped = wanted.filter(p => !PLATFORMS[p].buildableOn.includes(HOST));
    const build = wanted.filter(p => PLATFORMS[p].buildableOn.includes(HOST));

    console.log(`\nNorthstar — building [${build.map(p => PLATFORMS[p].label).join(', ') || 'nothing'}] on ${HOST}`);
    skipped.forEach(p => console.log(`  · skipping ${PLATFORMS[p].label} — can only be built on ${PLATFORMS[p].buildableOn.join('/')}`));

    if (!build.length) { console.error('\n✗ No requested platform is buildable on this host.'); process.exit(1); }

    assertSigningReady();
    writeBuildStamp();
    require('./notices').write();

    const results = [];
    for (const key of build) {
        const p = PLATFORMS[key];
        const archNames = archOverride ? [archOverride] : p.arch;
        console.log(`\n━━ ${p.label} (${archNames.join('+')}) ━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n`);
        try {
            const { artifacts, signed, warned } = await buildWatchingSignature(p, archNames);
            const installers = (artifacts || []).filter(f => f.endsWith(p.ext));
            results.push({ label: p.label, ok: true, installers, signed, warned, vmp: p.vmp });
        } catch (err) {
            console.error(`\n✗ ${p.label} build failed:`, err && err.message ? err.message : err);
            results.push({ label: p.label, ok: false, installers: [], signed: false, warned: false, vmp: p.vmp });
        }
    }

    console.log('\n══ Summary ═══════════════════════════════════════════');
    for (const r of results) {
        const status = !r.ok ? 'FAILED'
            : !r.vmp ? 'built (Widevine VMP N/A on this platform)'
            : process.env.SKIP_VMP === '1' ? 'built (UNSIGNED — SKIP_VMP)'
            : r.signed && !r.warned ? 'built + VMP-signed'
            : r.warned ? 'built but VMP signing FAILED (DRM broken)'
            : 'built (VMP status unknown — check log)';
        console.log(`  ${r.ok ? '✓' : '✗'} ${r.label.padEnd(8)} ${status}`);
        r.installers.forEach(f => console.log(`      → ${path.relative(process.cwd(), f)}`));
    }
    console.log('');

    const bad = results.some(r => !r.ok || (r.vmp && process.env.SKIP_VMP !== '1' && r.warned));
    clearBuildStamp();
    process.exit(bad ? 1 : 0);
}

main().catch(err => { clearBuildStamp(); console.error(err); process.exit(1); });
