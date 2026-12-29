// postinstall: checks that Electron was really unpacked and repairs it if not
// Electron's installer sometimes reports success but leaves no binary, you'd only
// notice at npm start (ENOENT)
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const ELECTRON_DIR = path.join(ROOT, 'node_modules', 'electron');
const DIST = path.join(ELECTRON_DIR, 'dist');

// has to match node_modules/electron/install.js
const MIRROR = 'https://github.com/castlabs/electron-releases/releases/download/';

// same as getPlatformPath() in node_modules/electron/install.js
function platformBinaryRelPath() {
  switch (process.platform) {
    case 'mas':
    case 'darwin': return path.join('Electron.app', 'Contents', 'MacOS', 'Electron');
    case 'win32':  return 'electron.exe';
    default:       return 'electron'; // linux, bsd
  }
}

function log(msg) { console.log(`[verify-electron] ${msg}`); }

function isHealthy() {
  const binary = path.join(DIST, platformBinaryRelPath());
  const versionFile = path.join(DIST, 'version');
  return fs.existsSync(binary) && fs.existsSync(versionFile);
}

async function repair() {
  const AdmZip = require('adm-zip');
  const { downloadArtifact } = require('@electron/get');
  const version = require(path.join(ELECTRON_DIR, 'package.json')).version;

  // the electron package ships these, so check the download like the installer does
  let checksums;
  try { checksums = require(path.join(ELECTRON_DIR, 'checksums.json')); }
  catch { checksums = undefined; }

  log(`repairing electron ${version} for ${process.platform}-${process.arch}…`);

  // uses the cached zip if there is one, it's ~130 MB
  const zipPath = await downloadArtifact({
    version,
    artifactName: 'electron',
    platform: process.platform,
    arch: process.arch,
    mirrorOptions: { mirror: MIRROR },
    checksums,
  });

  // adm-zip because extract-zip is what fails silently
  // require('electron') needs path.txt
  fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });
  new AdmZip(zipPath).extractAllTo(DIST, true);
  fs.writeFileSync(path.join(ELECTRON_DIR, 'path.txt'), platformBinaryRelPath());

  if (!isHealthy()) {
    throw new Error('binary still missing after re-extracting ' + zipPath);
  }
  log('repaired — electron binary is present.');
}

async function main() {
  // same opt-out as Electron's own installer
  if (process.env.ELECTRON_SKIP_BINARY_DOWNLOAD) return;

  if (!fs.existsSync(ELECTRON_DIR)) return;

  if (isHealthy()) return;

  log('electron binary is missing or incompletely extracted — repairing.');
  try {
    await repair();
  } catch (err) {
    console.error(
      '\n[verify-electron] Could not repair the Electron install automatically.\n' +
      `[verify-electron] Reason: ${err && err.message ? err.message : err}\n` +
      '[verify-electron] Manual fix:\n' +
      '    rm -rf node_modules/electron/dist   (PowerShell: Remove-Item -Recurse -Force node_modules\\electron\\dist)\n' +
      '    node node_modules/electron/install.js\n'
    );
    process.exit(1);
  }
}

main().catch((err) => { console.error(err); process.exit(1); });
