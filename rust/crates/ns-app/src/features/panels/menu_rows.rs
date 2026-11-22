//! The rows of a web page's right-click menu (features/tab-context-menu.js),
//! as data: what the overlay menu draws and what each row does.

use serde_json::{json, Value};

use super::util::{highlight_link, is_web, truncate};

/// What was right-clicked.
#[derive(Clone, Debug, Default)]
pub struct Target {
    pub page_url: String,
    pub link_url: Option<String>,
    pub link_text: Option<String>,
    /// image / video / audio source.
    pub src_url: Option<String>,
    /// "image" | "video" | "audio" | "" (page / selection).
    pub media: String,
    pub selection: Option<String>,
    pub editable: bool,
    pub can_back: bool,
    pub can_forward: bool,
    pub engine_name: String,
    /// The misspelled word under the pointer and the checker's suggestions.
    pub misspelled: Option<String>,
    pub suggestions: Vec<String>,
    /// A video or audio element's loop and controls state.
    pub media_loop: bool,
    pub media_controls: bool,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Act {
    /// Run the engine's own command of this name (copy, paste, saveImageAs…).
    Native(&'static str),
    Back,
    Forward,
    Reload,
    Print,
    NewTab(String),
    Glance(String),
    NewWindow(String, bool),
    CopyText(String),
    Search(String),
    /// Jump to this entry of the tab's history (the Back/Forward list).
    HistoryIndex(usize),
    /// Replace the misspelled word with this suggestion.
    Respell(String),
    /// Add the misspelled word to the dictionary.
    AddToDictionary(String),
    /// Bookmark this link in the window's space.
    BookmarkLink(String),
    /// Open this link in a split beside the page.
    OpenBeside(String),
    /// Flip the clicked media element's `loop` or `controls`.
    MediaToggle(&'static str),
    PictureInPicture,
    CopyVideoFrame,
    SaveVideoFrame,
    /// A row that only informs (always disabled).
    Inert,
}

#[derive(Clone, Debug, PartialEq)]
pub struct Row {
    pub label: String,
    pub accel: Option<&'static str>,
    pub disabled: bool,
    /// `None` = a separator.
    pub act: Option<Act>,
    pub checked: bool,
    /// A `data:image/...` icon (a site's favicon), else `glyph` names one.
    pub icon_url: Option<String>,
    pub glyph: Option<&'static str>,
}

impl Row {
    /// One entry of a tab's Back/Forward list.
    pub fn history(label: String, index: usize, current: bool, icon_url: Option<String>) -> Row {
        Row {
            label,
            accel: None,
            disabled: current,
            act: Some(Act::HistoryIndex(index)),
            checked: current,
            glyph: icon_url.is_none().then_some("globe"),
            icon_url,
        }
    }
    fn new(label: impl Into<String>, act: Act) -> Row {
        Row { label: label.into(), accel: None, disabled: false, act: Some(act), checked: false, icon_url: None, glyph: None }
    }
    fn accel(mut self, a: &'static str) -> Row {
        self.accel = Some(a);
        self
    }
    fn checked(mut self, on: bool) -> Row {
        self.checked = on;
        self
    }
    fn enabled(mut self, on: bool) -> Row {
        self.disabled = !on;
        self
    }
    pub fn is_sep(&self) -> bool {
        self.act.is_none()
    }
}

struct Rows(Vec<Row>);

impl Rows {
    fn sep(&mut self) {
        if self.0.last().map(|r| !r.is_sep()).unwrap_or(false) {
            self.0.push(Row { label: String::new(), accel: None, disabled: false, act: None, checked: false, icon_url: None, glyph: None });
        }
    }
    fn push(&mut self, r: Row) {
        self.0.push(r);
    }
}

/// Build the menu. `native(name)` says whether the engine offers that command
/// here and whether it is enabled (`None` = not offered).
pub fn build(t: &Target, native: impl Fn(&str) -> Option<bool>) -> Vec<Row> {
    let mut rows = Rows(Vec::new());
    // Spelling suggestions come first over a misspelled word.
    if let Some(word) = t.misspelled.as_deref().filter(|w| !w.is_empty()) {
        if t.suggestions.is_empty() {
            rows.push(Row::new("No spelling suggestions", Act::Inert).enabled(false));
        }
        for s in t.suggestions.iter().take(5) {
            rows.push(Row::new(s.clone(), Act::Respell(s.clone())));
        }
        rows.sep();
        rows.push(Row::new("Add to dictionary", Act::AddToDictionary(word.to_string())));
    }
    let edit = |label: &str, name: &'static str, accel: &'static str| -> Row {
        Row::new(label, Act::Native(name)).accel(accel).enabled(native(name).unwrap_or(false))
    };

    // Link
    if let Some(link) = t.link_url.as_deref().filter(|l| !l.is_empty()) {
        rows.push(Row::new("Open link in new tab", Act::NewTab(link.into())));
        rows.push(Row::new("Glance at link", Act::Glance(link.into())));
        rows.push(Row::new("Open link beside this page", Act::OpenBeside(link.into())));
        rows.push(Row::new("Open link in new window", Act::NewWindow(link.into(), false)));
        rows.push(Row::new("Open link in new private window", Act::NewWindow(link.into(), true)));
        rows.push(Row::new("Copy link address", Act::CopyText(link.into())));
        if let Some(text) = t.link_text.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            rows.push(Row::new("Copy link text", Act::CopyText(text.into())));
        }
        let clean = ns_shield::privacy::strip_tracking_params(link).unwrap_or_else(|| link.to_string());
        rows.push(Row::new("Copy clean link", Act::CopyText(clean)));
        if native("saveLinkAs").is_some() {
            rows.push(Row::new("Save link as…", Act::Native("saveLinkAs")));
        }
        rows.push(Row::new("Bookmark link", Act::BookmarkLink(link.into())));
    }

    // Image
    if let (Some(src), "image") = (t.src_url.as_deref().filter(|s| !s.is_empty()), t.media.as_str()) {
        rows.sep();
        if native("saveImageAs").is_some() {
            rows.push(Row::new("Save image as…", Act::Native("saveImageAs")));
        }
        if native("copyImage").is_some() {
            rows.push(Row::new("Copy image", Act::Native("copyImage")));
        }
        rows.push(Row::new("Copy image address", Act::CopyText(src.into())));
        rows.push(Row::new("Open image in new tab", Act::NewTab(src.into())));
    }

    // Video / audio
    if let (Some(src), "video" | "audio") = (t.src_url.as_deref().filter(|s| !s.is_empty()), t.media.as_str()) {
        rows.sep();
        let video = t.media == "video";
        let label = if video { "video" } else { "audio" };
        if video {
            rows.push(Row::new("Picture in picture", Act::PictureInPicture));
        }
        rows.push(Row::new("Loop", Act::MediaToggle("loop")).checked(t.media_loop));
        rows.push(Row::new("Show controls", Act::MediaToggle("controls")).checked(t.media_controls));
        rows.sep();
        if video {
            rows.push(Row::new("Copy video frame", Act::CopyVideoFrame));
            rows.push(Row::new("Save video frame as…", Act::SaveVideoFrame));
        }
        rows.push(Row::new(format!("Open {label} in new tab"), Act::NewTab(src.into())));
        if native("saveMediaAs").is_some() {
            rows.push(Row::new(format!("Save {label} as…"), Act::Native("saveMediaAs")));
        }
        rows.push(Row::new(format!("Copy {label} address"), Act::CopyText(src.into())));
    }

    // Selection (not over a link)
    let selection = t.selection.as_deref().filter(|s| !s.trim().is_empty());
    if let (None, Some(sel)) = (t.link_url.as_deref().filter(|l| !l.is_empty()), selection) {
        rows.sep();
        if !t.editable {
            rows.push(edit("Copy", "copy", "CmdOrCtrl+C"));
            if is_web(&t.page_url) {
                rows.push(Row::new("Copy link to highlight", Act::CopyText(highlight_link(&t.page_url, sel))));
            }
        }
        rows.push(Row::new(format!("Search {} for “{}”", t.engine_name, truncate(sel, 40)), Act::Search(sel.to_string())));
    }

    // Editable
    if t.editable {
        rows.sep();
        if native("emoji").is_some() {
            rows.push(Row::new("Emoji", Act::Native("emoji")).accel("Super+."));
            rows.sep();
        }
        rows.push(edit("Undo", "undo", "CmdOrCtrl+Z"));
        rows.push(edit("Redo", "redo", "CmdOrCtrl+Y"));
        rows.sep();
        rows.push(edit("Cut", "cut", "CmdOrCtrl+X"));
        rows.push(edit("Copy", "copy", "CmdOrCtrl+C"));
        rows.push(edit("Paste", "paste", "CmdOrCtrl+V"));
        rows.push(edit("Paste as plain text", "pasteAndMatchStyle", "CmdOrCtrl+Shift+V"));
        rows.push(Row::new("Select all", Act::Native("selectAll")).accel("CmdOrCtrl+A").enabled(native("selectAll").is_some()));
    }

    // Page
    let real = is_web(&t.page_url) && !crate::assets::is_internal(&t.page_url);
    rows.sep();
    rows.push(Row::new("Back", Act::Back).accel("Alt+Left").enabled(t.can_back));
    rows.push(Row::new("Forward", Act::Forward).accel("Alt+Right").enabled(t.can_forward));
    rows.push(Row::new("Reload", Act::Reload).accel("CmdOrCtrl+R"));
    if real {
        rows.sep();
        if native("saveAs").is_some() {
            rows.push(Row::new("Save page as…", Act::Native("saveAs")).accel("CmdOrCtrl+S"));
        }
        rows.push(Row::new("Print…", Act::Print).accel("CmdOrCtrl+P"));
        rows.sep();
        rows.push(Row::new("Copy page URL", Act::CopyText(t.page_url.clone())));
    }

    // Inspect (web pages only)
    if real && native("inspectElement").is_some() {
        rows.sep();
        rows.push(Row::new("Inspect element", Act::Native("inspectElement")).accel("CmdOrCtrl+Shift+I"));
    }
    let mut out = rows.0;
    while out.last().map(Row::is_sep).unwrap_or(false) {
        out.pop();
    }
    out
}

/// The overlay's row shape (features/overlay-menu.js toRows).
pub fn to_json(rows: &[Row]) -> Value {
    Value::Array(
        rows.iter()
            .map(|r| {
                if r.is_sep() {
                    return json!({"sep": true});
                }
                let mut o = json!({"label": r.label});
                if r.disabled {
                    o["disabled"] = json!(true);
                }
                if let Some(a) = r.accel {
                    o["accelerator"] = json!(a);
                }
                if r.checked {
                    o["checked"] = json!(true);
                }
                if let Some(u) = &r.icon_url {
                    o["iconUrl"] = json!(u);
                } else if let Some(g) = r.glyph {
                    o["glyph"] = json!(g);
                }
                o
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn labels(rows: &[Row]) -> Vec<String> {
        rows.iter().map(|r| if r.is_sep() { "-".into() } else { r.label.clone() }).collect()
    }

    #[test]
    fn plain_page() {
        let t = Target { page_url: "https://example.com/a".into(), can_back: true, engine_name: "Bing".into(), ..Default::default() };
        let rows = build(&t, |n| matches!(n, "saveAs" | "inspectElement").then_some(true));
        assert_eq!(
            labels(&rows),
            ["Back", "Forward", "Reload", "-", "Save page as…", "Print…", "-", "Copy page URL", "-", "Inspect element"]
        );
        assert!(!rows[0].disabled && rows[1].disabled);
        assert_eq!(rows[7].act, Some(Act::CopyText("https://example.com/a".into())));
    }

    #[test]
    fn link_with_selection_skips_selection_rows() {
        let t = Target {
            page_url: "https://e.com/".into(),
            link_url: Some("https://e.com/x?utm_source=a&id=2".into()),
            link_text: Some("  X  ".into()),
            selection: Some("words".into()),
            ..Default::default()
        };
        let rows = build(&t, |_| None);
        let l = labels(&rows);
        assert_eq!(&l[..9], ["Open link in new tab", "Glance at link", "Open link beside this page", "Open link in new window", "Open link in new private window", "Copy link address", "Copy link text", "Copy clean link", "Bookmark link"]);
        assert_eq!(rows[6].act, Some(Act::CopyText("X".into())));
        assert_eq!(rows[7].act, Some(Act::CopyText("https://e.com/x?id=2".into())));
        assert_eq!(rows[8].act, Some(Act::BookmarkLink("https://e.com/x?utm_source=a&id=2".into())));
        assert!(!l.iter().any(|s| s.starts_with("Search")));
    }

    #[test]
    fn media_rows() {
        let t = Target { page_url: "https://e.com/".into(), src_url: Some("https://e.com/v.mp4".into()), media: "video".into(), media_loop: true, ..Default::default() };
        let rows = build(&t, |n| (n == "saveMediaAs").then_some(true));
        let l = labels(&rows);
        assert_eq!(&l[..8], ["Picture in picture", "Loop", "Show controls", "-", "Copy video frame", "Save video frame as…", "Open video in new tab", "Save video as…"]);
        assert!(rows[1].checked && !rows[2].checked);
        let audio = Target { media: "audio".into(), ..t };
        let l = labels(&build(&audio, |_| None));
        assert_eq!(&l[..5], ["Loop", "Show controls", "-", "Open audio in new tab", "Copy audio address"]);
    }

    #[test]
    fn selection_and_editable() {
        let t = Target {
            page_url: "https://e.com/".into(),
            selection: Some("a fairly long selection that goes past forty characters".into()),
            engine_name: "Bing".into(),
            ..Default::default()
        };
        let rows = build(&t, |n| (n == "copy").then_some(true));
        assert_eq!(rows[0].label, "Copy");
        assert_eq!(rows[1].label, "Copy link to highlight");
        assert_eq!(rows[2].label, "Search Bing for “a fairly long selection that goes past f…”");

        let t = Target { page_url: "northstar://app/renderer/NewTab/index.html".into(), editable: true, ..Default::default() };
        let rows = build(&t, |n| match n {
            "paste" => Some(true),
            "cut" | "copy" => Some(false),
            "selectAll" => Some(true),
            _ => None,
        });
        let l = labels(&rows);
        assert_eq!(l, ["Undo", "Redo", "-", "Cut", "Copy", "Paste", "Paste as plain text", "Select all", "-", "Back", "Forward", "Reload"]);
        assert!(rows[0].disabled && rows[3].disabled && !rows[5].disabled && !rows[7].disabled);
        assert_eq!(to_json(&rows)[2], json!({"sep": true}));
        assert_eq!(to_json(&rows)[5], json!({"label": "Paste", "accelerator": "CmdOrCtrl+V"}));
    }

    #[test]
    fn spelling_rows_lead() {
        let t = Target {
            page_url: "https://e.com/".into(),
            editable: true,
            misspelled: Some("helo".into()),
            suggestions: vec!["hello".into(), "help".into()],
            ..Default::default()
        };
        let rows = build(&t, |_| Some(true));
        assert_eq!(&labels(&rows)[..5], ["hello", "help", "-", "Add to dictionary", "-"]);
        assert_eq!(rows[0].act, Some(Act::Respell("hello".into())));
        assert_eq!(rows[3].act, Some(Act::AddToDictionary("helo".into())));

        let t = Target { misspelled: Some("zzq".into()), ..Default::default() };
        let rows = build(&t, |_| None);
        assert_eq!(rows[0].label, "No spelling suggestions");
        assert!(rows[0].disabled);
    }

    #[test]
    fn image_rows() {
        let t = Target { page_url: "https://e.com/".into(), src_url: Some("https://e.com/i.png".into()), media: "image".into(), ..Default::default() };
        let rows = build(&t, |n| matches!(n, "copyImage" | "saveImageAs").then_some(true));
        assert_eq!(&labels(&rows)[..4], ["Save image as…", "Copy image", "Copy image address", "Open image in new tab"]);
    }
}
