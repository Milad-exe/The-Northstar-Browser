use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};

use ns_shield::captive::{self, CaptiveState};
use ns_shield::privacy::{self, is_local_host, strip_tracking_params};
use ns_shield::user_agent::{self, Platform};
use ns_shield::{cosmetic, lists, Decision, RequestInfo, ResourceType as RT, Shield, ShieldConfig};

// ── helpers ──────────────────────────────────────────────────────────────────

static N: AtomicUsize = AtomicUsize::new(0);

fn temp_dir() -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "ns-shield-test-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst)
    ));
    let _ = fs::remove_dir_all(&d);
    fs::create_dir_all(&d).unwrap();
    d
}

fn shield() -> Shield {
    Shield::new(ShieldConfig { data_dir: temp_dir(), ..Default::default() })
}

fn shield_with_easylist(text: &str) -> Shield {
    let dir = temp_dir();
    fs::create_dir_all(dir.join("adblock")).unwrap();
    fs::write(dir.join("adblock").join("easylist.txt"), text).unwrap();
    let s = Shield::new(ShieldConfig { data_dir: dir, ..Default::default() });
    assert_eq!(s.load_lists(), 1);
    s
}

fn edits(d: &Decision) -> Vec<(String, Option<String>)> {
    match d {
        Decision::ModifyHeaders(e) => e.clone(),
        _ => Vec::new(),
    }
}

fn edit_for<'a>(d: &'a Decision, name: &str) -> Option<&'a Option<String>> {
    match d {
        Decision::ModifyHeaders(e) => e.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v),
        _ => None,
    }
}

// ── captive portal (ported from tests/unit.js) ───────────────────────────────

#[test]
fn captive_redirect_means_portal_and_target_is_sign_in() {
    let r = captive::classify(302, "", &["http://wifi.hotel.example/login"]);
    assert!(r.portal);
    assert!(!r.online);
    assert_eq!(r.portal_url.as_deref(), Some("http://wifi.hotel.example/login"));
}

#[test]
fn captive_duplicated_location_takes_first() {
    let r = captive::classify(307, "", &["http://a.example/login", "http://b.example/login"]);
    assert_eq!(r.portal_url.as_deref(), Some("http://a.example/login"));
}

#[test]
fn captive_expected_body_is_online() {
    let r = captive::classify(200, "success", &[]);
    assert_eq!(r, captive::ProbeResult { online: true, portal: false, portal_url: None });
}

#[test]
fn captive_trailing_whitespace_still_online() {
    assert!(captive::classify(200, "success\n", &[]).online);
}

#[test]
fn captive_200_with_other_page_is_portal() {
    let r = captive::classify(200, "<html>Sign in to WiFi</html>", &[]);
    assert!(r.portal);
    assert_eq!(r.portal_url, None, "no Location header — the caller falls back");
}

#[test]
fn captive_server_error_is_not_online() {
    assert!(!captive::classify(503, "", &[]).online);
}

#[test]
fn captive_state_opens_sign_in_once_per_portal() {
    let mut st = CaptiveState::new();
    let portal = captive::classify(302, "", &[]);
    assert_eq!(st.observe(&portal).as_deref(), Some(captive::FALLBACK_LOGIN));
    assert_eq!(st.observe(&portal), None, "deduped while the sign-in tab is open");
    assert_eq!(st.observe(&captive::ProbeResult::offline()), None);
    assert!(st.sign_in_open(), "offline does not reset");
    st.observe(&captive::classify(200, "success", &[]));
    assert!(!st.sign_in_open());
    assert!(st.observe(&captive::classify(302, "", &["http://p/"])).is_some());
}

#[test]
#[ignore = "network"]
fn captive_live_probe_does_not_panic() {
    let _ = captive::probe();
}

// ── tracking params ──────────────────────────────────────────────────────────

#[test]
fn utm_params_are_stripped() {
    let out = strip_tracking_params("https://example.com/a?utm_source=x&id=7&utm_medium=y#frag").unwrap();
    assert_eq!(out, "https://example.com/a?id=7#frag");
}

#[test]
fn all_tracking_params_stripped_drops_query() {
    assert_eq!(
        strip_tracking_params("https://example.com/?fbclid=abc&gclid=1").as_deref(),
        Some("https://example.com/")
    );
}

