//! Read-only access to an existing Electron profile's encrypted files.
//!
//! The Electron build wrapped its master key with `safeStorage`, which on
//! Windows is Chromium OSCrypt:
//! - `<userData>/Local State` → `os_crypt.encrypted_key` = base64(`"DPAPI"` ‖
//!   DPAPI blob of a 32-byte AES key).
//! - `<userData>/northstar/.key.enc` = raw bytes `"v10"` ‖ 12-byte nonce ‖
//!   AES-256-GCM ciphertext ‖ 16-byte tag, whose plaintext is the base64 text
//!   of the 32-byte master key.
//! - Before wrapping existed the key was `<userData>/northstar/.key`, 32 raw
//!   bytes; that is still accepted.
//!
//! Nothing here ever writes, renames or deletes a file.

use crate::crypto::{gcm_open, Crypto, CryptoError, IV_BYTES, KEY_BYTES};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use serde_json::Value;
use std::fs;
use std::path::{Path, PathBuf};

/// Decrypt Chromium's OSCrypt key from `<userData>/Local State`.
pub fn os_crypt_key(user_data: &Path) -> Result<Vec<u8>, CryptoError> {
    let text = fs::read_to_string(user_data.join("Local State"))?;
    let v: Value = serde_json::from_str(&text).map_err(|e| CryptoError::Format(e.to_string()))?;
    let enc = v
        .pointer("/os_crypt/encrypted_key")
        .and_then(Value::as_str)
        .ok_or_else(|| CryptoError::Format("Local State has no os_crypt.encrypted_key".into()))?;
    let raw = B64.decode(enc).map_err(|e| CryptoError::Format(e.to_string()))?;
    let body = raw
        .strip_prefix(b"DPAPI")
        .ok_or_else(|| CryptoError::Format("encrypted_key is not DPAPI-prefixed".into()))?;
    let key = crate::crypto::secure_store::unprotect(body)?;
    if key.len() != KEY_BYTES {
        return Err(CryptoError::Format("OSCrypt key had the wrong length".into()));
    }
    Ok(key)
}

/// `safeStorage.decryptString` for a Windows `v10` blob.
pub fn safe_storage_decrypt(os_key: &[u8], blob: &[u8]) -> Result<Vec<u8>, CryptoError> {
    let body = blob
        .strip_prefix(b"v10")
        .ok_or_else(|| CryptoError::Format("not a v10 safeStorage blob".into()))?;
    if body.len() < IV_BYTES + 16 {
        return Err(CryptoError::Format("safeStorage blob too short".into()));
    }
    let (nonce, rest) = body.split_at(IV_BYTES);
    gcm_open(os_key, nonce, rest)
}

/// The master key of an Electron profile, as an in-memory [`Crypto`] (no
/// backing file, so nothing can be written through it).
pub fn open_key(user_data: &Path) -> Result<Crypto, CryptoError> {
    let dir = user_data.join("northstar");
    let wrapped = dir.join(".key.enc");
    if wrapped.exists() {
        let blob = fs::read(&wrapped)?;
        let os_key = os_crypt_key(user_data)?;
        let b64 = safe_storage_decrypt(&os_key, &blob)?;
        let s = std::str::from_utf8(&b64).map_err(|e| CryptoError::Format(e.to_string()))?;
        let key = B64.decode(s.trim()).map_err(|e| CryptoError::Format(e.to_string()))?;
        return to_crypto(&key);
    }
    let raw = dir.join(".key");
    if raw.exists() {
        return to_crypto(&fs::read(raw)?);
    }
    Err(CryptoError::Format("profile has no key file".into()))
}

fn to_crypto(key: &[u8]) -> Result<Crypto, CryptoError> {
    if key.len() != KEY_BYTES {
        return Err(CryptoError::Format("master key had the wrong length".into()));
    }
    let mut k = [0u8; KEY_BYTES];
    k.copy_from_slice(key);
    Ok(Crypto::from_key(k))
}

/// A read-only handle on an Electron profile folder.
pub struct ElectronProfile {
    pub user_data: PathBuf,
    pub crypto: Crypto,
}

impl ElectronProfile {
    pub fn open(user_data: &Path) -> Result<Self, CryptoError> {
        Ok(ElectronProfile { user_data: user_data.to_path_buf(), crypto: open_key(user_data)? })
    }

