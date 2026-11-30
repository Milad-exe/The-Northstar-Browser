//! Everything the shell asks of the operating system that the engine does
//! not cover, grouped by capability. Each function holds its Windows code and
//! the macOS / Linux branches behind `#[cfg]`, so a port or a change of the
//! `windows` crate visits this folder only: nothing else in the shell names
//! `windows::` except the smoke run's input and UI Automation harnesses
//! (smoke/real_input.rs, uia.rs, osr*.rs), which drive Windows as a user or
//! an assistive tool would and are tests, not the browser.

#[cfg(windows)]
pub mod capture;
// The same calls off Windows (its pure parts are unit-tested here too).
#[cfg(any(not(windows), test))]
#[cfg_attr(windows, allow(dead_code))]
pub mod capture_unix;
#[cfg(not(windows))]
pub use capture_unix as capture;
pub mod clipboard;
pub mod crashwatch;
pub mod pointer;
pub mod shell;
pub mod system;
#[cfg(windows)]
pub mod toast;
#[cfg(windows)]
pub mod window;
