//! Downloads: where each goes, and pausing, resuming or cancelling one.

use super::*;

/// Where a download is.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DownloadState {
    Progressing,
    Paused,
    Completed,
    Cancelled,
    Interrupted,
}

/// Start the held download `id` at `path`, or cancel it (`None`).
pub fn download_continue(id: u32, path: Option<&Path>) {
    let Some(cb) = BEFORE_DL.with(|m| m.borrow_mut().remove(&id)) else { return };
    match path {
        Some(p) => cb.cont(Some(&s(&p.to_string_lossy())), 0),
        // A held download that is never continued is dropped by the engine;
        // continuing to nowhere is not possible, so cancel on the first update.
        None => {
            DL_CANCEL.with(|c| c.borrow_mut().push(id));
        }
    }
}

thread_local! {
    static BEFORE_DL: RefCell<HashMap<u32, BeforeDownloadCallback>> = RefCell::new(HashMap::new());
    static DL: RefCell<HashMap<u32, DownloadItemCallback>> = RefCell::new(HashMap::new());
    static DL_CANCEL: RefCell<Vec<u32>> = const { RefCell::new(Vec::new()) };
}

/// cancel | pause | resume a live download. False when it is gone.
pub fn download_op(id: u32, action: &str) -> bool {
    DL.with(|m| {
        let m = m.borrow();
        let Some(cb) = m.get(&id) else { return false };
        match action {
            "cancel" => cb.cancel(),
            "pause" => cb.pause(),
            _ => cb.resume(),
        }
        true
    })
}

wrap_download_handler! {
    pub(crate) struct Downloads {}

    impl DownloadHandler {
        fn can_download(&self, _browser: Option<&mut Browser>, _url: Option<&CefString>, _request_method: Option<&CefString>) -> i32 {
            1
        }

        fn on_before_download(&self, browser: Option<&mut Browser>, item: Option<&mut DownloadItem>, suggested_name: Option<&CefString>, callback: Option<&mut BeforeDownloadCallback>) -> i32 {
            let (Some(item), Some(cb)) = (item, callback) else { return 0 };
            let id = item.id();
            BEFORE_DL.with(|m| m.borrow_mut().insert(id, cb.clone()));
            let view = view_of(browser);
            crate::emit(Event::DownloadStart {
                view,
                id,
                url: us(&item.url()),
                suggested: suggested_name.map(CefString::to_string).unwrap_or_default(),
                mime: us(&item.mime_type()),
                total: item.total_bytes(),
            });
            1
        }

        fn on_download_updated(&self, _browser: Option<&mut Browser>, item: Option<&mut DownloadItem>, callback: Option<&mut DownloadItemCallback>) {
            let Some(item) = item else { return };
            let id = item.id();
            if let Some(cb) = callback {
                if DL_CANCEL.with(|c| {
                    let mut c = c.borrow_mut();
                    let hit = c.contains(&id);
                    c.retain(|x| *x != id);
                    hit
                }) {
                    cb.cancel();
                    return;
                }
                DL.with(|m| m.borrow_mut().insert(id, cb.clone()));
            }
            let state = if item.is_complete() != 0 {
                DownloadState::Completed
            } else if item.is_canceled() != 0 {
                DownloadState::Cancelled
            } else if item.is_interrupted() != 0 {
                DownloadState::Interrupted
            } else if item.is_paused() != 0 {
                DownloadState::Paused
            } else {
                DownloadState::Progressing
            };
            if !matches!(state, DownloadState::Progressing | DownloadState::Paused) {
                DL.with(|m| m.borrow_mut().remove(&id));
            }
            crate::emit(Event::DownloadUpdate {
                id,
                state,
                received: item.received_bytes(),
                total: item.total_bytes(),
                path: us(&item.full_path()),
            });
        }
    }
}
