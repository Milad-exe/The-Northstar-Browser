//! At-rest encryption (port of `features/encryption.js`).
//!
//! AES-256-GCM over a 32-byte master key. Blob shape (a JSON string):
//! `{"v":1,"iv":<base64 12B>,"tag":<base64 16B>,"data":<base64 ciphertext>}`.
//!
//! Key files live in the key directory (`<userData>/northstar`):
//! - `.key.enc` — the key wrapped by the OS secure store. In the native build
//!   that is Windows DPAPI (current user) over the base64 text of the key,
//!   matching what Electron's `safeStorage.encryptString(key.toString('base64'))`
//!   protected, just without Chromium's extra OSCrypt layer; on macOS and
//!   Linux a reference to a Keychain / Secret Service item ([`secure_store`]).
//! - `.key` — raw 32 bytes; the fallback when no secure store is available.
//!   An existing raw key is adopted and migrated into `.key.enc`.
//!
//! A key file that exists but cannot be used is never silently replaced: it is
//! renamed to `<file>.broken-<ms>` first.

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use rand::RngCore;
use serde_json::Value;
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};

pub const KEY_BYTES: usize = 32;
pub const IV_BYTES: usize = 12;
pub const TAG_BYTES: usize = 16;

#[derive(Debug)]
pub enum CryptoError {
    Io(std::io::Error),
    Format(String),
    /// GCM authentication failed (wrong key or tampered data).
    Auth,
    /// The OS secure store refused to wrap/unwrap.
    SecureStore(String),
    /// The OS secure store holds the key but cannot be reached now (a
    /// locked keychain, no Secret Service): never a reason to start over.
    StoreUnavailable(String),
}

impl fmt::Display for CryptoError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CryptoError::Io(e) => write!(f, "io: {e}"),
            CryptoError::Format(s) => write!(f, "format: {s}"),
            CryptoError::Auth => write!(f, "authentication failed"),
            CryptoError::SecureStore(s) => write!(f, "secure store: {s}"),
            CryptoError::StoreUnavailable(s) => write!(f, "secure store unavailable: {s}"),
        }
    }
}
impl std::error::Error for CryptoError {}
impl From<std::io::Error> for CryptoError {
    fn from(e: std::io::Error) -> Self {
        CryptoError::Io(e)
    }
}

/// How the master key is protected (`keyProtection()` in JS).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum KeyProtection {
    OsKeychain,
    File,
    /// In-memory key with no backing file (tests, read-only import).
    Memory,
}

impl KeyProtection {
    pub fn as_str(&self) -> &'static str {
        match self {
            KeyProtection::OsKeychain => "os-keychain",
            KeyProtection::File => "file",
            KeyProtection::Memory => "memory",
        }
    }
}

/// Holds the master key and encrypts/decrypts blobs.
pub struct Crypto {
    key: [u8; KEY_BYTES],
    protection: KeyProtection,
    dir: Option<PathBuf>,
}

impl fmt::Debug for Crypto {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("Crypto")
            .field("protection", &self.protection)
            .field("dir", &self.dir)
            .finish_non_exhaustive()
    }
}

pub fn raw_key_path(dir: &Path) -> PathBuf {
    dir.join(".key")
}
pub fn wrapped_key_path(dir: &Path) -> PathBuf {
    dir.join(".key.enc")
}

fn quarantine(file: &Path) {
    if file.exists() {
        let to = PathBuf::from(format!("{}.broken-{}", file.display(), crate::util::now_ms()));
        if let Err(e) = fs::rename(file, &to) {
            log::error!(target: "encryption", "could not set aside an unusable key file: {e}");
        }
    }
}

impl Crypto {
    /// A crypto object over an explicit key with no backing file.
    pub fn from_key(key: [u8; KEY_BYTES]) -> Self {
        Crypto { key, protection: KeyProtection::Memory, dir: None }
    }

    /// A fresh random in-memory key (tests).
    pub fn ephemeral() -> Self {
        let mut key = [0u8; KEY_BYTES];
        rand::thread_rng().fill_bytes(&mut key);
        Self::from_key(key)
    }

