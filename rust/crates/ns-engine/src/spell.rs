//! Spell check: the languages and on/off switch every request context gets,
//! and the custom dictionary (features/spellcheck.js over Electron sessions).
//!
//! Chromium keeps these as profile preferences, so they are set on the global
//! context and on each profile's context as it initializes. The spelling
//! service (a remote checker) is always off.

use std::cell::RefCell;

use cef::*;

use crate::ViewId;

#[derive(Clone, Debug, Default, PartialEq)]
struct Spell {
    enabled: bool,
    languages: Vec<String>,
}

thread_local! {
    /// None until the shell has said; contexts keep Chromium's defaults.
    static SPELL: RefCell<Option<Spell>> = const { RefCell::new(None) };
}

/// Switch spell check on or off and check against `languages` (BCP-47 codes,
/// e.g. `en-US`), in every context now and every one made later.
pub fn set_spellcheck(enabled: bool, languages: &[String]) {
    let s = Spell { enabled, languages: languages.to_vec() };
    SPELL.with(|x| *x.borrow_mut() = Some(s));
    if let Some(g) = request_context_get_global_context() {
        apply(&g);
    }
    crate::views::each_context(apply);
}

/// The languages the default profile checks against now.
pub fn spellcheck_languages() -> Vec<String> {
    let Some(g) = request_context_get_global_context() else { return Vec::new() };
    let Some(list) = g.preference(Some(&CefString::from("spellcheck.dictionaries"))).and_then(|v| v.list()) else { return Vec::new() };
    (0..list.size()).map(|i| CefString::from(&list.string(i)).to_string()).collect()
}

/// Teach the dictionary of `view`'s context a word.
pub fn add_dictionary_word(view: ViewId, word: &str) -> bool {
    match crate::views::browser_of(view).and_then(|b| b.host()) {
        Some(h) => {
            h.add_word_to_dictionary(Some(&CefString::from(word)));
            true
        }
        None => false,
    }
}

/// Put the current settings on `ctx`.
pub(crate) fn apply(ctx: &RequestContext) {
    let Some(s) = SPELL.with(|x| x.borrow().clone()) else { return };
    let mut list = list_value_create();
    if let Some(l) = list.as_mut() {
        l.set_size(s.languages.len());
        for (i, lang) in s.languages.iter().enumerate() {
            l.set_string(i, Some(&CefString::from(lang.as_str())));
        }
    }
    let mut dicts = value_create();
    if let Some(v) = dicts.as_mut() {
        v.set_list(list.as_mut());
    }
    set_pref(ctx, "spellcheck.dictionaries", dicts);
    set_pref(ctx, "spellcheck.use_spelling_service", bool_value(false));
    // Last: setting languages may switch the checker back on.
    set_pref(ctx, "browser.enable_spellchecking", bool_value(s.enabled));
}

fn bool_value(on: bool) -> Option<Value> {
    let mut v = value_create();
    if let Some(x) = v.as_mut() {
        x.set_bool(on as i32);
    }
    v
}

fn set_pref(ctx: &RequestContext, name: &str, mut value: Option<Value>) {
    let n = CefString::from(name);
    if ctx.can_set_preference(Some(&n)) == 0 {
        log::warn!("engine: spell check preference {name} cannot be set");
        return;
    }
    // An owned string: CEF refuses the call when there is nowhere to put an error.
    let mut err = CefString::from("");
    if ctx.set_preference(Some(&n), value.as_mut(), Some(&mut err)) == 0 {
        log::warn!("engine: setting {name} failed: {err}");
    }
}