#[test]
fn untouched_urls_return_none() {
    assert_eq!(strip_tracking_params("https://example.com/"), None);
    assert_eq!(strip_tracking_params("https://example.com/?q=rust&page=2"), None);
    assert_eq!(strip_tracking_params("not a url"), None);
}

#[test]
fn every_listed_param_is_stripped() {
    for p in privacy::TRACKING_PARAMS {
        let u = format!("https://e.com/?{p}=1&keep=2");
        assert_eq!(strip_tracking_params(&u).as_deref(), Some("https://e.com/?keep=2"), "{p}");
    }
    assert_eq!(privacy::TRACKING_PARAMS.len(), 41);
}

#[test]
fn param_match_is_case_sensitive_like_js() {
    assert_eq!(strip_tracking_params("https://e.com/?UTM_SOURCE=1"), None);
}

#[test]
fn main_frame_navigation_redirects_to_clean_url() {
    let s = shield();
    let d = s.on_request(&RequestInfo::new("https://news.example/story?utm_campaign=x&p=1", RT::MainFrame));
    assert_eq!(d, Decision::Redirect("https://news.example/story?p=1".into()));
}

#[test]
fn params_not_stripped_on_subresources_or_post() {
    let s = shield();
    let d = s.on_request(&RequestInfo::new("https://cdn.example/a.js?utm_source=x", RT::Script));
    assert!(!matches!(d, Decision::Redirect(_)));
    let d = s.on_request(&RequestInfo::new("https://e.example/?utm_source=x", RT::MainFrame).with_method("POST"));
    assert!(!matches!(d, Decision::Redirect(_)));
}

// ── HTTPS upgrade ────────────────────────────────────────────────────────────

#[test]
fn http_navigation_upgrades() {
    let s = shield();
    assert_eq!(
        s.on_request(&RequestInfo::new("http://example.com/x?y=1", RT::MainFrame)),
        Decision::Redirect("https://example.com/x?y=1".into())
    );
    assert_eq!(
        s.on_request(&RequestInfo::new("http://example.com:8080/", RT::SubFrame)),
        Decision::Redirect("https://example.com:8080/".into())
    );
}

#[test]
fn local_hosts_are_never_upgraded() {
    for u in [
        "http://localhost:3000/",
        "http://127.0.0.1/",
        "http://[::1]:8080/",
        "http://printer.local/",
        "http://app.localhost/",
        "http://abcdef.onion/",
    ] {
        assert_eq!(ns_shield::https_upgrade(u), None, "{u}");
    }
    assert!(is_local_host("::1"));
    assert!(!is_local_host("example.com"));
    // The JS exempts only 127.0.0.1, not other private IPs.
    assert!(ns_shield::https_upgrade("http://192.168.1.1/").is_some());
}

#[test]
fn upgrade_only_for_documents_get_and_when_enabled() {
    let s = shield();
    let img = s.on_request(&RequestInfo::new("http://example.com/a.png", RT::Image));
    assert!(!matches!(img, Decision::Redirect(_)));
    let post = s.on_request(&RequestInfo::new("http://example.com/form", RT::MainFrame).with_method("POST"));
    assert!(!matches!(post, Decision::Redirect(_)));
    assert_eq!(ns_shield::https_upgrade("https://example.com/"), None);
    s.set_config(ShieldConfig { https_upgrade: false, ..s.config() });
    let off = s.on_request(&RequestInfo::new("http://example.com/", RT::MainFrame));
    assert!(!matches!(off, Decision::Redirect(_)));
}

#[test]
fn upgrade_happens_before_param_stripping() {
    let s = shield();
    let d = s.on_request(&RequestInfo::new("http://example.com/?utm_source=x", RT::MainFrame));
    assert_eq!(d, Decision::Redirect("https://example.com/?utm_source=x".into()));
    let d = s.on_request(&RequestInfo::new("https://example.com/?utm_source=x", RT::MainFrame));
    assert_eq!(d, Decision::Redirect("https://example.com/".into()));
}

// ── ad / tracker blocking ────────────────────────────────────────────────────

#[test]
fn known_tracker_blocked_as_third_party_script() {
    let s = shield();
    let req = RequestInfo::new("https://www.google-analytics.com/analytics.js", RT::Script)
        .with_top_level("https://news.example/")
        .with_header("Referer", "https://news.example/");
    assert_eq!(s.on_request(&req), Decision::Block);
    assert_eq!(s.stats().blocked, 1);
    // eTLD+1 match of the fallback list.
    assert!(s.should_block("https://securepubads.g.doubleclick.net/tag/js/gpt.js", RT::Script, "https://a.example/"));
    assert!(s.should_block("https://foo.criteo.com/x", RT::Image, ""));
}

