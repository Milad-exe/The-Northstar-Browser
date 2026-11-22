//! The package appended to the setup program, and unpacking it.
//!
//! Layout: `[setup program][package zip][zip length: u64 LE][MAGIC]`.

use std::{
    fs,
    io::{Read, Seek, SeekFrom},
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

/// Read the appended package.
pub fn read(exe: &Path) -> Result<Vec<u8>, String> {
    let (start, len) = locate(exe).map_err(|e| e.to_string())?.ok_or("This setup program carries no package.")?;
    let mut f = fs::File::open(exe).map_err(|e| e.to_string())?;
    f.seek(SeekFrom::Start(start)).map_err(|e| e.to_string())?;
    let mut buf = vec![0u8; len as usize];
    f.read_exact(&mut buf).map_err(|e| e.to_string())?;
    Ok(buf)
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

/// Unpack `zip` into `into` (created). A single top folder shared by every
/// entry (`Northstar/…`) is dropped. Entries that would land outside are
/// refused.
pub fn unpack(zip: &[u8], into: &Path) -> Result<(), String> {
    let mut z = zip::ZipArchive::new(std::io::Cursor::new(zip)).map_err(|e| format!("The package is damaged: {e}"))?;
    let names: Vec<PathBuf> = (0..z.len()).filter_map(|i| z.by_index(i).ok().and_then(|f| f.enclosed_name())).collect();
    let top = names.first().and_then(|p| p.components().next()).map(|c| c.as_os_str().to_owned());
    let strip = top.filter(|t| names.iter().all(|p| p.components().count() > 1 && p.components().next().map(|c| c.as_os_str() == t.as_os_str()).unwrap_or(false)));
    fs::create_dir_all(into).map_err(|e| e.to_string())?;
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
        let mut w = fs::File::create(&out).map_err(|e| format!("{}: {e}", out.display()))?;
        std::io::copy(&mut f, &mut w).map_err(|e| format!("{}: {e}", out.display()))?;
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
    use std::io::Write;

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
        assert_eq!(read(&exe).unwrap(), b"PACKAGE");
        assert_eq!(program(&exe).unwrap(), b"PROGRAM");
        fs::write(&exe, b"PROGRAM").unwrap();
        assert!(read(&exe).is_err());
        assert_eq!(program(&exe).unwrap(), b"PROGRAM");
        let _ = fs::remove_dir_all(&d);
    }

    #[test]
    fn unpack_drops_the_shared_top_folder() {
        let d = tmp("unpack");
        let z = zip_of(&[("Northstar/northstar.exe", b"exe"), ("Northstar/resources/renderer/a.txt", b"ui")]);
        unpack(&z, &d.join("a")).unwrap();
        assert_eq!(fs::read(d.join("a").join("northstar.exe")).unwrap(), b"exe");
        assert!(d.join("a").join("resources").join("renderer").join("a.txt").is_file());
        // A flat package (what Compress-Archive writes) unpacks as it is.
        let z = zip_of(&[("northstar.exe", b"exe"), ("resources/renderer/a.txt", b"ui")]);
        unpack(&z, &d.join("b")).unwrap();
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
