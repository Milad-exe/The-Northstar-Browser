//! Page dialogs (alert, confirm, prompt, leave-page), answered by the shell.

use super::*;

/// A page's alert / confirm / prompt or leave-page question, waiting on the
/// shell's own dialog (Chromium's would carry its look, and an Alloy view
/// without a handler drops alert/confirm/prompt silently).
struct Dialog {
    view: ViewId,
    cb: JsdialogCallback,
    /// The leave-page question (closing a page answers it "leave").
    unload: bool,
}

thread_local! {
    static DIALOGS: RefCell<HashMap<u64, Dialog>> = RefCell::new(HashMap::new());
}

/// Answer page dialog `id`: OK / Leave (`ok`) or Cancel, with a prompt's
/// text. False when it was already answered or dropped.
pub fn dialog_answer(id: u64, ok: bool, text: Option<&str>) -> bool {
    let Some(d) = DIALOGS.with(|m| m.borrow_mut().remove(&id)) else { return false };
    log::debug!("engine: dialog {id} answered {ok}");
    d.cb.cont(ok as i32, text.map(s).as_ref());
    true
}

/// A page going away: its dialogs are answered as Chromium would — the
/// leave-page question lets it go, the others cancel.
pub(crate) fn drop_dialogs(view: ViewId) {
    let gone: Vec<Dialog> = DIALOGS.with(|m| {
        let mut m = m.borrow_mut();
        let ids: Vec<u64> = m.iter().filter(|(_, d)| d.view == view).map(|(k, _)| *k).collect();
        ids.into_iter().filter_map(|k| m.remove(&k)).collect()
    });
    for d in gone {
        d.cb.cont(d.unload as i32, None);
    }
}

fn open_dialog(view: ViewId, cb: &JsdialogCallback, unload: bool, kind: &'static str, origin: String, message: String, default: String) {
    let id = next_id();
    DIALOGS.with(|m| m.borrow_mut().insert(id, Dialog { view, cb: cb.clone(), unload }));
    crate::emit(Event::Dialog { view, id, kind, origin, message, default });
}

wrap_jsdialog_handler! {
    pub(crate) struct Dialogs {}

    impl JsdialogHandler {
        fn on_jsdialog(&self, browser: Option<&mut Browser>, origin_url: Option<&CefString>, dialog_type: JsdialogType, message_text: Option<&CefString>, default_prompt_text: Option<&CefString>, callback: Option<&mut JsdialogCallback>, _suppress_message: Option<&mut i32>) -> i32 {
            let (Some(view), Some(cb)) = (view_of(browser), callback) else { return 0 };
            let kind = if dialog_type == JsdialogType::CONFIRM {
                "confirm"
            } else if dialog_type == JsdialogType::PROMPT {
                "prompt"
            } else {
                "alert"
            };
            let str_of = |v: Option<&CefString>| v.map(CefString::to_string).unwrap_or_default();
            open_dialog(view, cb, false, kind, str_of(origin_url), str_of(message_text), str_of(default_prompt_text));
            1
        }

        fn on_before_unload_dialog(&self, browser: Option<&mut Browser>, _message_text: Option<&CefString>, is_reload: i32, callback: Option<&mut JsdialogCallback>) -> i32 {
            let (Some(view), Some(cb)) = (view_of(browser), callback) else { return 0 };
            // Pages' own text has not been shown since Chrome 51; neither is it here.
            open_dialog(view, cb, true, if is_reload != 0 { "reload" } else { "leave" }, String::new(), String::new(), String::new());
            1
        }

        fn on_reset_dialog_state(&self, browser: Option<&mut Browser>) {
            // CEF drops the callbacks: the shell's dialog goes too.
            let Some(view) = view_of(browser) else { return };
            let ids: Vec<u64> = DIALOGS.with(|m| {
                let mut m = m.borrow_mut();
                let ids: Vec<u64> = m.iter().filter(|(_, d)| d.view == view).map(|(k, _)| *k).collect();
                for k in &ids {
                    m.remove(k);
                }
                ids
            });
            for id in ids {
                crate::emit(Event::DialogClosed { view, id });
            }
        }
    }
}