#[test]
fn first_party_document_is_never_blocked() {
    let s = shield();
    let d = s.on_request(&RequestInfo::new("https://doubleclick.net/", RT::MainFrame));
    assert_ne!(d, Decision::Block);
    let d = s.on_request(&RequestInfo::new("https://news.example/", RT::MainFrame));
    assert_ne!(d, Decision::Block);
}

#[test]
fn never_block_allowlist_wins() {
    let s = shield();
    assert!(!s.should_block("https://www.youtube.com/api/stats/ads?x=1", RT::Xhr, "https://www.youtube.com/"));
    assert!(!s.should_block("https://challenges.cloudflare.com/turnstile/v0/api.js", RT::Script, ""));
}

#[test]
fn url_substring_patterns_block() {
    let s = shield();
    assert!(s.should_block("https://shop.example/fbevents.js", RT::Script, "https://shop.example/"));
    assert!(s.should_block("https://cdn.example/img/pixel.gif?u=1", RT::Image, ""));
    assert!(!s.should_block("https://cdn.example/img/logo.gif", RT::Image, ""));
}

#[test]
fn non_web_schemes_are_skipped() {
    let s = shield();
    assert!(!s.should_block("file:///C:/doubleclick.net/pixel.gif", RT::Image, ""));
    assert!(!s.should_block("chrome-extension://abc/fbevents.js", RT::Script, ""));
}

#[test]
fn adblock_disabled_lets_trackers_through() {
    let s = shield();
    s.set_config(ShieldConfig { adblock_enabled: false, ..s.config() });
    let d = s.on_request(&RequestInfo::new("https://doubleclick.net/x.js", RT::Script));
    assert_ne!(d, Decision::Block);
}

#[test]
fn easylist_rules_respect_party_and_type() {
    let s = shield_with_easylist(
        "[Adblock Plus 2.0]\n! comment\n||tracker.example^$third-party\n||ads.example^$script\n@@||tracker.example/ok.js\n",
    );
    // Third-party → blocked; first-party → allowed.
    assert!(s.should_block("https://tracker.example/t.js", RT::Script, "https://news.example/"));
    assert!(!s.should_block("https://tracker.example/t.js", RT::Script, "https://tracker.example/"));
    // Exception rule.
    assert!(!s.should_block("https://tracker.example/ok.js", RT::Script, "https://news.example/"));
    // Type-scoped.
    assert!(s.should_block("https://ads.example/a.js", RT::Script, "https://news.example/"));
    assert!(!s.should_block("https://ads.example/a.png", RT::Image, "https://news.example/"));
    // Via on_request, the Referer is the source.
    let req = RequestInfo::new("https://tracker.example/t.js", RT::Script).with_header("Referer", "https://news.example/a");
    assert_eq!(s.on_request(&req), Decision::Block);
}

#[test]
fn hosts_list_parsing_matches_js() {
    let rules = ns_shield::hosts_to_rules(
        "# comment\n127.0.0.1 localhost\n0.0.0.0 0.0.0.0\n0.0.0.0 Ads.Example.com\n127.0.0.1 t.example.org # x\n\
         255.255.255.255 broadcasthost\n::1 ip6-localhost\n||bare.example^\n0.0.0.0 nodot\n0.0.0.0 a/b.com\n",
    );
    assert_eq!(rules, vec!["||ads.example.com^", "||t.example.org^", "||bare.example^"]);
}

#[test]
fn hosts_cache_blocks_listed_host() {
    let dir = temp_dir();
    fs::create_dir_all(dir.join("adblock")).unwrap();
    fs::write(dir.join("adblock").join("hosts.txt"), "0.0.0.0 evil-tracker.example\n").unwrap();
    let s = Shield::new(ShieldConfig { data_dir: dir, ..Default::default() });
    assert!(!s.should_block("https://evil-tracker.example/p", RT::Image, "https://a.example/"), "not loaded yet");
    assert_eq!(s.load_lists(), 1);
    assert!(s.should_block("https://evil-tracker.example/p", RT::Image, "https://a.example/"));
    assert!(s.should_block("https://cdn.evil-tracker.example/p", RT::Image, "https://a.example/"));
}

