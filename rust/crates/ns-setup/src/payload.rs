//! The package appended to the setup program, and unpacking it.
//!
//! Layout: `[setup program][package zip][footer][signature]`, the footer
//! being the setup program's own certificate table size (u64 LE), the zip's
//! length (u64 LE) and [`MAGIC`].
//!
//! Signing (package.ps1, optional): an Authenticode signature is a table at
//! the end of the file that the PE header points at, and it covers every
//! byte before it, so the package sits inside the signed bytes and the
//! installer is signed last, its table after the footer (signtool pads to
//! 8 bytes first). The setup program is signed on its own beforehand; its
//! header's pointer to that inner table is cleared in the bundle (the
//! pointer is not part of what a signature covers) and put back when the
//! program is written out as `uninstall.exe`, which so keeps a valid
//! signature of its own.

use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

pub const MAGIC: &[u8; 8] = b"NSSETUP2";
const FOOTER: u64 = 24;

/// Where the package sits in a setup program.
#[derive(Debug, PartialEq)]
pub struct Layout {
    /// The setup program's length (the package starts here).
    pub start: u64,
    pub len: u64,
    /// The setup program's own certificate table, at its end (0: unsigned).
    pub inner_cert: u64,
}

/// The PE security directory entry (Authenticode's certificate table):
/// where the entry sits in the header, and the table's (file offset, size).
/// None when `head` is not a PE header.
fn security_dir(head: &[u8]) -> Option<(usize, u32, u32)> {
    let u16_at = |i: usize| head.get(i..i + 2).map(|b| u16::from_le_bytes([b[0], b[1]]));
    let u32_at = |i: usize| head.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]]));
    if head.get(..2)? != b"MZ" {
        return None;
    }
    let pe = u32_at(0x3C)? as usize;
    if head.get(pe..pe + 4)? != b"PE\0\0" {
        return None;
    }
    let opt = pe + 24;
    let entry = opt + if u16_at(opt)? == 0x20B { 144 } else { 128 };
    Some((entry, u32_at(entry)?, u32_at(entry + 4)?))
}

/// The first 4 KB of `f`: enough for the PE header.
fn read_head(f: &mut fs::File) -> std::io::Result<Vec<u8>> {
    let mut head = Vec::with_capacity(4096);
    f.seek(SeekFrom::Start(0))?;
    Read::by_ref(f).take(4096).read_to_end(&mut head)?;
    Ok(head)
}

/// Where the package sits in `exe`; `None` when nothing is appended.
pub fn locate(exe: &Path) -> std::io::Result<Option<Layout>> {
    let mut f = fs::File::open(exe)?;
    let size = f.metadata()?.len();
    // A signed installer: the footer ends where the signature's table starts.
    let mut end = match security_dir(&read_head(&mut f)?) {
        Some((_, at, len)) if at > 0 && at as u64 + len as u64 == size => at as u64,
        _ => size,
    };
    if end < FOOTER {
        return Ok(None);
    }
    // Up to 7 bytes of padding before that table (the tag never ends in 0).
    let tail_len = (FOOTER + 7).min(end);
    let mut tail = vec![0u8; tail_len as usize];
    f.seek(SeekFrom::Start(end - tail_len))?;
    f.read_exact(&mut tail)?;
    let pad = tail.iter().rev().take(7).take_while(|b| **b == 0).count();
    if tail.len() < pad + FOOTER as usize {
        return Ok(None);
    }
    end -= pad as u64;
    let footer = &tail[tail.len() - pad - FOOTER as usize..tail.len() - pad];
    if &footer[16..] != MAGIC {
        return Ok(None);
    }
    let inner_cert = u64::from_le_bytes(footer[..8].try_into().unwrap());
    let len = u64::from_le_bytes(footer[8..16].try_into().unwrap());
    if len + FOOTER > end {
        return Ok(None);
    }
    let start = end - FOOTER - len;
    Ok((inner_cert <= start).then_some(Layout { start, len, inner_cert }))
}

