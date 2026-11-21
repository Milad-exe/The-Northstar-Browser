//! `.crx` signature checking (features/crx-verify.js).
//!
//! An extension's id comes from its public key, and an unpacked manifest may
//! carry that key itself (`manifest.key`). Unchecked, a package could claim any
//! id — a store extension's, or one already installed — by pasting that
//! extension's key into its manifest. So:
//! - CRX3 / CRX2: the header's signatures must verify against the archive and
//!   the id is the signing key's. A `manifest.key` naming another id is
//!   refused; a missing one is filled in, so the installed id IS the signed id.
//! - A bare .zip has no signature: its `manifest.key` proves nothing and is
//!   dropped (the extension gets a path-derived id instead).

use base64::Engine;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// What an archive proved about itself.
#[derive(Debug, PartialEq)]
pub enum Verdict {
    Unsigned { zip_offset: usize },
    Signed { id: String, public_key: Vec<u8>, zip_offset: usize },
}

impl Verdict {
    pub fn zip_offset(&self) -> usize {
        match self {
            Verdict::Unsigned { zip_offset } | Verdict::Signed { zip_offset, .. } => *zip_offset,
        }
    }
}

/// Hex digits mapped 0-f → a-p (Chrome's id alphabet).
fn ap(hex: &str) -> String {
    hex.chars().map(|c| (b'a' + c.to_digit(16).unwrap_or(0) as u8) as char).collect()
}

/// Chrome's extension id: sha256 of the DER key, first 16 bytes, as a–p.
pub fn id_from_public_key(der: &[u8]) -> String {
    let h = Sha256::digest(der);
    ap(&h[..16].iter().map(|b| format!("{b:02x}")).collect::<String>())
}

fn varint(buf: &[u8], pos: &mut usize) -> Result<u64, String> {
    let (mut v, mut shift) = (0u64, 0);
    loop {
        let b = *buf.get(*pos).ok_or("truncated varint")?;
        *pos += 1;
        v |= ((b & 0x7f) as u64) << shift;
        if b & 0x80 == 0 {
            return Ok(v);
        }
        shift += 7;
        if shift > 49 {
            return Err("varint too long".into());
        }
    }
}

/// The length-delimited fields of a protobuf message (all CRX3 uses).
fn fields(buf: &[u8]) -> Result<Vec<(u64, &[u8])>, String> {
    let mut out = Vec::new();
    let mut pos = 0;
    while pos < buf.len() {
        let tag = varint(buf, &mut pos)?;
        match tag & 7 {
            2 => {
                let len = varint(buf, &mut pos)? as usize;
                let end = pos.checked_add(len).filter(|e| *e <= buf.len()).ok_or("truncated field")?;
                out.push((tag >> 3, &buf[pos..end]));
                pos = end;
            }
            0 => {
                varint(buf, &mut pos)?;
            }
            5 => pos += 4,
            1 => pos += 8,
            w => return Err(format!("unsupported wire type {w}")),
        }
    }
    Ok(out)
}

/// RSA (PKCS#1 v1.5) or ECDSA P-256 over SHA-256 — whichever the key is.
fn verify_sha256(data: &[u8], der: &[u8], sig: &[u8]) -> bool {
    use rsa::{pkcs8::DecodePublicKey, signature::Verifier};
    if let Ok(k) = rsa::RsaPublicKey::from_public_key_der(der) {
        let vk = rsa::pkcs1v15::VerifyingKey::<Sha256>::new(k);
        return rsa::pkcs1v15::Signature::try_from(sig).map(|s| vk.verify(data, &s).is_ok()).unwrap_or(false);
    }
    if let Ok(vk) = p256::ecdsa::VerifyingKey::from_public_key_der(der) {
        return p256::ecdsa::Signature::from_der(sig).map(|s| vk.verify(data, &s).is_ok()).unwrap_or(false);
    }
    false
}

fn verify_sha1_rsa(data: &[u8], der: &[u8], sig: &[u8]) -> bool {
    use rsa::pkcs8::DecodePublicKey;
    let Ok(k) = rsa::RsaPublicKey::from_public_key_der(der) else { return false };
    let digest = sha1_digest(data);
    k.verify(rsa::Pkcs1v15Sign::new_unprefixed(), &with_sha1_prefix(&digest), sig).is_ok()
}