#[test]
fn offline_load_lists_uses_fallback() {
    let s = shield();
    assert_eq!(s.load_lists(), 0, "no cached lists");
    assert!(s.should_block("https://doubleclick.net/ad.js", RT::Script, "https://a.example/"));
    assert!(s.should_block("https://connect.facebook.net/en_US/sdk.js", RT::Script, "https://a.example/"));
    assert!(!s.should_block("https://example.com/app.js", RT::Script, "https://example.com/"));
    let st = s.stats();
    assert_eq!(st.lists_loaded, 0);
    assert_eq!(st.rules, lists::HARDCODED.len());
}

#[test]
fn load_lists_ignores_empty_files() {
    let dir = temp_dir();
    fs::create_dir_all(dir.join("adblock")).unwrap();
    fs::write(dir.join("adblock").join("easyprivacy.txt"), "").unwrap();
    let s = Shield::new(ShieldConfig { data_dir: dir, ..Default::default() });
    assert_eq!(s.load_lists(), 0);
}

#[test]
fn staleness_rules() {
    let dir = temp_dir();
    let f = dir.join("x.txt");
    assert!(lists::is_stale(&f), "missing is stale");
    assert!(lists::needs_refresh(&f));
    fs::write(&f, "data").unwrap();
    assert!(!lists::is_stale(&f), "fresh file");
    assert!(!lists::needs_refresh(&f));
    fs::write(&f, "").unwrap();
    assert!(lists::needs_refresh(&f), "empty file is not loaded");
    assert_eq!(lists::CACHE_TTL.as_secs(), 3 * 24 * 3600);
}

#[test]
fn refresh_skips_fresh_lists_without_network() {
    let dir = temp_dir();
    let ad = dir.join("adblock");
    fs::create_dir_all(&ad).unwrap();
    for src in lists::SOURCES.iter() {
        fs::write(ad.join(src.file), "! fresh\n").unwrap();
    }
    let s = Shield::new(ShieldConfig { data_dir: dir, ..Default::default() });
    let r = s.refresh_lists_blocking();
    assert_eq!(r.skipped.len(), 3);
    assert!(r.updated.is_empty() && r.failed.is_empty());
}

#[test]
#[ignore = "network"]
fn refresh_downloads_lists() {
    let s = shield();
    let r = s.refresh_lists_blocking();
    assert!(r.failed.is_empty(), "{:?}", r.failed);
    assert!(s.stats().lists_loaded == 3);
}

#[test]
fn list_sources_match_js() {
    let urls: Vec<_> = lists::SOURCES.iter().map(|s| (s.file, s.url, s.min_size)).collect();
    assert_eq!(
        urls,
        vec![
            ("hosts.txt", "https://cdn.jsdelivr.net/gh/StevenBlack/hosts@master/hosts", 50_000),
            ("easylist.txt", "https://easylist.to/easylist/easylist.txt", 100_000),
            ("easyprivacy.txt", "https://easylist.to/easylist/easyprivacy.txt", 50_000),
        ]
    );
}

// ── per-site protection off ──────────────────────────────────────────────────

#[test]
fn shield_off_site_skips_everything_but_client_hints() {
    let s = shield();
    s.set_protection_off("news.example", true);
    assert!(s.is_protection_off("news.example"));
    // Tracker on a shielded page passes.
    let req = RequestInfo::new("https://doubleclick.net/x.js", RT::Script).with_top_level("https://www.news.example/a");
    let d = s.on_request(&req);
    assert_ne!(d, Decision::Block);
    assert!(edit_for(&d, "Sec-GPC").is_none());
    // No upgrade / strip on the shielded site itself.
    let d = s.on_request(&RequestInfo::new("http://sub.news.example/?utm_source=x", RT::MainFrame));
    assert!(!matches!(d, Decision::Redirect(_)));
    // Other sites still protected.
    let req = RequestInfo::new("https://doubleclick.net/x.js", RT::Script).with_top_level("https://other.example/");
    assert_eq!(s.on_request(&req), Decision::Block);
    s.set_protection_off("news.example", false);
    let req = RequestInfo::new("https://doubleclick.net/x.js", RT::Script).with_top_level("https://news.example/");
    assert_eq!(s.on_request(&req), Decision::Block);
}

