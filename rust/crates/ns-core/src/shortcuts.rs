//! Keyboard shortcuts: the default table (accelerator → action id), Electron-
//! style accelerator parsing and normalising, matching a key event the way the
//! central input route does, and validated rebinding.
//!
//! Matching keys off the PRODUCED character (`KeyEvent::key`) with a physical
//! fallback for digits (`KeyEvent::code`), so a layout that needs Shift for
//! its digit row (AZERTY) still means Ctrl+1. The first matching row wins, in
//! table order.

use std::fmt;

/// Host platform, which decides what `CmdOrCtrl` means and which rows exist.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Platform {
    Windows,
    Mac,
    Linux,
}

impl Platform {
    /// The platform this build runs on.
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::Mac
        } else if cfg!(windows) {
            Self::Windows
        } else {
            Self::Linux
        }
    }
}

/// A key event as the input route sees it (`before-input-event` shape).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct KeyEvent {
    /// The produced key (`"a"`, `"A"`, `"ArrowLeft"`, `"+"`, `"\\"`).
    pub key: String,
    /// The physical key (`"Digit1"`, `"Numpad1"`, `"KeyA"`).
    pub code: String,
    pub control: bool,
    pub alt: bool,
    pub shift: bool,
    pub meta: bool,
}

impl KeyEvent {
    /// A key with no modifiers.
    pub fn key(key: &str) -> Self {
        Self { key: key.into(), ..Default::default() }
    }
}

/// A parsed accelerator. `key` is lower-case (`"t"`, `"left"`, `"plus"`, `"f5"`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, Default)]
pub struct Accelerator {
    pub cmd_or_ctrl: bool,
    pub ctrl: bool,
    pub cmd: bool,
    pub alt: bool,
    pub shift: bool,
    pub key: String,
}

/// Why an accelerator or a rebind was refused.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ShortcutError {
    Empty,
    UnknownModifier(String),
    MissingKey,
    /// Only modifiers, or a bare modifier as the key.
    ModifierAsKey(String),
    /// A printable key with no Ctrl/Cmd/Alt would swallow typing.
    NeedsModifier(String),
    UnknownAction(String),
    /// Already bound to another action.
    Conflict { accelerator: String, action: String },
}

impl fmt::Display for ShortcutError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Empty => write!(f, "empty shortcut"),
            Self::UnknownModifier(m) => write!(f, "unknown modifier \"{m}\""),
            Self::MissingKey => write!(f, "shortcut has no key"),
            Self::ModifierAsKey(k) => write!(f, "\"{k}\" is a modifier, not a key"),
            Self::NeedsModifier(a) => write!(f, "{a} needs Ctrl, Cmd or Alt"),
            Self::UnknownAction(a) => write!(f, "unknown action \"{a}\""),
            Self::Conflict { accelerator, action } => write!(f, "{accelerator} is already used by {action}"),
        }
    }
}

impl std::error::Error for ShortcutError {}

const MODIFIER_KEYS: [&str; 9] = ["ctrl", "control", "cmd", "command", "cmdorctrl", "commandorcontrol", "alt", "option", "shift"];

impl Accelerator {
    /// Parse `CmdOrCtrl+Shift+T`-style text (case-insensitive). Accepts the
    /// Electron aliases `Control`, `Command`, `CommandOrControl`, `Option`.
    pub fn parse(s: &str) -> Result<Self, ShortcutError> {
        let s = s.trim();
        if s.is_empty() {
            return Err(ShortcutError::Empty);
        }
        let lower = s.to_lowercase();
        let parts: Vec<&str> = lower.split('+').collect();
        let (key, mods) = parts.split_last().ok_or(ShortcutError::Empty)?;
        let mut a = Accelerator::default();
        for m in mods {
            match *m {
                "cmdorctrl" | "commandorcontrol" => a.cmd_or_ctrl = true,
                "ctrl" | "control" => a.ctrl = true,
                "cmd" | "command" | "meta" | "super" => a.cmd = true,
                "alt" | "option" => a.alt = true,
                "shift" => a.shift = true,
                "" => return Err(ShortcutError::MissingKey),
                other => return Err(ShortcutError::UnknownModifier(other.into())),
            }
        }
        let key = match *key {
            "" => return Err(ShortcutError::MissingKey),
            "esc" => "escape",
            "arrowleft" => "left",
            "arrowright" => "right",
            "arrowup" => "up",
            "arrowdown" => "down",
            "del" => "delete",
            k => k,
        };
        if MODIFIER_KEYS.contains(&key) {
            return Err(ShortcutError::ModifierAsKey(key.into()));
        }
        a.key = key.into();
        Ok(a)
    }