    /// Decrypt (or pass through legacy plaintext) one file, relative to userData.
    pub fn read_text(&self, rel: &str) -> Result<String, CryptoError> {
        self.crypto.read_file(&self.user_data.join(rel))
    }

    pub fn read_json(&self, rel: &str) -> Result<Value, CryptoError> {
        let t = self.read_text(rel)?;
        serde_json::from_str(&t).map_err(|e| CryptoError::Format(e.to_string()))
    }
}

/// Locate the installed Electron build's userData folder, if any.
pub fn find_user_data() -> Option<PathBuf> {
    crate::util::electron_profile_dirs().into_iter().find(|d| d.join("Local State").exists())
}

#[cfg(test)]
mod tests {
    use super::*;
    use aes_gcm::aead::{Aead, KeyInit};
    use aes_gcm::{Aes256Gcm, Nonce};

    /// Build a synthetic Electron profile in a temp dir and read it back.
    #[cfg(windows)]
    #[test]
    fn synthetic_profile_decrypts() {
        let dir = tempfile::tempdir().unwrap();
        let ud = dir.path();
        let os_key = [7u8; 32];
        let dp = crate::crypto::secure_store::protect(&os_key).unwrap();
        let mut prefixed = b"DPAPI".to_vec();
        prefixed.extend(dp);
        fs::write(
            ud.join("Local State"),
            serde_json::json!({"os_crypt": {"encrypted_key": B64.encode(prefixed)}}).to_string(),
        )
        .unwrap();
        let master = [9u8; 32];
        let nonce = [1u8; 12];
        let ct = Aes256Gcm::new_from_slice(&os_key)
            .unwrap()
            .encrypt(Nonce::from_slice(&nonce), B64.encode(master).as_bytes())
            .unwrap();
        let mut blob = b"v10".to_vec();
        blob.extend(nonce);
        blob.extend(ct);
        fs::create_dir_all(ud.join("northstar")).unwrap();
        fs::write(ud.join("northstar/.key.enc"), blob).unwrap();
        let reference = Crypto::from_key(master);
        fs::write(ud.join("northstar/settings.json"), reference.encrypt("{\"theme\":\"dusk\"}")).unwrap();

        let p = ElectronProfile::open(ud).unwrap();
        assert_eq!(p.read_json("northstar/settings.json").unwrap()["theme"], "dusk");
    }

    #[test]
    fn raw_key_fallback() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir_all(dir.path().join("northstar")).unwrap();
        fs::write(dir.path().join("northstar/.key"), [3u8; 32]).unwrap();
        let blob = Crypto::from_key([3u8; 32]).encrypt("[]");
        fs::write(dir.path().join("passwords.dat"), blob).unwrap();
        let p = ElectronProfile::open(dir.path()).unwrap();
        assert_eq!(p.read_text("passwords.dat").unwrap(), "[]");
    }

    #[test]
    fn rejects_non_v10() {
        assert!(safe_storage_decrypt(&[0u8; 32], b"v11xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx").is_err());
    }

    /// Read-only check against the real installed profile. Run manually:
    /// `cargo test -p ns-store -- --ignored real_profile`.
    #[test]
    #[ignore]
    fn real_profile_read_only_decrypt() {
        let Some(ud) = find_user_data() else {
            eprintln!("no Electron profile found");
            return;
        };
        let p = ElectronProfile::open(&ud).expect("master key unwraps");
        eprintln!("key unwrapped from {}", ud.display());
        for rel in [
            "northstar/settings.json",
            "northstar/tabs-state.json",
            "browsing-history.json",
            "passwords.dat",
            "site-permissions.dat",
        ] {
            let path = ud.join(rel);
            let len = fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            if len == 0 {
                eprintln!("{rel}: empty or missing");
                continue;
            }
            match p.read_json(rel) {
                Ok(v) => {
                    let shape = match &v {
                        Value::Array(a) => format!("array[{}]", a.len()),
                        Value::Object(o) => format!("object{{{} keys}}", o.len()),
                        _ => "scalar".into(),
                    };
                    eprintln!("{rel}: decrypted OK ({shape})");
                }
                Err(e) => eprintln!("{rel}: FAILED {e}"),
            }
        }
    }
}