/// The appended package, read in place (it is ~190 MB; nothing is copied
/// into memory).
pub fn open(exe: &Path) -> Result<Part<fs::File>, String> {
    let at = locate(exe).map_err(|e| e.to_string())?.ok_or("This setup program carries no package.")?;
    Part::new(fs::File::open(exe).map_err(|e| e.to_string())?, at.start, at.len).map_err(|e| e.to_string())
}

/// A window onto `len` bytes of `inner` from `start`, read and seeked as a
/// file of its own.
pub struct Part<R> {
    inner: R,
    start: u64,
    len: u64,
    pos: u64,
}

impl<R: Seek> Part<R> {
    pub fn new(mut inner: R, start: u64, len: u64) -> std::io::Result<Self> {
        inner.seek(SeekFrom::Start(start))?;
        Ok(Part { inner, start, len, pos: 0 })
    }
}

impl<R: Read> Read for Part<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let room = (self.len - self.pos).min(buf.len() as u64) as usize;
        let n = self.inner.read(&mut buf[..room])?;
        self.pos += n as u64;
        Ok(n)
    }
}

impl<R: Seek> Seek for Part<R> {
    fn seek(&mut self, to: SeekFrom) -> std::io::Result<u64> {
        let pos = match to {
            SeekFrom::Start(n) => n as i128,
            SeekFrom::End(n) => self.len as i128 + n as i128,
            SeekFrom::Current(n) => self.pos as i128 + n as i128,
        };
        if pos < 0 {
            return Err(std::io::Error::new(std::io::ErrorKind::InvalidInput, "seek before the package"));
        }
        self.pos = (pos as u64).min(self.len);
        self.inner.seek(SeekFrom::Start(self.start + self.pos))?;
        Ok(self.pos)
    }
}

/// The setup program alone (what is kept as the uninstaller), its header
/// pointing at its own signature again, or at none.
pub fn program(exe: &Path) -> Result<Vec<u8>, String> {
    let Some(at) = locate(exe).map_err(|e| e.to_string())? else { return fs::read(exe).map_err(|e| e.to_string()) };
    let f = fs::File::open(exe).map_err(|e| e.to_string())?;
    let mut out = Vec::with_capacity(at.start as usize);
    f.take(at.start).read_to_end(&mut out).map_err(|e| e.to_string())?;
    if let Some((entry, _, _)) = security_dir(&out) {
        let (table_at, table_len) = if at.inner_cert > 0 { ((at.start - at.inner_cert) as u32, at.inner_cert as u32) } else { (0, 0) };
        out[entry..entry + 4].copy_from_slice(&table_at.to_le_bytes());
        out[entry + 4..entry + 8].copy_from_slice(&table_len.to_le_bytes());
    }
    Ok(out)
}

/// `program` with `package` appended, as package.ps1 builds it before the
/// final signature.
#[cfg(test)]
pub fn bundle(program: &[u8], package: &[u8]) -> Vec<u8> {
    let mut out = program.to_vec();
    let inner_cert = match security_dir(program) {
        Some((entry, at, len)) if len > 0 => {
            assert_eq!(at as usize + len as usize, program.len(), "the signature ends the program");
            out[entry..entry + 8].fill(0);
            len as u64
        }
        _ => 0,
    };
    out.extend_from_slice(package);
    out.extend_from_slice(&inner_cert.to_le_bytes());
    out.extend_from_slice(&(package.len() as u64).to_le_bytes());
    out.extend_from_slice(MAGIC);
    out
}

/// Counts what passes through, for the progress bar.
struct Counted<'a, W> {
    inner: W,
    done: &'a mut u64,
    total: u64,
    progress: &'a mut dyn FnMut(u64, u64),
}

impl<W: Write> Write for Counted<'_, W> {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        let n = self.inner.write(buf)?;
        *self.done += n as u64;
        (self.progress)(*self.done, self.total);
        Ok(n)
    }
    fn flush(&mut self) -> std::io::Result<()> {
        self.inner.flush()
    }
}

