//! The page's context menu and the Edit menu's commands.

use super::*;

thread_local! {
    static MENUS: RefCell<HashMap<u64, Menu>> = RefCell::new(HashMap::new());
}

struct Menu {
    browser: Browser,
    frame: Option<cef::Frame>,
    x: i32,
    y: i32,
    link: String,
    src: String,
    page: String,
    misspelled: String,
}

/// The commands a context menu can run, as (name, command id).
const COMMANDS: &[(&str, i32)] = &[
    ("undo", 1),
    ("redo", 2),
    ("cut", 3),
    ("copy", 4),
    ("paste", 5),
    ("pasteAndMatchStyle", 6),
    ("selectAll", 7),
    ("saveLinkAs", 8),
    ("saveImageAs", 9),
    ("saveAs", 10),
    ("inspectElement", 11),
    // A video's or audio's file: the same download as an image's.
    ("saveMediaAs", 9),
];

/// Close context menu `id`, running command `cmd` (from its `native` list).
pub fn context_command(id: u64, cmd: Option<i32>) {
    let Some(m) = MENUS.with(|x| x.borrow_mut().remove(&id)) else { return };
    let Some(cmd) = cmd else { return };
    let frame = m.frame.clone().or_else(|| m.browser.focused_frame()).or_else(|| m.browser.main_frame());
    let host = m.browser.host();
    match cmd {
        1..=7 => {
            if let Some(f) = frame {
                match cmd {
                    1 => f.undo(),
                    2 => f.redo(),
                    3 => f.cut(),
                    4 => f.copy(),
                    5 => f.paste(),
                    6 => f.paste_and_match_style(),
                    _ => f.select_all(),
                }
            }
        }
        8 | 9 | 10 => {
            let url = match cmd {
                8 => &m.link,
                9 => &m.src,
                _ => &m.page,
            };
            if let Some(h) = host {
                h.start_download(Some(&s(url)));
            }
        }
        11 => {
            if let Some(h) = host {
                h.show_dev_tools(Some(&WindowInfo::default()), None, None, Some(&Point { x: m.x, y: m.y }));
            }
        }
        _ => {}
    }
}

/// Run an edit command (`undo`, `redo`, `cut`, `copy`, `paste`, `selectAll`)
/// in `view`'s focused frame, as the Edit menu does. False when there is none.
pub fn edit_command(view: ViewId, name: &str) -> bool {
    let Some(b) = crate::views::browser_of(view) else { return false };
    let Some(f) = b.focused_frame().or_else(|| b.main_frame()) else { return false };
    match name {
        "undo" => f.undo(),
        "redo" => f.redo(),
        "cut" => f.cut(),
        "copy" => f.copy(),
        "paste" => f.paste(),
        "selectAll" => f.select_all(),
        _ => return false,
    }
    true
}

/// Close context menu `id` with a spelling fix: replace the misspelled word
/// with `word`, or (`None`) add the misspelled word to the dictionary.
pub fn context_spelling(id: u64, word: Option<&str>) {
    let Some(m) = MENUS.with(|x| x.borrow_mut().remove(&id)) else { return };
    let Some(h) = m.browser.host() else { return };
    match word {
        Some(w) => h.replace_misspelling(Some(&s(w))),
        None if !m.misspelled.is_empty() => h.add_word_to_dictionary(Some(&s(&m.misspelled))),
        None => {}
    }
}

wrap_context_menu_handler! {
    pub(crate) struct Menus {}

    impl ContextMenuHandler {
        fn on_before_context_menu(&self, browser: Option<&mut Browser>, frame: Option<&mut cef::Frame>, params: Option<&mut ContextMenuParams>, model: Option<&mut MenuModel>) {
            // The shell draws its own menu; the engine's never shows.
            if let Some(m) = model {
                m.clear();
            }
            let (Some(b), Some(p)) = (browser, params) else { return };
            let Some(view) = view_of(Some(&mut b.clone())) else { return };
            let flags = p.edit_state_flags().as_ref().0 as u32;
            let media = match *p.media_type().as_ref() {
                sys::cef_context_menu_media_type_t::CM_MEDIATYPE_IMAGE => "image",
                sys::cef_context_menu_media_type_t::CM_MEDIATYPE_VIDEO => "video",
                sys::cef_context_menu_media_type_t::CM_MEDIATYPE_AUDIO => "audio",
                _ => "",
            };
            let opt = |v: String| if v.is_empty() { Value::Null } else { Value::String(v) };
            let (link, src, page) = (us(&p.link_url()), us(&p.source_url()), us(&p.page_url()));
            let selection = us(&p.selection_text());
            let editable = p.is_editable() != 0;
            let mut native: Vec<Value> = Vec::new();
            let mut add = |name: &str, on: bool| {
                if let Some((_, c)) = COMMANDS.iter().find(|(n, _)| *n == name) {
                    native.push(json!([name, c, on]));
                }
            };
            if editable {
                add("undo", flags & 1 != 0);
                add("redo", flags & 2 != 0);
                add("cut", flags & 4 != 0);
                add("paste", flags & 16 != 0);
                add("pasteAndMatchStyle", flags & 16 != 0);
            }
            add("copy", flags & 8 != 0);
            add("selectAll", flags & 64 != 0 || !editable);
            if !link.is_empty() {
                add("saveLinkAs", true);
            }
            if media == "image" && !src.is_empty() {
                add("saveImageAs", true);
            }
            let mflags = p.media_state_flags().as_ref().0 as u32;
            if matches!(media, "video" | "audio") && !src.is_empty() && mflags & 16 != 0 {
                add("saveMediaAs", true);
            }
            if link.is_empty() && media.is_empty() && selection.is_empty() && !editable {
                add("saveAs", true);
            }
            add("inspectElement", true);
            let misspelled = us(&p.misspelled_word());
            let mut list = CefStringList::new();
            let suggestions: Vec<String> = if misspelled.is_empty() || p.dictionary_suggestions(Some(&mut list)) == 0 {
                Vec::new()
            } else {
                list.into_iter().map(|x| x.to_string()).collect()
            };
            let (x, y) = (p.xcoord(), p.ycoord());
            let id = next_id();
            let info = json!({
                "x": x, "y": y, "media": media, "link": opt(link.clone()), "linkText": Value::Null,
                "src": opt(src.clone()), "selection": opt(selection), "editable": editable,
                "page": page, "native": native,
                "mediaLoop": mflags & 8 != 0, "mediaControls": mflags & 128 != 0,
                "misspelled": opt(misspelled.clone()), "suggestions": suggestions,
            });
            MENUS.with(|m| m.borrow_mut().insert(id, Menu { browser: b.clone(), frame: frame.map(|f| f.clone()), x, y, link, src, page, misspelled }));
            crate::emit(Event::ContextMenu { view, id, info });
        }
    }
}
