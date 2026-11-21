//! Where the app's log goes (features/log.js): the rotating file in the
//! profile's `logs/` folder, which Settings › About shows and opens — and,
//! when `RUST_LOG` is set, the console too for development.

use std::path::Path;

use log::Log;

use ns_store::logfile::FileLogger;

/// Crates whose chatter only matters when something is wrong.
const QUIET: &[&str] = &["wry", "tao", "rustls", "ureq", "adblock", "html5ever", "selectors"];

struct Both {
    file: FileLogger,
    console: Option<env_logger::Logger>,
}

fn quiet(target: &str) -> bool {
    QUIET.iter().any(|q| target == *q || target.starts_with(&format!("{q}::")))
}

impl log::Log for Both {
    fn enabled(&self, m: &log::Metadata) -> bool {
        self.file.enabled(m) || self.console.as_ref().is_some_and(|c| c.enabled(m))
    }

    fn log(&self, r: &log::Record) {
        let to_file = self.file.enabled(r.metadata()) && (r.level() <= log::Level::Warn || !quiet(r.target()));
        if to_file {
            self.file.log(r);
        }
        if let Some(c) = &self.console {
            // The file already echoes warnings and errors to stderr.
            if !(to_file && r.level() <= log::Level::Warn) && c.matches(r) {
                c.log(r);
            }
        }
    }

    fn flush(&self) {
        self.file.flush();
    }
}

pub fn init(data_dir: &Path) {
    let file = FileLogger::new(&data_dir.join("logs"), log::LevelFilter::Info);
    let console = std::env::var_os("RUST_LOG").map(|_| env_logger::Builder::from_default_env().build());
    let level = console.as_ref().map(|c| c.filter().max(file.level())).unwrap_or(file.level());
    if log::set_boxed_logger(Box::new(Both { file, console })).is_ok() {
        log::set_max_level(level);
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn noisy_crates_stay_out_of_the_file() {
        assert!(super::quiet("wry::webview2"));
        assert!(super::quiet("tao"));
        assert!(!super::quiet("northstar::features::nav"));
        assert!(!super::quiet("wryish"));
    }
}