    /// Whether the key is a function key (`F1`–`F24`).
    pub fn is_function_key(&self) -> bool {
        self.key.len() >= 2
            && self.key.starts_with('f')
            && self.key[1..].parse::<u8>().is_ok_and(|n| (1..=24).contains(&n))
    }

    fn has_command_modifier(&self) -> bool {
        self.cmd_or_ctrl || self.ctrl || self.cmd || self.alt
    }

    /// Does this accelerator fire for `ev` on `platform`?
    pub fn matches(&self, ev: &KeyEvent, platform: Platform) -> bool {
        let key = self.key.as_str();
        let k = ev.key.as_str();
        let digit = key.len() == 1 && key.as_bytes()[0].is_ascii_digit();
        let key_matches = k.to_lowercase() == key
            || match key {
                "tab" => k == "Tab",
                "left" => k == "ArrowLeft",
                "right" => k == "ArrowRight",
                "up" => k == "ArrowUp",
                "down" => k == "ArrowDown",
                "pageup" => k == "PageUp",
                "pagedown" => k == "PageDown",
                "plus" => k == "+" || k == "=",
                "minus" => k == "-" || k == "_",
                "space" => k == " ",
                "return" | "enter" => k == "Enter",
                "home" => k == "Home",
                "delete" => k == "Delete",
                _ => digit && !ev.alt && (ev.code == format!("Digit{key}") || ev.code == format!("Numpad{key}")),
            };
        if !key_matches {
            return false;
        }
        let mac = platform == Platform::Mac;
        let wants_meta = (self.cmd_or_ctrl && mac) || self.cmd;
        let wants_ctrl = (self.cmd_or_ctrl && !mac) || self.ctrl;
        let shift_ok = if self.shift {
            ev.shift
        } else {
            !ev.shift || (key == "plus" && (k == "+" || k == "=")) || (key == "minus" && k == "_")
        };
        ev.meta == wants_meta && ev.control == wants_ctrl && shift_ok && ev.alt == self.alt
    }
}

impl fmt::Display for Accelerator {
    /// Canonical form: `CmdOrCtrl+Ctrl+Cmd+Alt+Shift+Key`.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut parts: Vec<String> = Vec::new();
        for (on, name) in [(self.cmd_or_ctrl, "CmdOrCtrl"), (self.ctrl, "Ctrl"), (self.cmd, "Cmd"), (self.alt, "Alt"), (self.shift, "Shift")] {
            if on {
                parts.push(name.into());
            }
        }
        let key = match self.key.as_str() {
            "pageup" => "PageUp".to_string(),
            "pagedown" => "PageDown".to_string(),
            k if k.chars().count() == 1 => k.to_uppercase(),
            k => {
                let mut c = k.chars();
                c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
            }
        };
        parts.push(key);
        f.write_str(&parts.join("+"))
    }
}

/// Normalise accelerator text to its canonical spelling.
pub fn normalize(s: &str) -> Result<String, ShortcutError> {
    Accelerator::parse(s).map(|a| a.to_string())
}

/// Every action id the default table can bind, for validation and settings UI.
pub fn actions() -> Vec<&'static str> {
    let mut seen = Vec::new();
    for p in [Platform::Windows, Platform::Mac, Platform::Linux] {
        for (_, a) in default_table(p) {
            if !seen.contains(&a) {
                seen.push(a);
            }
        }
    }
    seen
}

const TAB_N: [&str; 8] = ["tab-1", "tab-2", "tab-3", "tab-4", "tab-5", "tab-6", "tab-7", "tab-8"];
const SPACE_N: [&str; 9] = ["space-1", "space-2", "space-3", "space-4", "space-5", "space-6", "space-7", "space-8", "space-9"];

