//! The package appended to the setup program, and unpacking it.
//!
//! Layout: `[setup program][package zip][zip length: u64 LE][MAGIC]`.

use std::{
    fs,
    io::{Read, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
};

pub const MAGIC: &[u8; 8] = b"NSSETUP1";
const FOOTER: u64 = 16;

/// Where the package sits in `exe`: (setup program length, package length).
/// `None` when nothing is appended.
pub fn locate(exe: &Path) -> std::io::Result<Option<(u64, u64)>> {
    let mut f = fs::File::open(exe)?;
    let size = f.metadata()?.len();
    if size < FOOTER {
        return Ok(None);
    }
    f.seek(SeekFrom::Start(size - FOOTER))?;
    let mut footer = [0u8; 16];
    f.read_exact(&mut footer)?;
    if &footer[8..] != MAGIC {
        return Ok(None);
    }
    let len = u64::from_le_bytes(footer[..8].try_into().unwrap());
    if len + FOOTER > size {
        return Ok(None);
    }
    Ok(Some((size - FOOTER - len, len)))
}

/// The appended package, read in place (it is ~190 MB; nothing is copied
/// into memory).
pub fn open(exe: &Path) -> Result<Part<fs::File>, String> {
    let (start, len) = locate(exe).map_err(|e| e.to_string())?.ok_or("This setup program carries no package.")?;
    Part::new(fs::File::open(exe).map_err(|e| e.to_string())?, start, len).map_err(|e| e.to_string())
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

/// The setup program alone (what is kept as the uninstaller).
pub fn program(exe: &Path) -> Result<Vec<u8>, String> {
    let all = fs::read(exe).map_err(|e| e.to_string())?;
    let end = locate(exe).map_err(|e| e.to_string())?.map(|(s, _)| s as usize).unwrap_or(all.len());
    Ok(all[..end].to_vec())
}

/// `program` with `package` appended (what `package.ps1` builds).
pub fn bundle(program: &[u8], package: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(program.len() + package.len() + FOOTER as usize);
    out.extend_from_slice(program);
    out.extend_from_slice(package);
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
