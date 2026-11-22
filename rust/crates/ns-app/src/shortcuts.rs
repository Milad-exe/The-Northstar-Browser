//! Browser-level keyboard shortcuts (the central route, features/shortcuts.js).
//! Keys here are taken before the page sees them.

use crate::event::Chord;

const fn c(ctrl: bool, shift: bool, alt: bool, vk: u32) -> Chord {
    Chord { ctrl, shift, alt, vk }
}

const VK_TAB: u32 = 0x09;
const VK_ESCAPE: u32 = 0x1B;
const VK_HOME: u32 = 0x24;
const VK_UP: u32 = 0x26;
const VK_DOWN: u32 = 0x28;
const VK_DELETE: u32 = 0x2E;
const VK_F3: u32 = 0x72;
const VK_F4: u32 = 0x73;
const VK_F6: u32 = 0x75;
const VK_PRIOR: u32 = 0x21;
const VK_NEXT: u32 = 0x22;
const VK_LEFT: u32 = 0x25;
const VK_RIGHT: u32 = 0x27;
const VK_F5: u32 = 0x74;
const VK_F11: u32 = 0x7A;
const VK_F12: u32 = 0x7B;
const VK_OEM_5: u32 = 0xDC;
const VK_OEM_PLUS: u32 = 0xBB;
const VK_OEM_MINUS: u32 = 0xBD;

const TABLE: &[(Chord, &str)] = &[
    (c(true, false, false, b'T' as u32), "new-tab"),
    (c(true, false, false, b'W' as u32), "close-tab"),
    (c(true, true, false, b'T' as u32), "reopen-closed"),
    (c(true, false, false, b'N' as u32), "new-window"),
    (c(true, true, false, b'N' as u32), "new-private-window"),
    (c(true, false, false, b'L' as u32), "focus-address"),
    (c(true, false, false, b'K' as u32), "focus-address"),
    (c(false, false, true, b'D' as u32), "focus-address"),
    (c(true, false, false, VK_TAB), "next-tab"),
    (c(true, true, false, VK_TAB), "prev-tab"),
    (c(true, false, false, VK_NEXT), "next-tab"),
    (c(true, false, false, VK_PRIOR), "prev-tab"),
    (c(true, false, false, b'R' as u32), "reload"),
    (c(false, false, false, VK_F5), "reload"),
    (c(true, true, false, b'R' as u32), "hard-reload"),
    (c(false, false, true, VK_LEFT), "back"),
    (c(false, false, true, VK_RIGHT), "forward"),
    (c(true, false, false, b'F' as u32), "find"),
    (c(true, false, false, b'D' as u32), "bookmark"),
    (c(true, false, false, b'H' as u32), "history"),
    (c(true, false, false, b'J' as u32), "downloads"),
    (c(true, true, false, b'A' as u32), "tab-search"),
    (c(true, true, false, b'S' as u32), "toggle-tab-bar-side"),
    (c(true, false, false, VK_OEM_5), "toggle-sidebar"),
    (c(true, true, false, b'E' as u32), "split"),
    (c(false, false, false, VK_F11), "fullscreen"),
    (c(false, false, false, VK_F12), "devtools"),
    (c(true, true, false, b'I' as u32), "devtools"),
    (c(true, false, false, VK_OEM_PLUS), "zoom-in"),
    (c(true, false, false, VK_OEM_MINUS), "zoom-out"),
    (c(true, false, false, b'0' as u32), "zoom-reset"),
    (c(true, false, false, b'P' as u32), "print"),
    (c(true, false, false, b',' as u32), "settings"),
    // Reader view: Ctrl+Alt+R, and Alt+Shift+R (Chrome's reading-mode key).
    (c(true, false, true, b'R' as u32), "reader"),
    (c(false, true, true, b'R' as u32), "reader"),
    (c(true, false, true, b'P' as u32), "pip"),
    (c(true, true, false, b'F' as u32), "focus-mode"),
    (c(true, false, true, b'T' as u32), "new-private-tab"),
    (c(true, false, true, b'I' as u32), "isolated-instance"),
    (c(true, true, false, b'P' as u32), "new-private-window"),
    (c(true, false, false, VK_F4), "close-tab"),
    (c(true, true, false, b'W' as u32), "close-window"),
    (c(true, false, false, b'M' as u32), "minimize"),
    (c(true, true, false, b'K' as u32), "duplicate-tab"),
    (c(true, true, false, b'L' as u32), "pin-tab"),
    (c(true, false, true, VK_UP), "space-prev"),
    (c(true, false, true, VK_DOWN), "space-next"),
    (c(true, true, false, b'M' as u32), "space-switcher"),
    (c(true, true, false, VK_DELETE), "clear-data"),
    (c(true, false, false, b'E' as u32), "search-mode"),
    (c(false, false, false, VK_F6), "cycle-focus"),
    (c(true, false, false, b'G' as u32), "find-next"),
    (c(false, false, false, VK_F3), "find-next"),
    (c(true, true, false, b'G' as u32), "find-prev"),
    (c(false, true, false, VK_F3), "find-prev"),
    (c(true, false, false, b'U' as u32), "view-source"),
    (c(true, false, false, b'S' as u32), "save-page"),
    (c(true, true, false, b'O' as u32), "bookmarks"),
    (c(true, true, false, b'D' as u32), "bookmark-all"),
    (c(true, true, false, b'B' as u32), "toggle-bookmark-bar"),
    (c(true, true, false, b'J' as u32), "devtools"),
    (c(false, false, true, VK_HOME), "home"),
    // Alt+F and Alt+E open the app menu, as in other browsers (a bare Alt tap is the menu bar).
    (c(false, false, true, b'F' as u32), "app-menu"),
    (c(false, false, true, b'E' as u32), "app-menu"),
    // The chrome's own DevTools, for working on the UI (debug builds only).
    #[cfg(debug_assertions)]
    (c(true, true, true, b'J' as u32), "chrome-devtools"),
];

