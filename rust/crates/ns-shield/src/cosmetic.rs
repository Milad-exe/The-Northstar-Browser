//! Cosmetic (element-hiding) filtering — port of `preload/ad-block-cosmetic.js`.
//!
//! The Electron preload talked to the main process over `ipcRenderer`. Under
//! WebView2 the host injects [`COSMETIC_SCRIPT`] with
//! `AddScriptToExecuteOnDocumentCreated` and the two sides talk over
//! `chrome.webview` web messages:
//!
//! * page → host: `{"type":"northstar-cosmetic-state","url":location.href,"host":location.hostname}`
//!   — sent once per document. The host answers with
//!   `PostWebMessageAsJson(shield.cosmetic_reply(url))`.
//! * host → page: `{"type":"northstar-cosmetic","enabled":bool,"css":string?}`
//!   — the reply above, and also the live toggle (the old
//!   `adblock-set-enabled` broadcast): `enabled:false` removes the style,
//!   `enabled:true` (re)injects it, and `css` (when present) replaces the
//!   built-in stylesheet with the page-specific one.

/// The built-in generic hide selectors (same list as the preload).
pub const SELECTORS: &[&str] = &[
    "ins.adsbygoogle", ".adsbygoogle", "[data-ad-client]", "[data-ad-slot]", "[data-ad-format]",
    "[id^=\"div-gpt-ad\"]", "[id*=\"google_ads_iframe\"]", ".GoogleActiveViewElement",
    "[id^=\"taboola-\"]", "[class*=\"taboola\"]", ".trc_related_container",
    ".OUTBRAIN", "[id^=\"outbrain\"]", "[class*=\"ob-widget\"]",
    "[id=\"ad\"]", "[id=\"ads\"]", "[id=\"advertisement\"]", "[id=\"ad-container\"]",
    "[id=\"ad-banner\"]", "[id=\"ad-wrapper\"]", "[id=\"ad-slot\"]", "[id=\"ad-unit\"]",
    "[id=\"ad-top\"]", "[id=\"ad-bottom\"]", "[id=\"ad-sidebar\"]",
    "[class~=\"advertisement\"]", "[class~=\"ad-container\"]", "[class~=\"ad-wrapper\"]",
    "[class~=\"ad-banner\"]", "[class~=\"ad-slot\"]", "[class~=\"ad-unit\"]",
    "[class~=\"ad-block\"]", "[class~=\"ad-sidebar\"]", "[class~=\"ad-leaderboard\"]",
    "[class~=\"ad-box\"]", "[class~=\"sponsored-content\"]", "[class~=\"sponsored-widget\"]",
    "[data-google-query-id]", "[data-ad-comet-preview]",
    "[aria-label=\"Sponsored\"]", "[data-testid=\"promoted\"]",
    "[id^=\"amzn_assoc\"]",
];

/// The rule body every hide rule uses.
pub const HIDE_RULE: &str = " { display: none !important; visibility: hidden !important; }";

/// `SELECTORS.join(',') + HIDE_RULE`.
pub fn builtin_css() -> String {
    format!("{}{}", SELECTORS.join(","), HIDE_RULE)
}

/// Join selectors into hide rules. Each selector gets its own rule so one
/// selector the engine accepts but the browser rejects can't void the rest.
pub fn hide_rules<'a>(selectors: impl IntoIterator<Item = &'a str>) -> String {
    let mut out = String::new();
    for s in selectors {
        let s = s.trim();
        if s.is_empty() || s.contains('{') || s.contains('}') || s.contains("</") {
            continue;
        }
        out.push_str(s);
        out.push_str(HIDE_RULE);
        out.push('\n');
    }
    out
}

/// Message type the page sends to ask for its state.
pub const MSG_STATE_REQUEST: &str = "northstar-cosmetic-state";
/// Message type the host sends (reply and live toggle).
pub const MSG_STATE: &str = "northstar-cosmetic";

/// Document-start script for WebView2. Placeholder `__NS_CSS__` is replaced
/// with the built-in CSS by [`cosmetic_script`].
const SCRIPT_TEMPLATE: &str = r#"(() => {
    'use strict';
    // Skip local pages.
    if (location.protocol === 'file:') return;
    const ID = '__northstar-adblock';
    let css = __NS_CSS__;
    let enabled = true;
    function inject() {
        if (!document.documentElement) return;
        let s = document.getElementById(ID);
        if (!s) {
            s = document.createElement('style');
            s.id = ID;
            (document.head || document.documentElement).appendChild(s);
        }
        if (s.textContent !== css) s.textContent = css;
    }
    function remove() {
        const s = document.getElementById(ID);
        if (s) s.remove();
    }
    function apply() { if (enabled) inject(); else remove(); }
    // Optimistic: inject (blocking is on by default), then confirm with one
    // async round trip and undo if blocking is off or the site is shielded.
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', apply, { once: true });
    } else {
        apply();
    }
    try {
        const wv = window.chrome && window.chrome.webview;
        if (!wv) return;
        wv.addEventListener('message', (e) => {
            const m = e && e.data;
            if (!m || m.type !== 'northstar-cosmetic') return;
            enabled = m.enabled !== false;
            if (typeof m.css === 'string' && m.css) css = m.css;
            if (document.readyState === 'loading') return; // DOMContentLoaded applies it
            apply();
        });
        wv.postMessage({ type: 'northstar-cosmetic-state', url: location.href, host: location.hostname });
    } catch (_) { /* no host bridge: keep the optimistic built-in rules */ }
})();"#;

/// The injectable cosmetic script (a self-contained IIFE).
pub fn cosmetic_script() -> String {
    let css_literal = js_string_literal(&builtin_css());
    SCRIPT_TEMPLATE.replace("__NS_CSS__", &css_literal)
}

/// Encode a Rust string as a JS double-quoted string literal.
pub fn js_string_literal(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '<' => out.push_str("\\u003c"),
            '\u{2028}' => out.push_str("\\u2028"),
            '\u{2029}' => out.push_str("\\u2029"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Document-start script that stands in for the response headers privacy.js
/// injected on documents (`Referrer-Policy: strict-origin-when-cross-origin`,
/// `X-DNS-Prefetch-Control: off`), which WebView2 cannot rewrite. Inject it on
/// documents when `trim_referrer` is on.
pub const DOCUMENT_POLICY_SCRIPT: &str = r#"(() => {
    const run = () => {
        const add = (attrs) => {
            const m = document.createElement('meta');
            for (const k in attrs) m.setAttribute(k, attrs[k]);
            (document.head || document.documentElement).appendChild(m);
        };
        add({ name: 'referrer', content: 'strict-origin-when-cross-origin' });
        add({ 'http-equiv': 'x-dns-prefetch-control', content: 'off' });
    };
    try {
        if (document.documentElement) { run(); return; }
        // Document-created scripts can run before <html> exists.
        new MutationObserver((_, o) => {
            if (document.documentElement) { o.disconnect(); run(); }
        }).observe(document, { childList: true });
    } catch (_) {}
})();"#;
