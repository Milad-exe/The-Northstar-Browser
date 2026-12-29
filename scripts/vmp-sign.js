// signs the packaged app through castlabs EVS, streaming sites with Widevine refuse to play w/o it
// macOS: afterPack, has to run before code signing or it breaks Apple's signature
// Windows: in the sign hook, because electron-builder still edits the exe after afterPack
// one-time setup: pip install castlabs-evs, then python -m castlabs_evs.account signup
// to sign the dev build: node scripts/vmp-sign.js node_modules/electron/dist

'use strict';

const { execFileSync } = require('child_process');
const fs   = require('fs');
const path = require('path');

// python.org's Windows installer has no python3.exe
function resolvePython() {
  const candidates = [['python3'], ['python'], ['py', '-3']];
  for (const cmd of candidates) {
    try {
      execFileSync(cmd[0], [...cmd.slice(1), '--version'], { stdio: 'ignore' });
      return cmd;
    } catch { /* try next */ }
  }
  return null;
}

function signPkg(dir) {
  const py = resolvePython();
  if (!py) {
    console.warn(
      '\n[vmp-sign] WARNING: no Python found (tried python3, python, py -3).\n' +
      '[vmp-sign] Install Python 3 and `pip install castlabs-evs`, then rebuild.\n'
    );
    return false;
  }
  try {
    execFileSync(py[0], [...py.slice(1), '-m', 'castlabs_evs.vmp', '--no-ask', 'sign-pkg', dir], { stdio: 'inherit' });
    console.log(`[vmp-sign] production VMP signature applied: ${dir}`);
    return true;
  } catch {
    console.warn(
      '\n[vmp-sign] WARNING: VMP signing failed — DRM video (Crunchyroll, Netflix…) will NOT work in this build.\n' +
      `[vmp-sign] Set up castlabs EVS (free): pip install castlabs-evs && ${py.join(' ')} -m castlabs_evs.account signup\n`
    );
    return false;
  }
}

// blocks running the app as plain Node, NODE_OPTIONS, --inspect and code outside the asar
// Linux only, castlabs refuses to sign a binary with changed fuses
// not in build.electronFuses because that runs after signing and would break the signature
// cookie encryption is left out, you can't turn it off again
const FUSES = {
  runAsNode: false,
  enableNodeOptionsEnvironmentVariable: false,
  enableNodeCliInspectArguments: false,
  enableEmbeddedAsarIntegrityValidation: true,
  onlyLoadAppFromAsar: true,
};

exports.default = async function vmpSign(context) {
  // same format as build.electronFuses
  if (context.electronPlatformName === 'linux')
    await context.packager.addElectronFuses(context, await context.packager.generateFuseConfig(FUSES));
  // Windows gets signed later in exports.sign
  // Linux doesn't use VMP and EVS fails with "No matching executable found"
  if (context.electronPlatformName === 'win32' || context.electronPlatformName === 'linux') return;
  signPkg(context.appOutDir);
};

// electron-builder calls this for every exe and once per hash, but only the app itself needs it
exports.sign = async function (configuration) {
  if (configuration.isNest) return; // second hash of the same file
  const dir = path.dirname(configuration.path);
  if (!fs.existsSync(path.join(dir, 'v8_context_snapshot.bin'))) return; // not the app, e.g. the installer
  signPkg(dir);
};

if (require.main === module) {
  signPkg(process.argv[2] || 'node_modules/electron/dist');
}