const SELECT: [&str; 9] = ["select-1", "select-2", "select-3", "select-4", "select-5", "select-6", "select-7", "select-8", "select-last"];
const SPACE: [&str; 9] = ["space-1", "space-2", "space-3", "space-4", "space-5", "space-6", "space-7", "space-8", "space-9"];

pub fn action_for(chord: &Chord) -> Option<&'static str> {
    if (b'1' as u32..=b'9' as u32).contains(&chord.vk) && chord.ctrl && !chord.shift {
        let n = (chord.vk - b'1' as u32) as usize;
        return Some(if chord.alt { SPACE[n] } else { SELECT[n] });
    }
    TABLE.iter().find(|(c, _)| c == chord).map(|(_, a)| *a)
}

/// Escape with no modifier: it stops a page that is still loading (the
/// view only claims it then; otherwise the page gets it).
pub fn is_stop(chord: &Chord) -> bool {
    *chord == c(false, false, false, VK_ESCAPE)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lookups() {
        assert_eq!(action_for(&c(true, false, false, b'T' as u32)), Some("new-tab"));
        assert_eq!(action_for(&c(true, false, false, b'3' as u32)), Some("select-3"));
        assert_eq!(action_for(&c(true, false, true, b'2' as u32)), Some("space-2"));
        assert_eq!(action_for(&c(false, false, false, b'T' as u32)), None);
        assert_eq!(action_for(&c(true, false, true, b'R' as u32)), Some("reader"));
        assert_eq!(action_for(&c(false, true, true, b'R' as u32)), Some("reader"));
        assert_eq!(action_for(&c(true, false, false, VK_F4)), Some("close-tab"));
        assert_eq!(action_for(&c(false, true, false, VK_F3)), Some("find-prev"));
        assert_eq!(action_for(&c(true, false, true, VK_DOWN)), Some("space-next"));
        assert_eq!(action_for(&c(false, false, false, VK_ESCAPE)), None);
        assert!(is_stop(&c(false, false, false, VK_ESCAPE)) && !is_stop(&c(false, true, false, VK_ESCAPE)));
        // Every chord means one thing.
        for (i, (a, _)) in TABLE.iter().enumerate() {
            assert!(TABLE.iter().skip(i + 1).all(|(b, _)| a != b), "{a:?} bound twice");
        }
    }
}