/// Unpack the package `zip` into `into` (created), calling `progress` with
/// (bytes written, bytes in all) as it goes. A single top folder shared by
/// every entry (`Northstar/…`) is dropped. Entries that would land outside
/// are refused.
pub fn unpack(zip: impl Read + Seek, into: &Path, progress: &mut dyn FnMut(u64, u64)) -> Result<(), String> {
    let mut z = zip::ZipArchive::new(zip).map_err(|e| format!("The package is damaged: {e}"))?;
    let names: Vec<PathBuf> = (0..z.len()).filter_map(|i| z.by_index(i).ok().and_then(|f| f.enclosed_name())).collect();
    let total: u64 = (0..z.len()).filter_map(|i| z.by_index(i).ok().map(|f| f.size())).sum();
    let top = names.first().and_then(|p| p.components().next()).map(|c| c.as_os_str().to_owned());
    let strip = top.filter(|t| names.iter().all(|p| p.components().count() > 1 && p.components().next().map(|c| c.as_os_str() == t.as_os_str()).unwrap_or(false)));
    fs::create_dir_all(into).map_err(|e| e.to_string())?;
    let mut done = 0u64;
    for i in 0..z.len() {
        let mut f = z.by_index(i).map_err(|e| e.to_string())?;
        let Some(name) = f.enclosed_name() else { return Err(format!("Unsafe path in the package: {}", f.name())) };
        let rel: PathBuf = match &strip {
            Some(t) => name.strip_prefix(t).map(Path::to_path_buf).unwrap_or(name),
            None => name,
        };
        if rel.as_os_str().is_empty() {
            continue;
        }
        let out = into.join(&rel);
        if f.is_dir() {
            fs::create_dir_all(&out).map_err(|e| e.to_string())?;
            continue;
        }
        if let Some(p) = out.parent() {
            fs::create_dir_all(p).map_err(|e| e.to_string())?;
        }
        let file = fs::File::create(&out).map_err(|e| format!("{}: {e}", out.display()))?;
        let mut w = Counted { inner: std::io::BufWriter::with_capacity(1 << 20, file), done: &mut done, total, progress: &mut *progress };
        std::io::copy(&mut f, &mut w).and_then(|_| w.flush()).map_err(|e| format!("{}: {e}", out.display()))?;
    }
    Ok(())
}