#[test]
fn shield_off_falls_back_to_referer_for_page_site() {
    let s = shield();
    s.set_sites_off(["blog.co.uk"]);
    let req = RequestInfo::new("https://doubleclick.net/x.js", RT::Script).with_header("Referer", "https://www.blog.co.uk/post");
    assert_ne!(s.on_request(&req), Decision::Block);
    assert_eq!(privacy::site_of("https://a.b.blog.co.uk/x").as_deref(), Some("blog.co.uk"));
}

// ── headers ──────────────────────────────────────────────────────────────────

#[test]
fn privacy_signals_sent() {
    let s = shield();
    let d = s.on_request(&RequestInfo::new("https://example.com/app.js", RT::Script));
    assert_eq!(edit_for(&d, "Sec-GPC"), Some(&Some("1".into())));
    assert_eq!(edit_for(&d, "DNT"), Some(&Some("1".into())));
    s.set_config(ShieldConfig { privacy_signals: false, accept_language: None, ..s.config() });
    let d = s.on_request(&RequestInfo::new("https://example.com/app.js", RT::Script));
    assert_eq!(d, Decision::Allow);
}

#[test]
fn accept_language_on_main_frame_only() {
    let s = shield();
    let d = s.on_request(&RequestInfo::new("https://example.com/", RT::MainFrame));
    assert_eq!(edit_for(&d, "Accept-Language"), Some(&Some("en-US,en;q=0.9".into())));
    let d = s.on_request(&RequestInfo::new("https://example.com/a.js", RT::Script));
    assert!(edit_for(&d, "Accept-Language").is_none());
}

#[test]
fn cross_site_referer_trimmed_to_origin() {
    let s = shield();
    let req = RequestInfo::new("https://cdn.other.example/img.png", RT::Image)
        .with_header("Referer", "https://news.example/2024/story?id=9");
    let d = s.on_request(&req);
    assert_eq!(edit_for(&d, "Referer"), Some(&Some("https://news.example/".into())));
    // Same site (different subdomain) → untouched.
    let req = RequestInfo::new("https://img.news.example/a.png", RT::Image)
        .with_header("referer", "https://www.news.example/story");
    assert!(edit_for(&s.on_request(&req), "Referer").is_none());
    // Disabled → untouched.
    s.set_config(ShieldConfig { trim_referrer: false, ..s.config() });
    let req = RequestInfo::new("https://cdn.other.example/img.png", RT::Image)
        .with_header("Referer", "https://news.example/2024/story");
    assert!(edit_for(&s.on_request(&req), "Referer").is_none());
}

#[test]
fn third_party_cookie_stripped_only_on_beacons() {
    let s = shield();
    let ping = RequestInfo::new("https://collector.example/report", RT::Ping)
        .with_header("Origin", "https://news.example")
        .with_header("Cookie", "id=1");
    assert_eq!(edit_for(&s.on_request(&ping), "Cookie"), Some(&None));
    let xhr = RequestInfo::new("https://api.other.example/data", RT::Xhr)
        .with_header("Origin", "https://news.example")
        .with_header("Cookie", "id=1");
    assert!(edit_for(&s.on_request(&xhr), "Cookie").is_none());
    let same = RequestInfo::new("https://beacon.news.example/r", RT::Ping).with_header("Origin", "https://news.example");
    assert!(edit_for(&s.on_request(&same), "Cookie").is_none());
}

#[test]
fn client_hints_rewritten_never_added() {
    let s = Shield::new(ShieldConfig { chromium_version: "131.0.2903.70".into(), ..Default::default() });
    let req = RequestInfo::new("https://example.com/a.js", RT::Script)
        .with_header("sec-ch-ua", "\"Microsoft Edge WebView2\";v=\"131\"")
        .with_header("sec-ch-ua-mobile", "?0");
    let e = edits(&s.on_request(&req));
    assert!(e.contains(&(
        "sec-ch-ua".into(),
        Some("\"Chromium\";v=\"131\", \"Northstar\";v=\"131\", \"Not=A?Brand\";v=\"24\"".into())
    )));
    assert!(!e.iter().any(|(k, _)| k == "sec-ch-ua-mobile"), "already correct → no edit");
    assert!(!e.iter().any(|(k, _)| k.eq_ignore_ascii_case("sec-ch-ua-platform")), "absent → not added");
}

// ── user agent ───────────────────────────────────────────────────────────────

