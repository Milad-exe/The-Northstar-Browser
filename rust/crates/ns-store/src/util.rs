//! Small shared helpers: clock, ISO timestamps, atomic file writes.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

/// Milliseconds since the Unix epoch (`Date.now()`).
pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// `new Date(ms).toISOString()` — `2026-11-20T12:34:56.789Z`.
pub fn iso_from_ms(ms: i64) -> String {
    match chrono::DateTime::from_timestamp_millis(ms) {
        Some(d) => d.format("%Y-%m-%dT%H:%M:%S%.3fZ").to_string(),
        None => String::new(),
    }
}

/// `new Date().toISOString()`.
pub fn now_iso() -> String {
    iso_from_ms(now_ms())
}

/// `Date.parse(s)` for the ISO/RFC3339 strings this store writes. `None` = NaN.
pub fn parse_iso_ms(s: &str) -> Option<i64> {
    let s = s.trim();
    if s.is_empty() {
        return None;
    }
    if let Ok(d) = chrono::DateTime::parse_from_rfc3339(s) {
        return Some(d.timestamp_millis());
    }
    // Date-only form ("2026-01-02") parses as UTC midnight in JS.
    if let Ok(d) = chrono::NaiveDate::parse_from_str(s, "%Y-%m-%d") {
        return d.and_hms_opt(0, 0, 0).map(|t| t.and_utc().timestamp_millis());
    }
    None
}

/// Write `bytes` to a sibling temp file, then rename over `path`, so a crash
/// mid-write never leaves a truncated file behind.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)?;
        }
    }
    let tmp = tmp_path(path);
    {
        let mut f = fs::File::create(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    match fs::rename(&tmp, path) {
        Ok(()) => Ok(()),
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            Err(e)
        }
    }
}

fn tmp_path(path: &Path) -> PathBuf {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    path.with_file_name(format!("{name}.{}.tmp", std::process::id()))
}

/// The Electron build's userData folder. The native store must never write
/// into it; reading it is import-only. (`%APPDATA%\Northstar` is not one: it
/// is the native build's own profile since it replaced the Electron build,
/// and listing it sent every launch to a throwaway profile.)
pub fn electron_profile_dirs() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(appdata) = std::env::var_os("APPDATA") {
        out.push(PathBuf::from(appdata).join("northstar-browser"));
    }
    out
}

/// True when `dir` is (or lies inside) an Electron profile folder.
pub fn is_inside_electron_profile(dir: &Path) -> bool {
    let norm = |p: &Path| -> String {
        let p = fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        p.to_string_lossy().replace('/', "\\").trim_start_matches(r"\\?\").to_lowercase()
    };
    let d = norm(dir);
    electron_profile_dirs().iter().any(|e| {
        let e = norm(e);
        d == e || d.starts_with(&format!("{e}\\"))
    })
}

/// JS-truthy string field: present, a string, non-empty.
pub(crate) fn opt_nonempty(s: Option<&str>) -> Option<String> {
    s.filter(|s| !s.is_empty()).map(str::to_string)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso_round_trip() {
        let s = iso_from_ms(1_700_000_000_123);
        assert_eq!(s, "2023-11-14T22:13:20.123Z");
        assert_eq!(parse_iso_ms(&s), Some(1_700_000_000_123));
        assert_eq!(parse_iso_ms("nope"), None);
    }

    #[test]
    fn atomic_write_replaces() {
        let d = tempfile::tempdir().unwrap();
        let p = d.path().join("a/b.json");
        write_atomic(&p, b"one").unwrap();
        write_atomic(&p, b"two").unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"two");
        assert_eq!(fs::read_dir(p.parent().unwrap()).unwrap().count(), 1, "no temp file left");
    }

    #[test]
    fn electron_profile_guard() {
        if let Some(e) = electron_profile_dirs().first() {
            assert!(is_inside_electron_profile(e));
            assert!(is_inside_electron_profile(&e.join("northstar")));
        }
        let d = tempfile::tempdir().unwrap();
        assert!(!is_inside_electron_profile(d.path()));
        // The native build's own profile folder.
        if let Some(appdata) = std::env::var_os("APPDATA") {
            assert!(!is_inside_electron_profile(&PathBuf::from(appdata).join("Northstar")));
        }
    }
}