    /// Load or create the master key in `dir` (the `getKey()` flow).
    pub fn open(dir: &Path) -> Result<Self, CryptoError> {
        Self::open_with(dir, secure_store::available())
    }

    /// `open` with the secure store forced on/off (lets tests exercise the
    /// raw-key path on any platform).
    pub fn open_with(dir: &Path, use_secure_store: bool) -> Result<Self, CryptoError> {
        fs::create_dir_all(dir)?;
        let wrapped = wrapped_key_path(dir);
        let raw = raw_key_path(dir);
        // 1. Wrapped key — the normal path once migrated.
        if wrapped.exists() {
            if !use_secure_store {
                return Err(CryptoError::SecureStore(
                    "encryption key is wrapped by the OS secure store, which is currently unavailable".into(),
                ));
            }
            match fs::read(&wrapped)
                .map_err(CryptoError::from)
                .and_then(|b| secure_store::unprotect(&b))
                .and_then(|text| decode_key_b64(&text))
            {
                Ok(key) => {
                    return Ok(Crypto { key, protection: KeyProtection::OsKeychain, dir: Some(dir.into()) })
                }
                Err(e @ CryptoError::StoreUnavailable(_)) => return Err(e),
                Err(e) => {
                    log::error!(target: "encryption", "wrapped key unreadable — set aside, starting a new one: {e}");
                    quarantine(&wrapped);
                }
            }
        }
        // 2. Raw key from before wrapping — adopt it, then re-wrap.
        if raw.exists() {
            let stored = fs::read(&raw)?;
            if stored.len() == KEY_BYTES {
                let mut key = [0u8; KEY_BYTES];
                key.copy_from_slice(&stored);
                let mut protection = KeyProtection::File;
                if use_secure_store {
                    match write_wrapped(&wrapped, &key) {
                        Ok(()) => {
                            let _ = fs::remove_file(&raw);
                            protection = KeyProtection::OsKeychain;
                            log::info!(target: "encryption", "migrated the at-rest key into the OS secure store");
                        }
                        Err(e) => {
                            log::warn!(target: "encryption", "OS secure store migration failed; key stays file-protected: {e}")
                        }
                    }
                }
                return Ok(Crypto { key, protection, dir: Some(dir.into()) });
            }
            log::error!(target: "encryption", "key file is the wrong size — set aside rather than overwritten");
            quarantine(&raw);
        }
        // 3. First run — mint a fresh key.
        let mut key = [0u8; KEY_BYTES];
        rand::thread_rng().fill_bytes(&mut key);
        let mut protection = KeyProtection::File;
        let mut wrote = false;
        if use_secure_store {
            match write_wrapped(&wrapped, &key) {
                Ok(()) => {
                    protection = KeyProtection::OsKeychain;
                    wrote = true;
                }
                Err(e) => log::warn!(target: "encryption", "OS secure store write failed; falling back to a file-protected key: {e}"),
            }
        }
        if !wrote {
            crate::util::write_atomic(&raw, &key)?;
        }
        Ok(Crypto { key, protection, dir: Some(dir.into()) })
    }

    pub fn protection(&self) -> KeyProtection {
        self.protection
    }

    pub fn key_dir(&self) -> Option<&Path> {
        self.dir.as_deref()
    }

    /// Wrap a still-raw key with the secure store (`upgradeProtection()`).
    pub fn upgrade_protection(&mut self) -> KeyProtection {
        if self.protection != KeyProtection::File || !secure_store::available() {
            return self.protection;
        }
        let Some(dir) = self.dir.clone() else { return self.protection };
        let raw = raw_key_path(&dir);
        let wrapped = wrapped_key_path(&dir);
        if !raw.exists() {
            return self.protection;
        }
        let res = write_wrapped(&wrapped, &self.key).and_then(|_| {
            let back = decode_key_b64(&secure_store::unprotect(&fs::read(&wrapped)?)?)?;
            if back != self.key {
                return Err(CryptoError::Format("wrapped key did not round-trip".into()));
            }
            fs::remove_file(&raw)?;
            Ok(())
        });
        match res {
            Ok(()) => {
                self.protection = KeyProtection::OsKeychain;
                log::info!(target: "encryption", "migrated the at-rest key into the OS secure store");
            }
            Err(e) => {
                log::warn!(target: "encryption", "OS secure store migration failed; key stays file-protected: {e}");
                if raw.exists() {
                    let _ = fs::remove_file(&wrapped);
                }
            }
        }
        self.protection
    }