/// The default table for a platform, in registration order:
/// `(accelerator, action id)`.
pub fn default_table(platform: Platform) -> Vec<(String, &'static str)> {
    let mac = platform == Platform::Mac;
    let mut t: Vec<(String, &'static str)> = Vec::new();
    let mut add = |accel: &str, action: &'static str| {
        // A Map: re-registering an accelerator replaces it in place.
        match t.iter_mut().find(|(a, _)| a == accel) {
            Some(row) => row.1 = action,
            None => t.push((accel.into(), action)),
        }
    };
    // Tabs
    add("CmdOrCtrl+T", "new-tab");
    add("CmdOrCtrl+Alt+T", "new-private-tab");
    add("CmdOrCtrl+Alt+I", "open-isolated-instance");
    add("CmdOrCtrl+N", "new-window");
    add("CmdOrCtrl+Shift+N", "new-private-window");
    add("CmdOrCtrl+Shift+P", "new-private-window");
    add("CmdOrCtrl+W", "close-tab");
    if !mac {
        add("Ctrl+F4", "close-tab");
    }
    add("Alt+Home", "home");
    add("CmdOrCtrl+Shift+T", "reopen-closed-tab");
    add("CmdOrCtrl+Shift+K", "duplicate-tab");
    add("CmdOrCtrl+Tab", "next-tab");
    add("CmdOrCtrl+Shift+Tab", "previous-tab");
    if !mac {
        add("Ctrl+PageDown", "next-tab");
        add("Ctrl+PageUp", "previous-tab");
    }
    for (i, a) in TAB_N.iter().enumerate() {
        add(&format!("CmdOrCtrl+{}", i + 1), a);
    }
    add("CmdOrCtrl+9", "last-tab");
    for (i, a) in SPACE_N.iter().enumerate() {
        add(&format!("CmdOrCtrl+Alt+{}", i + 1), a);
    }
    add("CmdOrCtrl+Alt+Up", "previous-space");
    add("CmdOrCtrl+Alt+Down", "next-space");
    add("CmdOrCtrl+Shift+A", "tab-search");
    add("CmdOrCtrl+Shift+M", "space-switcher");
    add("CmdOrCtrl+Shift+Delete", "clear-browsing-data");
    add("CmdOrCtrl+Shift+E", "toggle-split");
    add("CmdOrCtrl+Shift+L", "pin-tab");
    // Navigation
    add("Alt+Left", "back");
    add("Alt+Right", "forward");
    if mac {
        add("Cmd+[", "back");
        add("Cmd+Left", "back");
        add("Cmd+]", "forward");
        add("Cmd+Right", "forward");
    }
    add("CmdOrCtrl+R", "reload");
    if !mac {
        add("F5", "reload");
    }
    add("CmdOrCtrl+Shift+R", "hard-reload");
    add("Escape", "stop-loading");
    // Address bar
    add("CmdOrCtrl+K", "focus-address-bar");
    add("CmdOrCtrl+L", "focus-address-bar");
    add("CmdOrCtrl+E", "search-mode");
    add("F6", "cycle-focus");
    add("Alt+D", "focus-address-bar");
    // Page
    add("CmdOrCtrl+F", "find");
    add("CmdOrCtrl+G", "find-next");
    add("F3", "find-next");
    add("CmdOrCtrl+Shift+G", "find-previous");
    add("Shift+F3", "find-previous");
    add("CmdOrCtrl+J", "downloads");
    add("CmdOrCtrl+P", "print");
    add("CmdOrCtrl+U", "view-source");
    add("CmdOrCtrl+S", "save-page");
    add("CmdOrCtrl+Plus", "zoom-in");
    add("CmdOrCtrl+-", "zoom-out");
    add("CmdOrCtrl+0", "zoom-reset");
    // Browser
    add("CmdOrCtrl+,", "settings");
    add(if mac { "CmdOrCtrl+Y" } else { "CmdOrCtrl+H" }, "history");
    add("CmdOrCtrl+Shift+O", "bookmarks");
    add("CmdOrCtrl+D", "bookmark-page");
    add("CmdOrCtrl+Shift+D", "bookmark-all-tabs");
    add("CmdOrCtrl+Shift+B", "toggle-bookmark-bar");
    add("CmdOrCtrl+\\", "toggle-compact");
    add("CmdOrCtrl+Shift+S", "toggle-tab-bar-side");
    add("CmdOrCtrl+Shift+F", "focus-mode");
    add("CmdOrCtrl+Alt+R", "reader-mode");
    add("Alt+Shift+R", "reader-mode");
    add("CmdOrCtrl+Alt+P", "picture-in-picture");
    // Window
    if platform == Platform::Windows {
        add("F10", "menu-bar");
    }
    if !mac {
        add("Alt+F", "app-menu");
        add("Alt+E", "app-menu");
    }
    add("CmdOrCtrl+M", "minimize");
    add("F11", "fullscreen");
    if mac {
        add("Ctrl+Cmd+F", "fullscreen");
    }
    add("CmdOrCtrl+Shift+W", "close-window");
    // Developer
    add("F12", "devtools");
    add("CmdOrCtrl+Shift+I", "devtools");
    add("CmdOrCtrl+Shift+J", "devtools-console");
    add("CmdOrCtrl+Alt+Shift+J", "chrome-devtools");
    // Application (macOS only)
    if mac {
        add("CmdOrCtrl+Q", "quit");
        add("CmdOrCtrl+Shift+Q", "close-all-windows");
    }
    t
}

