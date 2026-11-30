//! Hashing, signature checks and zip archives: the shell's one door to
//! `sha2`, `rsa`, `p256` and `zip`, so a change of library touches this
//! file only.

use std::{
    io::{Cursor, Read},
    path::{Path, PathBuf},
};

// The fixtures' zip writer (dev builds) only.
#[cfg(feature = "dev")]
use std::io::Write;

use sha2::{Digest, Sha256};

// ── Hashing ──────────────────────────────────────────────────────────────────

/// SHA-256 of `data`.
pub fn sha256(data: &[u8]) -> [u8; 32] {
    Sha256::digest(data).into()
}

/// SHA-256 of `data` as lower-case hex.
pub fn sha256_hex(data: &[u8]) -> String {
    hex(&sha256(data))
}

/// SHA-256 of a file as lower-case hex, read in chunks (the engine's DLLs
/// are large). `None` when it cannot be read.
pub fn sha256_file_hex(path: &Path) -> Option<String> {
    let mut f = std::fs::File::open(path).ok()?;
    let mut h = Sha256::new();
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = f.read(&mut buf).ok()?;
        if n == 0 {
            break;
        }
        h.update(&buf[..n]);
    }
    Some(hex(&h.finalize()))
}

/// Bytes as lower-case hex.
pub fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// SHA-1, for the legacy CRX2 format only (small, self-contained).
fn sha1(data: &[u8]) -> [u8; 20] {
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

// ── Signatures ───────────────────────────────────────────────────────────────

/// Whether `sig` signs `data` over SHA-256 under the public key `der` (a DER
/// SubjectPublicKeyInfo): RSA (PKCS#1 v1.5) or ECDSA P-256 (a DER
/// signature) — whichever the key is.
pub fn verify_sha256(data: &[u8], der: &[u8], sig: &[u8]) -> bool {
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

/// Whether `sig` signs `data` with RSA (PKCS#1 v1.5) over SHA-1 under the
/// public key `der` — the legacy CRX2 signature.
pub fn verify_sha1_rsa(data: &[u8], der: &[u8], sig: &[u8]) -> bool {
    use rsa::pkcs8::DecodePublicKey;
    let Ok(k) = rsa::RsaPublicKey::from_public_key_der(der) else { return false };
    // The DigestInfo prefix for SHA-1.
    let mut digest_info = vec![0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14];
    digest_info.extend_from_slice(&sha1(data));
    k.verify(rsa::Pkcs1v15Sign::new_unprefixed(), &digest_info, sig).is_ok()
}

/// A P-256 signing key for the smoke run's fixtures and the tests (a
/// self-signed TLS certificate, a signed `.crx`); the browser itself only
/// verifies.
#[cfg(feature = "dev")]
pub struct EcKey(p256::SecretKey);

#[cfg(feature = "dev")]
impl EcKey {
    /// The key whose scalar is the SHA-256 of `seed`: the same on every run.
    pub fn from_seed(seed: &[u8]) -> Self {
        EcKey(p256::SecretKey::from_slice(&sha256(seed)).expect("a SHA-256 is a valid P-256 scalar"))
    }

    /// The public key as a DER SubjectPublicKeyInfo.
    pub fn public_key_der(&self) -> Vec<u8> {
        use p256::pkcs8::EncodePublicKey;
        self.0.public_key().to_public_key_der().expect("a P-256 key encodes").as_bytes().to_vec()
    }

    /// The private key as PKCS#8 DER.
    pub fn pkcs8_der(&self) -> Vec<u8> {
        use p256::pkcs8::EncodePrivateKey;
        self.0.to_pkcs8_der().expect("a P-256 key encodes").as_bytes().to_vec()
    }

    /// ECDSA over SHA-256 of `msg`, as a DER signature.
    pub fn sign(&self, msg: &[u8]) -> Vec<u8> {
        use p256::ecdsa::{signature::Signer, Signature, SigningKey};
        let sig: Signature = SigningKey::from(&self.0).sign(msg);
        sig.to_der().as_bytes().to_vec()
    }
}

// ── Zip archives ─────────────────────────────────────────────────────────────

/// A zip archive read from memory.
pub struct Archive<'a>(zip::ZipArchive<Cursor<&'a [u8]>>);

/// One entry of an [`Archive`].
pub struct Entry {
    /// Its path, `None` when it would escape the folder it unpacks into
    /// (`..`, an absolute path).
    pub path: Option<PathBuf>,
    /// The name as the archive stores it (for messages).
    pub name: String,
    pub is_dir: bool,
}

impl<'a> Archive<'a> {
    pub fn open(bytes: &'a [u8]) -> Result<Self, String> {
        zip::ZipArchive::new(Cursor::new(bytes)).map(Archive).map_err(|e| e.to_string())
    }

    /// How many entries it holds.
    pub fn count(&self) -> usize {
        self.0.len()
    }

    pub fn entry(&mut self, i: usize) -> Result<Entry, String> {
        let f = self.0.by_index(i).map_err(|e| e.to_string())?;
        Ok(Entry { path: f.enclosed_name(), name: f.name().to_string(), is_dir: f.is_dir() })
    }

    /// Entry `i`'s contents, unpacked.
    pub fn read(&mut self, i: usize) -> Result<Vec<u8>, String> {
        let mut f = self.0.by_index(i).map_err(|e| e.to_string())?;
        let mut buf = Vec::with_capacity(f.size() as usize);
        f.read_to_end(&mut buf).map_err(|e| e.to_string())?;
        Ok(buf)
    }
}

/// A zip archive of `files` (name, contents), deflated: the smoke run's
/// stand-in packages and the tests'.
#[cfg(feature = "dev")]
pub fn zip_of<N: AsRef<str>>(files: &[(N, &[u8])]) -> Vec<u8> {
    let mut out = Cursor::new(Vec::new());
    {
        let mut z = zip::ZipWriter::new(&mut out);
        for (name, data) in files {
            // Writing to memory cannot fail.
            z.start_file(name.as_ref(), zip::write::SimpleFileOptions::default()).expect("zip entry");
            z.write_all(data).expect("zip write");
        }
        z.finish().expect("zip finish");
    }
    out.into_inner()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_matches_known_vectors() {
        assert_eq!(sha256_hex(b""), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
        assert_eq!(sha256_hex(b"abc"), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
        let p = std::env::temp_dir().join(format!("ns-codec-{}.bin", std::process::id()));
        // Larger than one read chunk.
        let big = vec![0x5au8; 600 * 1024];
        std::fs::write(&p, &big).unwrap();
        assert_eq!(sha256_file_hex(&p), Some(sha256_hex(&big)));
        std::fs::remove_file(&p).unwrap();
        assert_eq!(sha256_file_hex(&p), None);
    }

    #[test]
    fn sha1_matches_known_vectors() {
        assert_eq!(hex(&sha1(b"abc")), "a9993e364706816aba3e25717850c26c9cd0d89d");
        assert_eq!(hex(&sha1(b"")), "da39a3ee5e6b4b0d3255bfef95601890afd80709");
    }

    #[test]
    fn ecdsa_signatures_verify_and_tampering_fails() {
        let key = EcKey::from_seed(b"codec test");
        let der = key.public_key_der();
        let sig = key.sign(b"signed data");
        assert!(verify_sha256(b"signed data", &der, &sig));
        assert!(!verify_sha256(b"signed datA", &der, &sig));
        assert!(!verify_sha256(b"signed data", &EcKey::from_seed(b"other").public_key_der(), &sig));
        assert!(!verify_sha256(b"signed data", b"not a key", &sig));
        assert!(!verify_sha1_rsa(b"signed data", &der, &sig), "not an RSA key");
        // The same seed gives the same key; PKCS#8 carries the public point.
        assert_eq!(EcKey::from_seed(b"codec test").public_key_der(), der);
        assert!(key.pkcs8_der().len() > 32);
    }

    #[test]
    fn rsa_signatures_verify() {
        use rsa::{pkcs1v15::SigningKey, pkcs8::EncodePublicKey, signature::{SignatureEncoding, Signer}, RsaPrivateKey};
        // A small key keeps the test quick; the check does not depend on size.
        let mut rng = Seeded(1);
        let sk = RsaPrivateKey::new(&mut rng, 1024).unwrap();
        let der = sk.to_public_key().to_public_key_der().unwrap().as_bytes().to_vec();
        let sig = SigningKey::<Sha256>::new(sk.clone()).sign(b"payload").to_vec();
        assert!(verify_sha256(b"payload", &der, &sig));
        assert!(!verify_sha256(b"payload!", &der, &sig));
        let mut digest_info = vec![0x30, 0x21, 0x30, 0x09, 0x06, 0x05, 0x2b, 0x0e, 0x03, 0x02, 0x1a, 0x05, 0x00, 0x04, 0x14];
        digest_info.extend_from_slice(&sha1(b"payload"));
        let sig1 = sk.sign(rsa::Pkcs1v15Sign::new_unprefixed(), &digest_info).unwrap();
        assert!(verify_sha1_rsa(b"payload", &der, &sig1));
        assert!(!verify_sha1_rsa(b"payload!", &der, &sig1));
    }

    /// A deterministic generator for the RSA test key (not for real keys).
    struct Seeded(u64);
    impl rsa::rand_core::RngCore for Seeded {
        fn next_u32(&mut self) -> u32 {
            self.next_u64() as u32
        }
        fn next_u64(&mut self) -> u64 {
            // xorshift64*
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }
        fn fill_bytes(&mut self, dest: &mut [u8]) {
            for c in dest.chunks_mut(8) {
                let v = self.next_u64().to_le_bytes();
                c.copy_from_slice(&v[..c.len()]);
            }
        }
        fn try_fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), rsa::rand_core::Error> {
            self.fill_bytes(dest);
            Ok(())
        }
    }
    impl rsa::rand_core::CryptoRng for Seeded {}

    #[test]
    fn zip_round_trip_flags_escaping_names() {
        let z = zip_of(&[("a/b.txt", &b"hello"[..]), ("../evil", b"x")]);
        let mut a = Archive::open(&z).unwrap();
        assert_eq!(a.count(), 2);
        let e = a.entry(0).unwrap();
        assert_eq!((e.path, e.name.as_str(), e.is_dir), (Some(PathBuf::from("a/b.txt")), "a/b.txt", false));
        assert_eq!(a.read(0).unwrap(), b"hello");
        assert_eq!(a.entry(1).unwrap().path, None);
        assert!(a.entry(2).is_err());
        assert!(Archive::open(b"not a zip").is_err());
    }
}
