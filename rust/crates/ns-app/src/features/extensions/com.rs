//! The engine side of extensions.
//!
//! The engine loads extensions once, at startup (`--load-extension`): the
//! helper (helper.rs) first, then every installed one, switched-off ones
//! too (the helper switches them at run time), and nothing else — every
//! other extension, including ones another browser registered on this
//! machine, stays off (`--disable-extensions-except`). So an install takes
//! effect on the next launch; the registry is written at once and read
//! here then.

use std::path::Path;

use serde_json::json;
use sha2::{Digest, Sha256};

use crate::{
    app::{post, Proxy},
    event::UserEvent,
    view::WebView,
};

/// One registry entry as the profile should have it.
#[derive(Clone, Debug)]
pub struct Wanted {
    pub id: Option<String>,
    pub path: String,
}

/// The id Chromium gives an unpacked extension loaded from `path`: the
/// SHA-256 of the absolute path (UTF-16 on Windows, drive letter upper-cased),
/// its first 16 bytes written with the letters a–p.
pub fn unpacked_id(path: &str) -> String {
    let abs = std::path::absolute(path).map(|p| p.to_string_lossy().into_owned()).unwrap_or_else(|_| path.to_string());
    let bytes: Vec<u8> = if cfg!(windows) {
        let mut s: Vec<u16> = abs.encode_utf16().collect();
        if s.len() >= 2 && s[1] == b':' as u16 && (b'a' as u16..=b'z' as u16).contains(&s[0]) {
            s[0] -= 32;
        }
        s.iter().flat_map(|c| c.to_le_bytes()).collect()
    } else {
        abs.into_bytes()
    };
    let hash = Sha256::digest(&bytes);
    hash[..16].iter().flat_map(|b| [b >> 4, b & 15]).map(|n| (b'a' + n) as char).collect()
}

/// Report the engine id of every registry entry that lacks one (the engine
/// loads it on the next launch under that id).
pub fn apply(_view: &WebView, wanted: Vec<Wanted>, _removed: Vec<String>, proxy: Proxy) {
    for w in wanted.iter().filter(|w| w.id.is_none()) {
        post(&proxy, UserEvent::Feature("extensions", "added".into(), json!({"path": w.path, "id": unpacked_id(&w.path), "name": ""})));
    }
}

/// The engine switches for the registry in `data_dir`: load the helper and
/// the installed extensions (on or off), and only those. Without the helper
/// a switched-off one is not loaded.
pub fn startup_switches(data_dir: &Path) -> Vec<(String, Option<String>)> {
    let list: Vec<super::Ext> = std::fs::read_to_string(data_dir.join("extensions.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
    let helper = super::helper::dir(data_dir);
    let helper = helper.join("manifest.json").is_file().then(|| helper.to_string_lossy().into_owned());
    let paths: Vec<String> = helper
        .iter()
        .cloned()
        .chain(list.iter().filter(|e| (e.enabled || helper.is_some()) && Path::new(&e.path).join("manifest.json").is_file()).map(|e| e.path.clone()))
        .collect();
    if paths.is_empty() {
        // (A list naming a missing folder would raise the engine's
        // load-error dialog; built-in parts such as the PDF viewer stay on.)
        return vec![("disable-extensions".into(), None)];
    }
    let joined = paths.join(",");
    vec![("load-extension".into(), Some(joined.clone())), ("disable-extensions-except".into(), Some(joined))]
}

#[cfg(test)]
mod tests {
    #[test]
    fn unpacked_ids_use_the_letters_a_to_p() {
        let id = super::unpacked_id(r"C:\ext\demo");
        assert_eq!(id.len(), 32);
        assert!(id.bytes().all(|b| (b'a'..=b'p').contains(&b)));
        assert_eq!(super::unpacked_id(r"c:\ext\demo"), id, "drive letter case does not matter");
    }
}