/// SHA-1 for the legacy CRX2 format (small, self-contained).
fn sha1_digest(data: &[u8]) -> [u8; 20] {
    let mut h: [u32; 5] = [0x67452301, 0xEFCDAB89, 0x98BADCFE, 0x10325476, 0xC3D2E1F0];
    let mut msg = data.to_vec();
    let bits = (data.len() as u64).wrapping_mul(8);
    msg.push(0x80);
    while msg.len() % 64 != 56 {
        msg.push(0);
    }
    msg.extend_from_slice(&bits.to_be_bytes());
    for chunk in msg.chunks(64) {
        let mut w = [0u32; 80];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[4 * i], chunk[4 * i + 1], chunk[4 * i + 2], chunk[4 * i + 3]]);
        }
        for i in 16..80 {
            w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]).rotate_left(1);
        }
        let [mut a, mut b, mut c, mut d, mut e] = h;
        for (i, wi) in w.iter().enumerate() {
            let (f, k) = match i {
                0..=19 => ((b & c) | (!b & d), 0x5A827999),
                20..=39 => (b ^ c ^ d, 0x6ED9EBA1),
                40..=59 => ((b & c) | (b & d) | (c & d), 0x8F1BBCDC),
                _ => (b ^ c ^ d, 0xCA62C1D6),
            };
            let t = a.rotate_left(5).wrapping_add(f).wrapping_add(e).wrapping_add(k).wrapping_add(*wi);
            e = d;
            d = c;
            c = b.rotate_left(30);
            b = a;
            a = t;
        }
        for (x, y) in h.iter_mut().zip([a, b, c, d, e]) {
            *x = x.wrapping_add(y);
        }
    }
    let mut out = [0u8; 20];
    for (i, v) in h.iter().enumerate() {
        out[4 * i..4 * i + 4].copy_from_slice(&v.to_be_bytes());
    }
    out
}

/// The DigestInfo prefix for SHA-1 (PKCS#1 v1.5).
fn with_sha1_prefix(digest: &[u8; 20]) -> Vec<u8> {
    let mut v = vec![0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14];
    v.extend_from_slice(digest);
    v
}

fn u32le(buf: &[u8], at: usize) -> Result<usize, String> {
    buf.get(at..at + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]) as usize).ok_or_else(|| "truncated header".into())
}

/// Inspect a .crx/.zip: a bare zip is `Unsigned`; a crx must verify.
pub fn verify(buf: &[u8]) -> Result<Verdict, String> {
    if buf.len() < 12 || &buf[..4] != b"Cr24" {
        return Ok(Verdict::Unsigned { zip_offset: 0 });
    }
    match u32le(buf, 4)? {
        2 => {
            let (key_len, sig_len) = (u32le(buf, 8)?, u32le(buf, 12)?);
            let zip_offset = 16 + key_len + sig_len;
            if zip_offset > buf.len() {
                return Err("truncated CRX2 header".into());
            }
            let der = &buf[16..16 + key_len];
            if !verify_sha1_rsa(&buf[zip_offset..], der, &buf[16 + key_len..zip_offset]) {
                return Err("the .crx signature does not match its contents".into());
            }
            Ok(Verdict::Signed { id: id_from_public_key(der), public_key: der.to_vec(), zip_offset })
        }
        3 => {
            let header_len = u32le(buf, 8)?;
            let zip_offset = 12 + header_len;
            if zip_offset > buf.len() {
                return Err("truncated CRX3 header".into());
            }
            let header = &buf[12..zip_offset];
            let mut proofs: Vec<(&[u8], &[u8])> = Vec::new();
            let mut signed_data: Option<&[u8]> = None;
            for (f, bytes) in fields(header)? {
                match f {
                    // sha256_with_rsa = 2, sha256_with_ecdsa = 3
                    2 | 3 => {
                        let (mut der, mut sig) = (None, None);
                        for (pf, pb) in fields(bytes)? {
                            match pf {
                                1 => der = Some(pb),
                                2 => sig = Some(pb),
                                _ => {}
                            }
                        }
                        if let (Some(d), Some(s)) = (der, sig) {
                            proofs.push((d, s));
                        }
                    }
                    10000 => signed_data = Some(bytes),
                    _ => {}
                }
            }
            let sd = signed_data.ok_or("the .crx has no signed header")?;
            let crx_id = fields(sd)?
                .into_iter()
                .find(|(f, _)| *f == 1)
                .map(|(_, b)| ap(&b.iter().map(|x| format!("{x:02x}")).collect::<String>()))
                .ok_or("the .crx header names no id")?;
            let mut signed = b"CRX3 SignedData\x00".to_vec();
            signed.extend_from_slice(&(sd.len() as u32).to_le_bytes());
            signed.extend_from_slice(sd);
            signed.extend_from_slice(&buf[zip_offset..]);
            let mut id_key = None;
            for (der, sig) in &proofs {
                if !verify_sha256(&signed, der, sig) {
                    return Err("the .crx signature does not match its contents".into());
                }
                if id_from_public_key(der) == crx_id {
                    id_key = Some(der.to_vec());
                }
            }
            let key = id_key.ok_or("the .crx is not signed by the key its id comes from")?;
            Ok(Verdict::Signed { id: crx_id, public_key: key, zip_offset })
        }
        v => Err(format!("unknown .crx version {v}")),
    }
}