/// A live shortcut table: defaults plus the user's rebinds.
#[derive(Debug, Clone)]
pub struct ShortcutMap {
    platform: Platform,
    rows: Vec<(Accelerator, &'static str)>,
}

impl ShortcutMap {
    /// The platform's defaults.
    pub fn defaults(platform: Platform) -> Self {
        let rows = default_table(platform)
            .into_iter()
            .filter_map(|(a, act)| Accelerator::parse(&a).ok().map(|p| (p, act)))
            .collect();
        Self { platform, rows }
    }

    pub fn platform(&self) -> Platform {
        self.platform
    }

    /// The action `ev` triggers, first row wins.
    pub fn match_event(&self, ev: &KeyEvent) -> Option<&'static str> {
        self.rows.iter().find(|(a, _)| a.matches(ev, self.platform)).map(|(_, act)| *act)
    }

    /// Canonical accelerators bound to `action`, in table order.
    pub fn accelerators_for(&self, action: &str) -> Vec<String> {
        self.rows.iter().filter(|(_, a)| *a == action).map(|(acc, _)| acc.to_string()).collect()
    }

    /// Check a proposed binding without applying it.
    pub fn validate(&self, action: &str, accelerator: &str) -> Result<Accelerator, ShortcutError> {
        if !actions().contains(&action) {
            return Err(ShortcutError::UnknownAction(action.into()));
        }
        let a = Accelerator::parse(accelerator)?;
        let named_ok = a.is_function_key() || matches!(a.key.as_str(), "escape" | "home" | "pageup" | "pagedown");
        if !a.has_command_modifier() && !named_ok {
            return Err(ShortcutError::NeedsModifier(a.to_string()));
        }
        if let Some((_, other)) = self.rows.iter().find(|(r, act)| *act != action && self.same_chord(r, &a)) {
            return Err(ShortcutError::Conflict { accelerator: a.to_string(), action: (*other).into() });
        }
        Ok(a)
    }

    /// Two accelerators that resolve to the same chord on this platform.
    fn same_chord(&self, x: &Accelerator, y: &Accelerator) -> bool {
        let mac = self.platform == Platform::Mac;
        let resolve = |a: &Accelerator| ((a.cmd_or_ctrl && mac) || a.cmd, (a.cmd_or_ctrl && !mac) || a.ctrl, a.alt, a.shift);
        x.key == y.key && resolve(x) == resolve(y)
    }