#[test]
fn ua_string_is_chrome_like_with_zeroed_minor() {
    assert_eq!(
        user_agent::generate_for(Platform::Windows, "131.0.2903.70"),
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36"
    );
    assert_eq!(
        user_agent::generate_for(Platform::MacOs, "128.1.2.3"),
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36"
    );
    assert!(user_agent::generate_for(Platform::LinuxArm64, "1").contains("X11; Linux aarch64"));
    assert_eq!(user_agent::chrome_major(""), "140");
    assert_eq!(user_agent::chrome_major("garbage"), "140");
    assert!(!user_agent::generate("131.0.1.1").contains("Edg"));
}

#[test]
fn client_hint_values() {
    assert_eq!(Platform::Windows.sec_ch_ua_platform(), "\"Windows\"");
    assert_eq!(Platform::LinuxX64.sec_ch_ua_platform(), "\"Linux\"");
    let b = user_agent::brands("130.0.0.0");
    assert_eq!(b[1], ("Northstar".to_string(), "130".to_string()));
    assert!(!user_agent::sec_ch_ua("130").contains("Google"));
}

// ── cosmetic ─────────────────────────────────────────────────────────────────

#[test]
fn cosmetic_css_contains_builtin_and_site_rules() {
    let s = shield_with_easylist("news.example##.promo-box\n##.generic-ad\nnews.example#@#.keep-me\n");
    let css = s.cosmetic_css("https://www.news.example/a");
    assert!(css.starts_with("ins.adsbygoogle,.adsbygoogle,"));
    assert!(css.contains(".promo-box { display: none !important;"));
    let other = s.cosmetic_css("https://other.example/");
    assert!(!other.contains(".promo-box"));
    assert!(other.contains("[id^=\"amzn_assoc\"]"));
}

#[test]
fn cosmetic_off_when_disabled_or_shielded() {
    let s = shield();
    assert!(s.cosmetic_enabled("https://a.example/"));
    assert!(!s.cosmetic_enabled("file:///C:/x.html"));
    s.set_protection_off("a.example", true);
    assert_eq!(s.cosmetic_css("https://a.example/"), "");
    s.set_protection_off("a.example", false);
    s.set_config(ShieldConfig { adblock_enabled: false, ..s.config() });
    assert_eq!(s.cosmetic_css("https://a.example/"), "");
}

#[test]
fn cosmetic_reply_is_valid_json() {
    let s = shield();
    let v: serde_json::Value = serde_json::from_str(&s.cosmetic_reply("https://a.example/")).unwrap();
    assert_eq!(v["type"], cosmetic::MSG_STATE);
    assert_eq!(v["enabled"], true);
    assert!(v["css"].as_str().unwrap().contains(".adsbygoogle"));
    s.set_protection_off("a.example", true);
    let v: serde_json::Value = serde_json::from_str(&s.cosmetic_reply("https://a.example/")).unwrap();
    assert_eq!(v["enabled"], false);
}

#[test]
fn cosmetic_script_embeds_css_and_bridge() {
    let js = cosmetic::cosmetic_script();
    assert!(!js.contains("__NS_CSS__"));
    assert!(js.contains("ins.adsbygoogle"));
    assert!(js.contains(cosmetic::MSG_STATE_REQUEST));
    assert!(js.contains("chrome.webview"));
    assert!(js.contains("location.protocol === 'file:'"));
    // The embedded literal round-trips as a JSON string (a valid JS literal).
    let start = js.find("let css = ").unwrap() + "let css = ".len();
    let end = js[start..].find(";\n").unwrap() + start;
    let parsed: String = serde_json::from_str(&js[start..end]).unwrap();
    assert_eq!(parsed, cosmetic::builtin_css());
}

#[test]
fn hide_rules_skip_unsafe_selectors() {
    let css = cosmetic::hide_rules([".a", "", "x{color:red}", "</style>"]);
    assert_eq!(css, ".a { display: none !important; visibility: hidden !important; }\n");
}

#[test]
fn resource_type_from_webview2() {
    assert_eq!(RT::from_webview2(1, true), RT::MainFrame);
    assert_eq!(RT::from_webview2(1, false), RT::SubFrame);
    assert_eq!(RT::from_webview2(6, false), RT::Script);
    assert_eq!(RT::from_webview2(14, false), RT::Ping);
    assert_eq!(RT::from_webview2(15, false), RT::CspReport);
    assert_eq!(RT::from_webview2(16, false), RT::Other);
}