    /// Encrypt a UTF-8 string into a blob JSON string.
    pub fn encrypt(&self, plaintext: &str) -> String {
        let mut iv = [0u8; IV_BYTES];
        rand::thread_rng().fill_bytes(&mut iv);
        let cipher = Aes256Gcm::new_from_slice(&self.key).expect("32-byte key");
        let mut out = cipher
            .encrypt(Nonce::from_slice(&iv), plaintext.as_bytes())
            .expect("AES-GCM encryption cannot fail for in-memory data");
        let tag = out.split_off(out.len() - TAG_BYTES);
        serde_json::json!({
            "v": 1,
            "iv": B64.encode(iv),
            "tag": B64.encode(tag),
            "data": B64.encode(out),
        })
        .to_string()
    }

    /// Decrypt a blob produced by `encrypt` (fails on tamper / wrong key).
    pub fn decrypt(&self, blob: &str) -> Result<String, CryptoError> {
        let v: Value = serde_json::from_str(blob).map_err(|e| CryptoError::Format(e.to_string()))?;
        let field = |k: &str| -> Result<Vec<u8>, CryptoError> {
            let s = v.get(k).and_then(Value::as_str).ok_or_else(|| CryptoError::Format(format!("missing {k}")))?;
            B64.decode(s).map_err(|e| CryptoError::Format(e.to_string()))
        };
        let iv = field("iv")?;
        let tag = field("tag")?;
        let mut data = field("data")?;
        if iv.len() != IV_BYTES || tag.len() != TAG_BYTES {
            return Err(CryptoError::Format("bad iv/tag length".into()));
        }
        data.extend_from_slice(&tag);
        let cipher = Aes256Gcm::new_from_slice(&self.key).expect("32-byte key");
        let plain = cipher
            .decrypt(Nonce::from_slice(&iv), Payload { msg: &data, aad: &[] })
            .map_err(|_| CryptoError::Auth)?;
        String::from_utf8(plain).map_err(|e| CryptoError::Format(e.to_string()))
    }

    /// Serialize `value` and encrypt it.
    pub fn encrypt_json<T: serde::Serialize + ?Sized>(&self, value: &T) -> String {
        self.encrypt(&serde_json::to_string(value).unwrap_or_else(|_| "null".into()))
    }

    /// Decrypt (or accept legacy plaintext) and parse JSON.
    pub fn decrypt_json<T: serde::de::DeserializeOwned>(&self, raw: &str) -> Result<T, CryptoError> {
        let text = self.read_text(raw)?;
        serde_json::from_str(&text).map_err(|e| CryptoError::Format(e.to_string()))
    }

    /// Blob → plaintext; anything not shaped like a blob is legacy plaintext and
    /// passes through unchanged (the JS `readEncrypted` rule).
    pub fn read_text(&self, raw: &str) -> Result<String, CryptoError> {
        if is_encrypted(raw) {
            self.decrypt(raw)
        } else {
            Ok(raw.to_string())
        }
    }

    /// Read a file and decrypt it (or pass legacy plaintext through).
    pub fn read_file(&self, path: &Path) -> Result<String, CryptoError> {
        let raw = fs::read_to_string(path)?;
        self.read_text(&raw)
    }
}

/// True if the string looks like a blob written by `encrypt`.
pub fn is_encrypted(s: &str) -> bool {
    match serde_json::from_str::<Value>(s) {
        Ok(Value::Object(o)) => {
            let truthy = |k: &str| match o.get(k) {
                Some(Value::String(s)) => !s.is_empty(),
                Some(Value::Null) | Some(Value::Bool(false)) | None => false,
                Some(_) => true,
            };
            o.get("v").and_then(Value::as_f64) == Some(1.0) && truthy("iv") && truthy("tag") && truthy("data")
        }
        _ => false,
    }
}

