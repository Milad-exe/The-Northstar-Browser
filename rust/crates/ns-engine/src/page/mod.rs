//! What a page asks of the browser: downloads, permissions, page dialogs,
//! the context menu, sign-in, find in page, certificate errors, navigations
//! and every network request, one module each.
//!
//! Each request that waits on the shell keeps its CEF callback in its
//! module, keyed by the id the matching [`Event`] carried, until the shell
//! answers.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    path::Path,
};

use cef::*;
use serde_json::{json, Value};

use crate::{Event, ViewId};

mod downloads;
mod permissions;
mod dialogs;
mod menu;
mod auth;
mod find;
mod certificates;
mod requests;

pub use downloads::*;
pub use permissions::*;
pub use dialogs::*;
pub use menu::*;
pub use auth::*;
pub(crate) use find::*;
pub use certificates::*;
pub use requests::*;

thread_local! {
    static NEXT: Cell<u64> = const { Cell::new(1) };
}

fn next_id() -> u64 {
    NEXT.with(|n| n.replace(n.get() + 1))
}

fn s(v: &str) -> CefString {
    CefString::from(v)
}

fn us(v: &CefStringUserfree) -> String {
    CefString::from(v).to_string()
}

fn view_of(browser: Option<&mut Browser>) -> Option<ViewId> {
    let id = browser?.identifier();
    crate::scheme::browser_views().lock().unwrap_or_else(|e| e.into_inner()).get(&id).copied()
}
