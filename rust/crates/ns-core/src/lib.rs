//! `ns-core` — the pure, platform-free logic of the Northstar browser.
//!
//! Nothing here touches a window, a web view or the disk (except
//! [`i18n::I18n::load_dir`]); each module mirrors one piece of the original
//! application so the rules can be tested in isolation.
//!
//! | module | what it decides |
//! |---|---|
//! | [`url_security`] | `sanitize_url` (no `javascript:`/`data:`/`vbscript:` navigation), `is_safe_external` (http(s) only to the OS) |
//! | [`search`] | built-in and custom engines, keyword routing (`SearchEngines::resolve`), `build_url` with `encodeURIComponent` semantics |
//! | [`omnibox`] | URL-or-search (`looks_like_url`, `to_navigable_url`), ranking (`link_score`, `is_low_value_match`, `cleanliness`), `display_url`/`row_text`/`emphasis`, new-tab-page rows and tiles |
//! | [`internal_page`] | `northstar://` parsing, stored tokens, Settings sections, `page_url`/`token_for_url` on [`internal_page::INTERNAL_ORIGIN`], `preload_for_page` |
//! | [`nav_history`] | one tab's back/forward list ([`nav_history::TabHistory`]) and `is_similar_url` folding |
//! | [`essentials`] | Essential identities/binding keys, eTLD+1 `site`, `should_peek` |
//! | [`recently_closed`] | closed-window store, newest-first entries, the "Recently closed" menu rows |
//! | [`geometry`] | the mirrored chrome constants, `tab_bounds` (page view), `panel_bounds` (overlays), sidebar clamp |
//! | [`shortcuts`] | default shortcut table, accelerator parse/normalise/match, validated rebinding ([`shortcuts::ShortcutMap`]) |
//! | [`i18n`] | `locales/*.json` catalogues with language→English→key fallback |
//! | [`web`] | `encodeURIComponent`/`decodeURIComponent`, `Math.round` and WHATWG URL getters the rest share |

pub mod essentials;
pub mod geometry;
pub mod i18n;
pub mod internal_page;
pub mod nav_history;
pub mod omnibox;
pub mod recently_closed;
pub mod search;
pub mod shortcuts;
pub mod url_security;
pub mod web;