fn decode_key_b64(text: &[u8]) -> Result<[u8; KEY_BYTES], CryptoError> {
    let s = std::str::from_utf8(text).map_err(|e| CryptoError::Format(e.to_string()))?;
    let bytes = B64.decode(s.trim()).map_err(|e| CryptoError::Format(e.to_string()))?;
    if bytes.len() != KEY_BYTES {
        return Err(CryptoError::Format("wrapped key had the wrong length".into()));
    }
    let mut key = [0u8; KEY_BYTES];
    key.copy_from_slice(&bytes);
    Ok(key)
}

fn write_wrapped(path: &Path, key: &[u8; KEY_BYTES]) -> Result<(), CryptoError> {
    let wrapped = secure_store::protect(B64.encode(key).as_bytes())?;
    crate::util::write_atomic(path, &wrapped)?;
    Ok(())
}

/// AES-256-GCM open of `nonce ‖ ciphertext ‖ tag` (Chromium OSCrypt v10 body).
pub(crate) fn gcm_open(key: &[u8], nonce: &[u8], ct_and_tag: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let cipher = Aes256Gcm::new_from_slice(key).map_err(|_| CryptoError::Format("bad key length".into()))?;
    if nonce.len() != IV_BYTES {
        return Err(CryptoError::Format("bad nonce length".into()));
    }
    cipher.decrypt(Nonce::from_slice(nonce), ct_and_tag).map_err(|_| CryptoError::Auth)
}

/// The OS secure store: DPAPI on Windows, the login Keychain on macOS, the
/// Secret Service (GNOME Keyring, KWallet) on Linux.
///
/// DPAPI wraps the key itself, so `.key.enc` holds DPAPI's blob. The
/// Keychain and the Secret Service keep secrets themselves: `protect` stores
/// the key text there under a fresh account name and returns a marker
/// (`ns-keyring:v1:<account>`) for `.key.enc`; `unprotect` reads it back.
/// The macOS and Linux paths are written but untested (no build there yet).
/// `NORTHSTAR_SECURE_STORE=off` turns the store off (the key stays a file),
/// for test runs that must not touch the user's keychain.
pub mod secure_store {
    use super::CryptoError;

    fn switched_off() -> bool {
        std::env::var("NORTHSTAR_SECURE_STORE").is_ok_and(|v| v == "off")
    }

