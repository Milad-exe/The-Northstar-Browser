//! Rotating file log (port of `features/log.js`) as a `log` crate backend.
//!
//! `<dir>/northstar.log`, rotated at 512 KB keeping one previous file
//! (`northstar.log.1`). Line format:
//! `<ISO time> <LEVEL padded to 5> [<target>] <message>`.
//! Warnings and errors also go to stderr. A broken log never breaks the app:
//! after a write failure it stops trying.

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const MAX_BYTES: u64 = 512 * 1024;
pub const KEEP: usize = 2;

struct State {
    file: Option<File>,
    size: u64,
    failed: bool,
}

pub struct FileLogger {
    path: PathBuf,
    level: log::LevelFilter,
    state: Mutex<State>,
}

impl FileLogger {
    /// A logger writing `<dir>/northstar.log`. Level comes from
    /// `NORTHSTAR_LOG_LEVEL` (debug/info/warn/error) or `default_level`.
    pub fn new(dir: &Path, default_level: log::LevelFilter) -> Self {
        let level = std::env::var("NORTHSTAR_LOG_LEVEL")
            .ok()
            .and_then(|l| match l.as_str() {
                "debug" => Some(log::LevelFilter::Debug),
                "info" => Some(log::LevelFilter::Info),
                "warn" => Some(log::LevelFilter::Warn),
                "error" => Some(log::LevelFilter::Error),
                _ => None,
            })
            .unwrap_or(default_level);
        let failed = std::fs::create_dir_all(dir).is_err();
        FileLogger { path: dir.join("northstar.log"), level, state: Mutex::new(State { file: None, size: 0, failed }) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn level(&self) -> log::LevelFilter {
        self.level
    }

    fn open(&self, st: &mut State, truncate: bool) {
        let f = if truncate {
            OpenOptions::new().write(true).create(true).truncate(true).open(&self.path)
        } else {
            OpenOptions::new().append(true).create(true).open(&self.path)
        };
        match f {
            Ok(f) => {
                st.size = f.metadata().map(|m| m.len()).unwrap_or(0);
                st.file = Some(f);
            }
            Err(_) => st.file = None,
        }
    }

    fn rotate(&self, st: &mut State) {
        if st.size < MAX_BYTES {
            return;
        }
        // Close before renaming: Windows refuses to rename an open file.
        st.file = None;
        for i in (1..KEEP).rev() {
            let from = if i == 1 { self.path.clone() } else { PathBuf::from(format!("{}.{}", self.path.display(), i - 1)) };
            let to = PathBuf::from(format!("{}.{}", self.path.display(), i));
            if from.exists() {
                let _ = std::fs::rename(&from, &to);
            }
        }
        // If the rename failed, start over rather than let the file grow.
        let truncate = st.size >= MAX_BYTES * 4;
        self.open(st, truncate);
    }

    /// Write one line (used by the `log::Log` impl; callable directly).
    pub fn write_line(&self, level: log::Level, scope: &str, message: &str) {
        let stamp = crate::util::now_iso();
        let line = format!("{stamp} {:<5} [{scope}] {message}", level.as_str());
        if level <= log::Level::Warn {
            eprintln!("{line}");
        }
        let Ok(mut st) = self.state.lock() else { return };
        if st.failed {
            return;
        }
        if st.file.is_none() {
            self.open(&mut st, false);
        }
        self.rotate(&mut st);
        let bytes = format!("{line}\n");
        let res = match st.file.as_mut() {
            Some(f) => f.write_all(bytes.as_bytes()),
            None => return,
        };
        match res {
            Ok(()) => st.size += bytes.len() as u64,
            Err(_) => st.failed = true,
        }
    }

    /// The last `n` lines of the current file.
    pub fn tail(&self, n: usize) -> String {
        tail_file(&self.path, n)
    }
}

/// The last `n` lines of a file ("" if unreadable).
pub fn tail_file(path: &Path, n: usize) -> String {
    match std::fs::read_to_string(path) {
        Ok(t) => {
            let lines: Vec<&str> = t.split('\n').collect();
            lines[lines.len().saturating_sub(n)..].join("\n")
        }
        Err(_) => String::new(),
    }
}

impl log::Log for FileLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= self.level
    }

    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            self.write_line(record.level(), record.target(), &record.args().to_string());
        }
    }

    fn flush(&self) {
        if let Ok(mut st) = self.state.lock() {
            if let Some(f) = st.file.as_mut() {
                let _ = f.flush();
            }
        }
    }
}

/// Install a [`FileLogger`] for `<dir>` as the global logger. Returns the log
/// file path. Fails if a logger is already installed.
pub fn init(dir: &Path, default_level: log::LevelFilter) -> Result<PathBuf, log::SetLoggerError> {
    let logger = FileLogger::new(dir, default_level);
    let path = logger.path.clone();
    let level = logger.level;
    log::set_logger(Box::leak(Box::new(logger)))?;
    log::set_max_level(level);
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn writes_formatted_lines() {
        let d = tempfile::tempdir().unwrap();
        let l = FileLogger::new(d.path(), log::LevelFilter::Info);
        l.write_line(log::Level::Info, "persistence", "hello");
        let t = l.tail(5);
        assert!(t.contains("INFO  [persistence] hello"), "{t}");
        assert!(t.starts_with("20"));
    }

    #[test]
    fn rotates_at_the_limit() {
        let d = tempfile::tempdir().unwrap();
        let l = FileLogger::new(d.path(), log::LevelFilter::Debug);
        let big = "x".repeat(4096);
        for _ in 0..140 {
            l.write_line(log::Level::Debug, "t", &big);
        }
        let rotated = d.path().join("northstar.log.1");
        assert!(rotated.exists());
        assert!(std::fs::metadata(&rotated).unwrap().len() >= MAX_BYTES);
        assert!(std::fs::metadata(l.path()).unwrap().len() < MAX_BYTES);
        assert!(!d.path().join("northstar.log.2").exists(), "keeps current + one previous");
    }

    #[test]
    fn level_filter() {
        use log::Log;
        let d = tempfile::tempdir().unwrap();
        let l = FileLogger::new(d.path(), log::LevelFilter::Warn);
        if l.level() == log::LevelFilter::Warn {
            assert!(!l.enabled(&log::Metadata::builder().level(log::Level::Info).build()));
            assert!(l.enabled(&log::Metadata::builder().level(log::Level::Error).build()));
        }
    }
}