/// Put `staged` in place of `dir`: the old folder moves aside first and comes
/// back if the swap fails (a file in use, usually the browser still running).
pub fn swap_in(staged: &Path, dir: &Path) -> Result<(), String> {
    let old = dir.with_extension("old");
    let _ = fs::remove_dir_all(&old);
    let had = dir.exists();
    if had {
        fs::rename(dir, &old).map_err(|e| format!("Northstar seems to be running — close it and try again. ({e})"))?;
    }
    if let Err(e) = fs::rename(staged, dir) {
        if had {
            let _ = fs::rename(&old, dir);
        }
        return Err(format!("Could not move the new files into place: {e}"));
    }
    if had {
        if let Err(e) = fs::remove_dir_all(&old) {
            eprintln!("setup: the old files stay in {}: {e}", old.display());
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp(name: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!("ns-setup-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&d);
        fs::create_dir_all(&d).unwrap();
        d
    }

    fn zip_of(files: &[(&str, &[u8])]) -> Vec<u8> {
        let mut out = std::io::Cursor::new(Vec::new());
        {
            let mut z = zip::ZipWriter::new(&mut out);
            for (n, d) in files {
                z.start_file(*n, zip::write::SimpleFileOptions::default()).unwrap();
                z.write_all(d).unwrap();
            }
            z.finish().unwrap();
        }
        out.into_inner()
    }

    #[test]
    fn bundle_round_trips() {
        let d = tmp("bundle");
        let exe = d.join("setup.exe");
        fs::write(&exe, bundle(b"PROGRAM", b"PACKAGE")).unwrap();
        let mut got = Vec::new();
        open(&exe).unwrap().read_to_end(&mut got).unwrap();
        assert_eq!(got, b"PACKAGE");
        assert_eq!(program(&exe).unwrap(), b"PROGRAM");
        fs::write(&exe, b"PROGRAM").unwrap();
        assert!(open(&exe).is_err());
        assert_eq!(program(&exe).unwrap(), b"PROGRAM");
        let _ = fs::remove_dir_all(&d);
    }

    /// A bare PE header (PE32+), `len` bytes long.
    fn fake_pe(len: usize) -> Vec<u8> {
        let mut b = vec![0u8; len];
        b[..2].copy_from_slice(b"MZ");
        b[0x3C..0x40].copy_from_slice(&0x80u32.to_le_bytes());
        b[0x80..0x84].copy_from_slice(b"PE\0\0");
        b[0x98..0x9A].copy_from_slice(&0x20Bu16.to_le_bytes());
        b
    }

    /// What signtool does: pad to 8 bytes, append a certificate table, and
    /// point the header's security directory at it.
    fn sign(mut file: Vec<u8>, table: u8) -> Vec<u8> {
        while file.len() % 8 != 0 {
            file.push(0);
        }
        let (entry, _, _) = security_dir(&file).unwrap();
        let at = file.len() as u32;
        file.extend_from_slice(&[table; 40]);
        file[entry..entry + 4].copy_from_slice(&at.to_le_bytes());
        file[entry + 4..entry + 8].copy_from_slice(&40u32.to_le_bytes());
        file
    }

    #[test]
    fn signed_installers_keep_their_package_and_the_uninstaller_its_signature() {
        let d = tmp("signed");
        let exe = d.join("setup.exe");
        let program = sign(fake_pe(1000), 0xAA);
        // Package lengths that leave the outer signature 0..7 bytes of padding.
        for package in [&b"PACKAGE"[..], b"PACKAGE-OF-ANOTHER-LENGTH", b"PACKAGE8"] {
            // Signed after bundling; and an unsigned bundle of a signed program.
            for outer in [true, false] {
                let mut file = bundle(&program, package);
                if outer {
                    file = sign(file, 0xBB);
                }
                fs::write(&exe, &file).unwrap();
                let at = locate(&exe).unwrap().unwrap();
                assert_eq!(at, Layout { start: program.len() as u64, len: package.len() as u64, inner_cert: 40 });
                let mut got = Vec::new();
                open(&exe).unwrap().read_to_end(&mut got).unwrap();
                assert_eq!(got, package);
                assert_eq!(program_of(&exe), program, "the uninstaller is the signed program, byte for byte");
            }
        }
        // An unsigned program in a signed bundle comes out with no signature pointer.
        let plain = fake_pe(1000);
        fs::write(&exe, sign(bundle(&plain, b"PACKAGE"), 0xBB)).unwrap();
        assert_eq!(program_of(&exe), plain);
        let _ = fs::remove_dir_all(&d);
    }

    fn program_of(exe: &Path) -> Vec<u8> {
        program(exe).unwrap()
    }

    #[test]
    fn unpack_drops_the_shared_top_folder() {
        let d = tmp("unpack");
        let z = zip_of(&[("Northstar/northstar.exe", b"exe"), ("Northstar/resources/renderer/a.txt", b"ui")]);
        let mut seen = (0, 0);
        unpack(std::io::Cursor::new(&z), &d.join("a"), &mut |done, total| seen = (done, total)).unwrap();
        assert_eq!(seen, (5, 5), "progress counts every byte written");
        assert_eq!(fs::read(d.join("a").join("northstar.exe")).unwrap(), b"exe");
        assert!(d.join("a").join("resources").join("renderer").join("a.txt").is_file());
        // A flat package (what Compress-Archive writes) unpacks as it is.
        let z = zip_of(&[("northstar.exe", b"exe"), ("resources/renderer/a.txt", b"ui")]);
        unpack(std::io::Cursor::new(&z), &d.join("b"), &mut |_, _| {}).unwrap();
        assert!(d.join("b").join("northstar.exe").is_file() && d.join("b").join("resources").is_dir());
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn swap_replaces_and_cleans_up() {
        let d = tmp("swap");
        let (dir, staged) = (d.join("Northstar"), d.join("new"));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("stale.txt"), b"old").unwrap();
        fs::create_dir_all(&staged).unwrap();
        fs::write(staged.join("northstar.exe"), b"new").unwrap();
        swap_in(&staged, &dir).unwrap();
        assert!(dir.join("northstar.exe").is_file() && !dir.join("stale.txt").exists());
        assert!(!d.join("Northstar.old").exists() && !staged.exists());
        let _ = fs::remove_dir_all(&d);
    }
}
