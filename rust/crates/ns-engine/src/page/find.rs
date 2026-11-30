//! Find in page: results go to the shell as Event::FindResult.

use super::*;

wrap_find_handler! {
    pub(crate) struct Finds {}

    impl FindHandler {
        fn on_find_result(&self, browser: Option<&mut Browser>, _identifier: i32, count: i32, _selection_rect: Option<&cef::Rect>, active: i32, final_update: i32) {
            if let Some(view) = view_of(browser) {
                crate::emit(Event::FindResult { view, active, count, done: final_update != 0 });
            }
        }
    }
}
