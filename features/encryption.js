// AES-256-GCM for stores on disk: { v: 1, iv, tag, data }, all base64
// the key is wrapped by the OS keychain (safeStorage) and saved as .key.enc
// w/o a keychain it falls back to a raw key file, Settings > Privacy shows which one you have
// never overwrite a key that won't load, it's moved to .key.broken-<timestamp> instead,
// losing it makes passwords and history unreadable for good
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const log = require('./log');
// lose the key and every other store is unreadable, so no in-place writes
const { atomicWriteFileSync } = require('./atomic-write');
const ALGO = 'aes-256-gcm';
const KEY_BYTES = 32; // 256-bit key
const IV_BYTES = 12; // what GCM wants
const TAG_BYTES = 16; // 128-bit auth tag
let cachedKey = null;
let cachedKeyDir = null;
let protection = 'unknown'; // or 'os-keychain' | 'file'

function keyDir() {
    if (cachedKeyDir)
        return cachedKeyDir;
    try {
        const { app } = require('electron');
        cachedKeyDir = path.join(app.getPath('userData'), 'northstar');
    }
    catch {
        cachedKeyDir = process.cwd();
    }
    return cachedKeyDir;
}
const rawKeyPath = () => path.join(keyDir(), '.key');
const wrappedKeyPath = () => path.join(keyDir(), '.key.enc');

function safeStorage() {
    try {
        const { safeStorage } = require('electron');
        return safeStorage?.isEncryptionAvailable() ? safeStorage : null;
    }
    catch {
        return null;
    }
}

function quarantine(file) {
    try {
        if (fs.existsSync(file))
            fs.renameSync(file, `${file}.broken-${Date.now()}`);
    }
    catch (e) {
        log.error('encryption', 'could not set aside an unusable key file', e);
    }
}

function writeKey(key) {
    const ss = safeStorage();
    if (ss) {
        try {
            atomicWriteFileSync(wrappedKeyPath(), ss.encryptString(key.toString('base64')), { mode: 0o600, backup: false });
            protection = 'os-keychain';
            return;
        }
        catch (e) {
            log.warn('encryption', 'OS secure store write failed; falling back to a file-protected key', e);
        }
    }
    atomicWriteFileSync(rawKeyPath(), key, { mode: 0o600, backup: false });
    protection = 'file';
}

function getKey() {
    if (cachedKey)
        return cachedKey;
    const dir = keyDir();
    if (!fs.existsSync(dir))
        fs.mkdirSync(dir, { recursive: true });
    const ss = safeStorage();
    if (fs.existsSync(wrappedKeyPath())) {
        if (!ss) {
            // locked or denied for now. a new key would orphan the user's data, so throw
            throw new Error('encryption key is wrapped by the OS secure store, which is currently unavailable');
        }
        try {
            const b64 = ss.decryptString(fs.readFileSync(wrappedKeyPath()));
            const key = Buffer.from(b64, 'base64');
            if (key.length === KEY_BYTES) {
                cachedKey = key;
                protection = 'os-keychain';
                return cachedKey;
            }
            throw new Error('wrapped key had the wrong length');
        }
        catch (e) {
            log.error('encryption', 'wrapped key unreadable — set aside, starting a new one', e);
            quarantine(wrappedKeyPath());
        }
    }
    // from before the key was wrapped
    if (fs.existsSync(rawKeyPath())) {
        const stored = fs.readFileSync(rawKeyPath());
        if (stored.length === KEY_BYTES) {
            cachedKey = stored;
            if (ss) {
                try {
                    atomicWriteFileSync(wrappedKeyPath(), ss.encryptString(stored.toString('base64')), { mode: 0o600, backup: false });
                    fs.unlinkSync(rawKeyPath());
                    protection = 'os-keychain';
                    log.info('encryption', 'migrated the at-rest key into the OS secure store');
                }
                catch (e) {
                    protection = 'file';
                    log.warn('encryption', 'OS secure store migration failed; key stays file-protected', e);
                }
            }
            else {
                protection = 'file';
            }
            return cachedKey;
        }
        log.error('encryption', 'key file is the wrong size — set aside rather than overwritten');
        quarantine(rawKeyPath());
    }
    cachedKey = crypto.randomBytes(KEY_BYTES);
    writeKey(cachedKey);
    return cachedKey;
}

// DPAPI only works after app ready, but the key gets read before that
// call once ready, or the raw key stays on disk for good
function upgradeProtection() {
    if (protection === 'os-keychain')
        return protection;
    try {
        const key = getKey();
        const ss = safeStorage();
        if (!ss || !fs.existsSync(rawKeyPath()))
            return protection;
        atomicWriteFileSync(wrappedKeyPath(), ss.encryptString(key.toString('base64')), { mode: 0o600, backup: false });
        // make sure the wrapped copy opens before deleting the raw one
        const back = Buffer.from(ss.decryptString(fs.readFileSync(wrappedKeyPath())), 'base64');
        if (!back.equals(key))
            throw new Error('wrapped key did not round-trip');
        fs.unlinkSync(rawKeyPath());
        protection = 'os-keychain';
        log.info('encryption', 'migrated the at-rest key into the OS secure store');
    }
    catch (e) {
        log.warn('encryption', 'OS secure store migration failed; key stays file-protected', e);
        try { if (fs.existsSync(rawKeyPath())) fs.rmSync(wrappedKeyPath(), { force: true }); }
        catch (e2) { log.debug('encryption', 'clean up half-written wrapped key', e2); }
    }
    return protection;
}
// 'os-keychain', or 'file' = only protected by file permissions
function keyProtection() {
    try {
        getKey();
    }
    catch {
        return 'unavailable';
    }
    return protection;
}
function encrypt(plaintext) {
    const key = getKey();
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv(ALGO, key, iv, { authTagLength: TAG_BYTES });
    const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return JSON.stringify({
        v: 1,
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        data: encrypted.toString('base64')
    });
}
// throws if the data was tampered with
function decrypt(ciphertext) {
    const key = getKey();
    const { iv, tag, data } = JSON.parse(ciphertext);
    const decipher = crypto.createDecipheriv(ALGO, key, Buffer.from(iv, 'base64'), { authTagLength: TAG_BYTES });
    decipher.setAuthTag(Buffer.from(tag, 'base64'));
    return Buffer.concat([
        decipher.update(Buffer.from(data, 'base64')),
        decipher.final()
    ]).toString('utf8');
}
// older files are plain text
function isEncrypted(str) {
    try {
        const obj = JSON.parse(str);
        return !!(obj && obj.v === 1 && obj.iv && obj.tag && obj.data);
    }
    catch {
        return false;
    }
}

// only for crypto-worker.js
function _key() { return getKey(); }

module.exports = { encrypt, decrypt, isEncrypted, keyProtection, upgradeProtection, _key };