/// Bring `manifest.key` in line with what the archive proved; Err when it
/// would impersonate another id. Returns whether the manifest changed.
pub fn reconcile_key(manifest: &mut Value, verdict: &Verdict) -> Result<bool, String> {
    let Some(m) = manifest.as_object_mut() else { return Err("manifest.json is not an object".into()) };
    match verdict {
        Verdict::Unsigned { .. } => Ok(m.remove("key").is_some()),
        Verdict::Signed { id, public_key, .. } => {
            if let Some(k) = m.get("key").and_then(Value::as_str) {
                let claimed = base64::engine::general_purpose::STANDARD.decode(k).ok().map(|d| id_from_public_key(&d));
                if claimed.as_deref() != Some(id.as_str()) {
                    return Err("the manifest \"key\" claims a different extension id than the .crx was signed with".into());
                }
                return Ok(false);
            }
            m.insert("key".into(), Value::String(base64::engine::general_purpose::STANDARD.encode(public_key)));
            Ok(true)
        }
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;
    use p256::{
        ecdsa::{signature::Signer, Signature, SigningKey},
        pkcs8::EncodePublicKey,
    };

    fn pb_field(field: u64, bytes: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        let put = |mut v: u64, out: &mut Vec<u8>| loop {
            let b = (v & 0x7f) as u8;
            v >>= 7;
            if v == 0 {
                out.push(b);
                break;
            }
            out.push(b | 0x80);
        };
        put((field << 3) | 2, &mut out);
        put(bytes.len() as u64, &mut out);
        out.extend_from_slice(bytes);
        out
    }

    /// A CRX3 signed with a fresh P-256 key around `zip`; `tamper` flips a
    /// byte of the archive after signing. Returns (crx, id).
    pub fn make_crx(zip: &[u8], tamper: bool) -> (Vec<u8>, String) {
        let sk = SigningKey::from_bytes(&[7u8; 32].into()).unwrap();
        let der = p256::PublicKey::from(sk.verifying_key()).to_public_key_der().unwrap().as_bytes().to_vec();
        let id_bytes: Vec<u8> = Sha256::digest(&der)[..16].to_vec();
        let id = id_from_public_key(&der);
        let sd = pb_field(1, &id_bytes);
        let mut signed = b"CRX3 SignedData\x00".to_vec();
        signed.extend_from_slice(&(sd.len() as u32).to_le_bytes());
        signed.extend_from_slice(&sd);
        signed.extend_from_slice(zip);
        let sig: Signature = sk.sign(&signed);
        let proof = [pb_field(1, &der), pb_field(2, sig.to_der().as_bytes())].concat();
        let header = [pb_field(3, &proof), pb_field(10000, &sd)].concat();
        let mut out = b"Cr24".to_vec();
        out.extend_from_slice(&3u32.to_le_bytes());
        out.extend_from_slice(&(header.len() as u32).to_le_bytes());
        out.extend_from_slice(&header);
        out.extend_from_slice(zip);
        if tamper {
            let n = out.len() - 1;
            out[n] ^= 1;
        }
        (out, id)
    }

    #[test]
    fn signed_crx3_verifies_and_names_its_id() {
        let (crx, id) = make_crx(b"PK\x03\x04zipbytes", false);
        let v = verify(&crx).unwrap();
        assert!(matches!(&v, Verdict::Signed { id: got, .. } if *got == id));
        assert_eq!(&crx[v.zip_offset()..], b"PK\x03\x04zipbytes");
        assert_eq!(id.len(), 32);
        assert!(id.chars().all(|c| ('a'..='p').contains(&c)));
    }

    #[test]
    fn tampered_crx_is_refused() {
        let (crx, _) = make_crx(b"PK\x03\x04zipbytes", true);
        assert!(verify(&crx).is_err());
    }

    #[test]
    fn bare_zip_is_unsigned_and_loses_its_key() {
        assert_eq!(verify(b"PK\x03\x04....").unwrap(), Verdict::Unsigned { zip_offset: 0 });
        let mut m = serde_json::json!({"name": "x", "key": "AAAA"});
        assert!(reconcile_key(&mut m, &Verdict::Unsigned { zip_offset: 0 }).unwrap());
        assert!(m.get("key").is_none());
    }

    #[test]
    fn manifest_key_must_match_the_signer() {
        let (crx, _) = make_crx(b"PK", false);
        let v = verify(&crx).unwrap();
        let mut fill = serde_json::json!({"name": "x"});
        assert!(reconcile_key(&mut fill, &v).unwrap());
        let mut same = fill.clone();
        assert!(!reconcile_key(&mut same, &v).unwrap());
        let mut other = serde_json::json!({"name": "x", "key": base64::engine::general_purpose::STANDARD.encode(b"someone else")});
        assert!(reconcile_key(&mut other, &v).is_err());
    }

    #[test]
    fn sha1_matches_known_vectors() {
        let hex = |d: [u8; 20]| d.iter().map(|b| format!("{b:02x}")).collect::<String>();
        assert_eq!(hex(sha1_digest(b"abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(hex(sha1_digest(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    }
}