    #[cfg(windows)]
    pub fn available() -> bool {
        !switched_off()
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn available() -> bool {
        !switched_off() && keyring_store::reachable()
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    pub fn available() -> bool {
        false
    }

    #[cfg(windows)]
    pub fn protect(data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        dpapi::protect(data)
    }
    #[cfg(windows)]
    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        dpapi::unprotect(data)
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn protect(data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        keyring_store::protect(data)
    }
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        keyring_store::unprotect(data)
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    pub fn protect(_data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        Err(CryptoError::SecureStore("no OS secure store on this platform".into()))
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    pub fn unprotect(_data: &[u8]) -> Result<Vec<u8>, CryptoError> {
        Err(CryptoError::SecureStore("no OS secure store on this platform".into()))
    }

    /// The marker `.key.enc` holds for a key kept by the Keychain / Secret
    /// Service, and back.
    #[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
    const MARKER: &str = "ns-keyring:v1:";

    #[cfg_attr(not(any(target_os = "macos", target_os = "linux")), allow(dead_code))]
    fn marker_account(data: &[u8]) -> Result<&str, CryptoError> {
        std::str::from_utf8(data)
            .ok()
            .and_then(|s| s.strip_prefix(MARKER))
            .filter(|a| !a.is_empty() && a.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-'))
            .ok_or_else(|| CryptoError::SecureStore("not a keychain reference".into()))
    }

    #[cfg(any(target_os = "macos", target_os = "linux"))]
    mod keyring_store {
        use super::{marker_account, CryptoError, MARKER};

        /// The keychain item's service name (Chromium's is "<App> Safe Storage").
        const SERVICE: &str = "Northstar Safe Storage";

        /// A missing item is gone for good; anything else (locked, denied,
        /// no service) may pass, so the key is not set aside for it.
        fn err(e: keyring::Error) -> CryptoError {
            match e {
                keyring::Error::NoEntry => CryptoError::SecureStore("the keychain item is gone".into()),
                e => CryptoError::StoreUnavailable(e.to_string()),
            }
        }

        /// The store answers at all. On Linux the Secret Service may be
        /// missing (no desktop session); a missing entry still means it
        /// answered. The Keychain is always there on macOS.
        pub fn reachable() -> bool {
            if cfg!(target_os = "macos") {
                return true;
            }
            match keyring::Entry::new(SERVICE, "probe").and_then(|e| e.get_password()) {
                Ok(_) | Err(keyring::Error::NoEntry) => true,
                Err(e) => {
                    log::warn!(target: "encryption", "no Secret Service: {e}");
                    false
                }
            }
        }

        pub fn protect(data: &[u8]) -> Result<Vec<u8>, CryptoError> {
            let text = std::str::from_utf8(data).map_err(|e| CryptoError::Format(e.to_string()))?;
            // A new account per key: profiles (and a key set aside as
            // broken) never share an item.
            let account = uuid::Uuid::new_v4().to_string();
            keyring::Entry::new(SERVICE, &account).and_then(|e| e.set_password(text)).map_err(err)?;
            Ok(format!("{MARKER}{account}").into_bytes())
        }

        pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, CryptoError> {
            let account = marker_account(data)?;
            let text = keyring::Entry::new(SERVICE, account).and_then(|e| e.get_password()).map_err(err)?;
            Ok(text.into_bytes())
        }
    }

    #[cfg(test)]
    mod tests {
        #[test]
        fn keychain_markers() {
            assert_eq!(super::marker_account(b"ns-keyring:v1:0b1e-77aa").unwrap(), "0b1e-77aa");
            assert!(super::marker_account(b"ns-keyring:v1:").is_err());
            assert!(super::marker_account(b"ns-keyring:v1:a/../b").is_err());
            assert!(super::marker_account(b"\x01\x00\x00\x00DPAPI blob").is_err());
        }
    }

    #[cfg(windows)]
    mod dpapi {
        use super::CryptoError;
        use windows::core::PCWSTR;
        use windows::Win32::Foundation::{LocalFree, HLOCAL};
        use windows::Win32::Security::Cryptography::{
            CryptProtectData, CryptUnprotectData, CRYPTPROTECT_UI_FORBIDDEN, CRYPT_INTEGER_BLOB,
        };

        fn take(out: CRYPT_INTEGER_BLOB) -> Vec<u8> {
            // SAFETY: DPAPI returned a LocalAlloc'd buffer of cbData bytes.
            unsafe {
                let v = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
                LocalFree(Some(HLOCAL(out.pbData as *mut _)));
                v
            }
        }

        pub fn protect(data: &[u8]) -> Result<Vec<u8>, CryptoError> {
            let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
            let mut out = CRYPT_INTEGER_BLOB::default();
            // SAFETY: pointers are valid for the duration of the call.
            unsafe {
                CryptProtectData(&input, PCWSTR::null(), None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
                    .map_err(|e| CryptoError::SecureStore(e.to_string()))?;
            }
            Ok(take(out))
        }

        pub fn unprotect(data: &[u8]) -> Result<Vec<u8>, CryptoError> {
            let input = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
            let mut out = CRYPT_INTEGER_BLOB::default();
            // SAFETY: pointers are valid for the duration of the call.
            unsafe {
                CryptUnprotectData(&input, None, None, None, None, CRYPTPROTECT_UI_FORBIDDEN, &mut out)
                    .map_err(|e| CryptoError::SecureStore(e.to_string()))?;
            }
            Ok(take(out))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_and_blob_shape() {
        let c = Crypto::ephemeral();
        let blob = c.encrypt("hello ✓");
        assert!(is_encrypted(&blob));
        let v: Value = serde_json::from_str(&blob).unwrap();
        assert_eq!(v["v"], 1);
        assert_eq!(B64.decode(v["iv"].as_str().unwrap()).unwrap().len(), 12);
        assert_eq!(B64.decode(v["tag"].as_str().unwrap()).unwrap().len(), 16);
        assert_eq!(c.decrypt(&blob).unwrap(), "hello ✓");
    }

    #[test]
    fn tamper_is_detected() {
        let c = Crypto::ephemeral();
        let blob = c.encrypt("secret");
        let mut v: Value = serde_json::from_str(&blob).unwrap();
        let mut data = B64.decode(v["data"].as_str().unwrap()).unwrap();
        data[0] ^= 1;
        v["data"] = Value::String(B64.encode(data));
        assert!(matches!(c.decrypt(&v.to_string()), Err(CryptoError::Auth)));
        // A different key cannot read it either.
        assert!(Crypto::ephemeral().decrypt(&blob).is_err());
    }

    #[test]
    fn is_encrypted_rejects_plaintext() {
        assert!(!is_encrypted("[]"));
        assert!(!is_encrypted("{\"theme\":\"x\"}"));
        assert!(!is_encrypted("not json"));
        assert!(!is_encrypted("{\"v\":1,\"iv\":\"\",\"tag\":\"a\",\"data\":\"b\"}"));
    }

    #[test]
    fn legacy_plaintext_passes_through() {
        let c = Crypto::ephemeral();
        assert_eq!(c.read_text("{\"a\":1}").unwrap(), "{\"a\":1}");
        let n: Value = c.decrypt_json(&c.encrypt_json(&serde_json::json!({"a": 2}))).unwrap();
        assert_eq!(n["a"], 2);
    }

    #[test]
    fn raw_key_file_path_persists_key() {
        let dir = tempfile::tempdir().unwrap();
        let a = Crypto::open_with(dir.path(), false).unwrap();
        assert_eq!(a.protection(), KeyProtection::File);
        assert_eq!(fs::read(raw_key_path(dir.path())).unwrap().len(), 32);
        let blob = a.encrypt("x");
        let b = Crypto::open_with(dir.path(), false).unwrap();
        assert_eq!(b.decrypt(&blob).unwrap(), "x");
    }

    #[test]
    fn wrong_size_raw_key_is_quarantined_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(raw_key_path(dir.path()), b"short").unwrap();
        let _c = Crypto::open_with(dir.path(), false).unwrap();
        let broken: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".key.broken-"))
            .collect();
        assert_eq!(broken.len(), 1);
        assert_eq!(fs::read(broken[0].path()).unwrap(), b"short");
    }

    #[test]
    fn wrapped_key_without_store_fails_loudly() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(wrapped_key_path(dir.path()), b"whatever").unwrap();
        assert!(Crypto::open_with(dir.path(), false).is_err());
        assert!(wrapped_key_path(dir.path()).exists(), "never destroyed");
    }

    #[cfg(windows)]
    #[test]
    fn dpapi_wrapped_key_round_trip_and_migration() {
        let dir = tempfile::tempdir().unwrap();
        // Start file-protected, then adopt + migrate.
        let a = Crypto::open_with(dir.path(), false).unwrap();
        let blob = a.encrypt("migrate me");
        let b = Crypto::open_with(dir.path(), true).unwrap();
        assert_eq!(b.protection(), KeyProtection::OsKeychain);
        assert!(!raw_key_path(dir.path()).exists());
        assert!(wrapped_key_path(dir.path()).exists());
        let c = Crypto::open_with(dir.path(), true).unwrap();
        assert_eq!(c.decrypt(&blob).unwrap(), "migrate me");
    }

    #[cfg(windows)]
    #[test]
    fn upgrade_protection_wraps_raw_key() {
        let dir = tempfile::tempdir().unwrap();
        let mut a = Crypto::open_with(dir.path(), false).unwrap();
        assert_eq!(a.upgrade_protection(), KeyProtection::OsKeychain);
        assert!(!raw_key_path(dir.path()).exists());
        let blob = a.encrypt("y");
        assert_eq!(Crypto::open(dir.path()).unwrap().decrypt(&blob).unwrap(), "y");
    }

    #[cfg(windows)]
    #[test]
    fn unreadable_wrapped_key_is_quarantined() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(wrapped_key_path(dir.path()), b"garbage").unwrap();
        let c = Crypto::open_with(dir.path(), true).unwrap();
        assert_eq!(c.protection(), KeyProtection::OsKeychain);
        let n = fs::read_dir(dir.path())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.file_name().to_string_lossy().starts_with(".key.enc.broken-"))
            .count();
        assert_eq!(n, 1);
    }
}