    /// Replace every binding of `action` with `accelerators` (all validated
    /// first; nothing changes on error). An empty list unbinds the action.
    pub fn rebind(&mut self, action: &str, accelerators: &[&str]) -> Result<(), ShortcutError> {
        let mut parsed = Vec::new();
        for s in accelerators {
            parsed.push(self.validate(action, s)?);
        }
        let act = actions().into_iter().find(|a| *a == action).ok_or_else(|| ShortcutError::UnknownAction(action.into()))?;
        let at = self.rows.iter().position(|(_, a)| *a == action).unwrap_or(self.rows.len());
        self.rows.retain(|(_, a)| *a != action);
        let at = at.min(self.rows.len());
        for (i, p) in parsed.into_iter().enumerate() {
            self.rows.insert(at + i, (p, act));
        }
        Ok(())
    }

    /// Restore an action's default bindings.
    pub fn reset(&mut self, action: &str) {
        let defaults: Vec<String> =
            default_table(self.platform).into_iter().filter(|(_, a)| *a == action).map(|(acc, _)| acc).collect();
        let refs: Vec<&str> = defaults.iter().map(String::as_str).collect();
        if self.rebind(action, &refs).is_err() {
            // A user binding now holds one of the default chords: keep the
            // action's defaults that are still free.
            let free: Vec<&str> = refs.iter().copied().filter(|s| self.validate(action, s).is_ok()).collect();
            let _ = self.rebind(action, &free);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctrl(key: &str) -> KeyEvent {
        KeyEvent { key: key.into(), control: true, ..Default::default() }
    }
    fn m(ev: &KeyEvent, accel: &str) -> bool {
        Accelerator::parse(accel).unwrap().matches(ev, Platform::Windows)
    }

    #[test]
    fn compact_binds_to_ctrl_backslash_not_ctrl_shift_c() {
        assert!(m(&ctrl("\\"), "CmdOrCtrl+\\"));
        let mut shift_c = ctrl("C");
        shift_c.shift = true;
        assert!(!m(&shift_c, "CmdOrCtrl+\\"));
        assert!(!m(&ctrl("\\"), "CmdOrCtrl+Shift+C"));
        let map = ShortcutMap::defaults(Platform::Windows);
        assert_eq!(map.match_event(&ctrl("\\")), Some("toggle-compact"));
        assert_eq!(map.match_event(&shift_c), None);
    }

    #[test]
    fn cmd_or_ctrl_follows_platform() {
        let mut meta_t = KeyEvent::key("t");
        meta_t.meta = true;
        assert_eq!(ShortcutMap::defaults(Platform::Mac).match_event(&meta_t), Some("new-tab"));
        assert_eq!(ShortcutMap::defaults(Platform::Windows).match_event(&meta_t), None);
        assert_eq!(ShortcutMap::defaults(Platform::Windows).match_event(&ctrl("t")), Some("new-tab"));
    }

    #[test]
    fn named_keys_and_aliases() {
        let mut alt_left = KeyEvent::key("ArrowLeft");
        alt_left.alt = true;
        assert!(m(&alt_left, "Alt+Left"));
        let mut plus = ctrl("+");
        plus.shift = true;
        assert!(m(&plus, "CmdOrCtrl+Plus"), "Shift is how + is typed");
        assert!(m(&ctrl("="), "CmdOrCtrl+Plus"));
        assert!(m(&ctrl("_"), "CmdOrCtrl+minus"));
        assert!(m(&KeyEvent::key("F5"), "F5"));
        assert!(!m(&ctrl("F5"), "F5"));
    }

    #[test]
    fn azerty_digits_match_physical_key_but_not_altgr() {
        let mut amp = ctrl("&");
        amp.code = "Digit1".into();
        assert!(m(&amp, "CmdOrCtrl+1"));
        let mut altgr = amp.clone();
        altgr.alt = true;
        assert!(!m(&altgr, "CmdOrCtrl+1"));
        let map = ShortcutMap::defaults(Platform::Windows);
        assert_eq!(map.match_event(&amp), Some("tab-1"));
        let mut nine = ctrl("9");
        nine.code = "Digit9".into();
        assert_eq!(map.match_event(&nine), Some("last-tab"));
    }

    #[test]
    fn platform_rows() {
        let win = ShortcutMap::defaults(Platform::Windows);
        let mac = ShortcutMap::defaults(Platform::Mac);
        let linux = ShortcutMap::defaults(Platform::Linux);
        assert_eq!(win.accelerators_for("history"), ["CmdOrCtrl+H"]);
        assert_eq!(mac.accelerators_for("history"), ["CmdOrCtrl+Y"]);
        assert_eq!(win.accelerators_for("close-tab"), ["CmdOrCtrl+W", "Ctrl+F4"]);
        assert!(win.accelerators_for("quit").is_empty());
        assert_eq!(mac.accelerators_for("quit"), ["CmdOrCtrl+Q"]);
        assert_eq!(win.accelerators_for("menu-bar"), ["F10"]);
        assert!(linux.accelerators_for("menu-bar").is_empty());
        assert!(mac.accelerators_for("app-menu").is_empty());
    }

    #[test]
    fn parse_and_normalize() {
        assert_eq!(normalize("ctrl+shift+t").unwrap(), "Ctrl+Shift+T");
        assert_eq!(normalize("CommandOrControl+Option+pagedown").unwrap(), "CmdOrCtrl+Alt+PageDown");
        assert_eq!(normalize("cmdorctrl+\\").unwrap(), "CmdOrCtrl+\\");
        assert_eq!(normalize("Shift+f3").unwrap(), "Shift+F3");
        assert_eq!(Accelerator::parse("Hyper+T"), Err(ShortcutError::UnknownModifier("hyper".into())));
        assert_eq!(Accelerator::parse("Ctrl+"), Err(ShortcutError::MissingKey));
        assert_eq!(Accelerator::parse("Ctrl+Shift"), Err(ShortcutError::ModifierAsKey("shift".into())));
        assert_eq!(Accelerator::parse(" "), Err(ShortcutError::Empty));
        for (accel, _) in default_table(Platform::Mac).into_iter().chain(default_table(Platform::Windows)) {
            let a = Accelerator::parse(&accel).unwrap();
            assert_eq!(Accelerator::parse(&a.to_string()).unwrap(), a, "{accel} round-trips");
        }
    }

    #[test]
    fn rebind_validates_and_applies() {
        let mut map = ShortcutMap::defaults(Platform::Windows);
        assert!(matches!(map.rebind("toggle-compact", &["CmdOrCtrl+T"]), Err(ShortcutError::Conflict { action, .. }) if action == "new-tab"));
        assert!(matches!(map.rebind("toggle-compact", &["Ctrl+T"]), Err(ShortcutError::Conflict { .. })), "Ctrl+T is CmdOrCtrl+T here");
        assert!(matches!(map.rebind("toggle-compact", &["Shift+C"]), Err(ShortcutError::NeedsModifier(_))));
        assert!(matches!(map.rebind("no-such", &["Ctrl+Shift+Y"]), Err(ShortcutError::UnknownAction(_))));
        assert_eq!(map.accelerators_for("toggle-compact"), ["CmdOrCtrl+\\"], "a refused rebind changes nothing");

        map.rebind("toggle-compact", &["CmdOrCtrl+Shift+C"]).unwrap();
        let mut ev = ctrl("C");
        ev.shift = true;
        assert_eq!(map.match_event(&ev), Some("toggle-compact"));
        assert_eq!(map.match_event(&ctrl("\\")), None, "the old binding is gone");
        map.rebind("toggle-compact", &["F9"]).unwrap();
        assert_eq!(map.match_event(&KeyEvent::key("F9")), Some("toggle-compact"));
        map.reset("toggle-compact");
        assert_eq!(map.accelerators_for("toggle-compact"), ["CmdOrCtrl+\\"]);
        map.rebind("history", &[]).unwrap();
        assert!(map.accelerators_for("history").is_empty());
    }

    #[test]
    fn ctrl_cmd_differ_on_mac() {
        let map = ShortcutMap::defaults(Platform::Mac);
        assert!(map.validate("toggle-compact", "Ctrl+T").is_ok(), "on a Mac Ctrl+T is free");
        assert!(map.validate("toggle-compact", "Cmd+T").is_err());
    }
}
