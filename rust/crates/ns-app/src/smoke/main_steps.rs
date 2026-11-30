//! The smoke run's main steps (0–52), in the order they run.

use serde_json::{json, Value};

use super::{call, fixture, media_fixture, probe, probe_tab, probe_until, probe_value, reading_probe, schedule, serve_icon, serve_page, serve_update_feed, shot, wait_for, Smoke, WEB_PAGE};
use crate::{
    app::{post, App, TabOpts, Target},
    event::UserEvent,
    handlers,
    ipc::{Call, Kind, ViewKey},
};

/// Steps 0–52: boot, tabs and their rows, menus and panels, themes,
/// reading, glance, focus mode, import, history, downloads, compact mode
/// and extensions.
pub(super) fn step(app: &mut App, target: &Target, smoke: &mut Smoke, w: u32, n: usize) -> Option<i32> {
    match n {
        0 => {
            println!("smoke: chrome booted");
            let ready = app.windows.get(&w).map(|x| x.chrome_ready).unwrap_or(false);
            smoke.check("chrome page loaded", ready, "no load event");
            let tabs = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("first window opens with one tab", tabs == 1, format!("{tabs} tabs"));
            probe(app, w, "bridges", "['tab','tabsUI','profiles','northstarSettings','windowControls'].filter(k => typeof window[k] !== 'object')");
            probe(app, w, "rows", "document.querySelectorAll('#tabs-container .tab, .tab-item, [data-tab-index], [data-index]').length");
            schedule(app, 1, 800);
        }
        1 => {
            shot(app, w, "1-boot-newtab");
            let missing = probe_value(smoke, "bridges").cloned().unwrap_or(json!("no reply"));
            smoke.check("preload bridges exposed to the chrome", missing == json!([]), missing);
            let a = call(app, target, w, "tab:openAt", vec![json!("northstar://history"), Value::Null, Value::Null, json!(true)]);
            let b = call(app, target, w, "tab:openAt", vec![json!("northstar://app/renderer/StyleGuide/index.html"), Value::Null, Value::Null, json!(true)]);
            smoke.check("tabs open through tab:openAt", a.is_u64() && b.is_u64(), format!("{a} {b}"));
            let blocked = app.state.resolve_input("javascript:alert(1)");
            smoke.check("unsafe schemes never navigate", !blocked.starts_with("javascript:"), blocked);
            schedule(app, 2, 2500);
        }
        2 => {
            let win = app.windows.get(&w)?;
            let n = win.tabs.len();
            smoke.check("three tabs exist", n == 3, n);
            let active = win.active.and_then(|a| win.tabs.get(&a));
            let title = active.map(|t| t.title.clone()).unwrap_or_default();
            smoke.check("page title reaches the tab", title == "Northstar Style Guide", format!("{title:?}"));
            let hist = win.tabs.values().any(|t| t.url == "history");
            smoke.check("internal page keeps its token", hist, "no history tab");
            probe(app, w, "rows", "document.querySelectorAll('[data-index], [data-tab-index]').length");
            probe(app, w, "active-title", "(document.querySelector('.tab.active, .tab-item.active, [data-index].active') || {}).textContent || ''");
            schedule(app, 3, 700);
        }
        3 => {
            shot(app, w, "2-styleguide-tab");
            let rows = probe_value(smoke, "rows").and_then(Value::as_u64).unwrap_or(0);
            smoke.check("chrome draws a row per tab", rows >= 3, rows);
            let t = probe_value(smoke, "active-title").cloned().unwrap_or_default();
            smoke.check("chrome shows the active tab's title", t.as_str().map(|s| s.contains("Style Guide")).unwrap_or(false), t);
            let active = app.windows.get(&w).and_then(|x| x.active)?;
            call(app, target, w, "removeTab", vec![json!(active)]);
            let n = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("closing a tab removes it", n == 2, n);
            call(app, target, w, "tab:reopenClosed", vec![]);
            let n = app.windows.get(&w).map(|x| x.tabs.len()).unwrap_or(0);
            smoke.check("reopen closed tab", n == 3, n);
            call(app, target, w, "open", vec![json!({"left": 1200, "right": 1230, "top": 10, "bottom": 40})]);
            schedule(app, 4, 1500);
        }
        4 => {
            shot(app, w, "3-app-menu");
            smoke.check("app menu overlay opens", app.overlay_visible(w, "menu"), "hidden");
            let popups = app.windows.get(&w).map(|x| crate::platform::capture::visible_popups(x.window.hwnd()).len()).unwrap_or(0);
            smoke.check("the menu is a popup window of its own", popups >= 1, popups);
            let loaded = app.windows.get(&w).and_then(|x| x.overlays.get("menu")).map(|o| o.loaded).unwrap_or(false);
            smoke.check("app menu page loaded", loaded, "not loaded");
            call(app, target, w, "window-click", vec![json!({"x": 10, "y": 300})]);
            smoke.check("click-away dismisses the menu", !app.overlay_visible(w, "menu"), "still visible");
            let before = app.windows.get(&w).and_then(|x| x.active);
            handlers::run_action(app, target, w, "next-tab");
            let after = app.windows.get(&w).and_then(|x| x.active);
            smoke.check("Ctrl+Tab moves to another tab", before != after, format!("{before:?}"));
            app.create_tab(w, "settings/about", TabOpts { active: true, ..Default::default() });
            call(app, target, w, "ctxmenu:open", vec![json!({"kind": "menu", "x": 120, "y": 200, "rows": [{"label": "Rename"}, {"label": "Duplicate"}, {"sep": true}, {"label": "Close"}]})]);
            // Checked as it opens: anything that takes focus from the window
            // later (another program, under load) rightly dismisses it.
            smoke.check("context menu overlay opens", app.overlay_visible(w, "ctxmenu"), "hidden");
            wait_for(app, smoke, 5, 10_000, move |app, _| app.windows.get(&w).and_then(|x| x.overlays.get("ctxmenu")).is_some_and(|o| o.loaded));
        }
        5 => {
            shot(app, w, "4-context-menu-over-settings");
            call(app, target, w, "ctxmenu:dismiss", vec![]);
            smoke.check("context menu closes on dismiss", !app.overlay_visible(w, "ctxmenu"), "still visible");
            let settings = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).map(|t| (t.url.clone(), t.preload));
            smoke.check(
                "settings opens with its privileged preload",
                settings == Some(("settings/about".into(), "settings-preload.js")),
                format!("{settings:?}"),
            );
            // A tracker request from a tab must be stopped by the shield.
            smoke.blocked_before = app.state.shield.stats().blocked;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("new Image().src = 'https://www.google-analytics.com/collect?v=1&smoke=1';");
            }
            schedule(app, 6, 1500);
        }
        6 => {
            let blocked = app.state.shield.stats().blocked;
            smoke.check("tracker requests are blocked", blocked > smoke.blocked_before, format!("{} â†’ {blocked}", smoke.blocked_before));
            // Theme switch: every surface repaints (looks area).
            call(app, target, w, "settings-set", vec![json!("theme"), json!("fog")]);
            schedule(app, 7, 1500);
        }
        7 => {
            shot(app, w, "5-fog-light-theme");
            probe(app, w, "theme", "document.documentElement.getAttribute('data-theme')");
            schedule(app, 8, 600);
        }
        8 => {
            let t = probe_value(smoke, "theme").cloned().unwrap_or_default();
            smoke.check("theme switch repaints the chrome", t == json!("fog"), t);
            // Reader view on a local article (no network needed).
            let a = app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() })?;
            wait_for(app, smoke, 9, 15_000, move |app, _| reading_probe(app, w, a));
        }
        9 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            smoke.check("an article page offers reader view", reading_probe(app, w, a), "not readerable");
            call(app, target, w, "reader-toggle", vec![json!(a)]);
            wait_for(app, smoke, 10, 15_000, move |app, _| {
                let t = app.windows.get(&w).and_then(|x| x.tabs.get(&a));
                t.is_some_and(|t| t.title == "Field Notes on Quiet Software" && t.view.as_ref().and_then(|v| v.url().ok()).is_some_and(|u| u.contains("/renderer/Reader/")))
            });
        }
        10 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let t = app.windows.get(&w).and_then(|x| x.tabs.get(&a))?;
            let live = t.view.as_ref().and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("reader view loads in the tab", live.contains("/renderer/Reader/"), &live);
            smoke.check("the tab keeps the article's URL", t.url == fixture(), &t.url);
            smoke.check("the tab takes the article's title", t.title == "Field Notes on Quiet Software", format!("{:?}", t.title));
            let ask = move |app: &App| probe_tab(app, w, a, "reader-paras", "document.querySelectorAll('#rd-article p').length");
            probe_until(app, smoke, 11, 10_000, "reader-paras", ask, |v| v.as_u64().is_some_and(|n| n >= 5));
        }
        11 => {
            shot(app, w, "6-reader-view");
            let n = probe_value(smoke, "reader-paras").and_then(Value::as_u64).unwrap_or(0);
            smoke.check("reader view shows the article text", n >= 5, n);
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            call(app, target, w, "reader-toggle", vec![json!(a)]);
            wait_for(app, smoke, 12, 15_000, move |app, _| {
                app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).is_some_and(|u| u == fixture())
            });
        }
        12 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let live = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("leaving reader view restores the page", live == fixture(), &live);
            // Glance: preview the article over a fresh new-tab page.
            app.create_tab(w, "home", TabOpts { active: true, ..Default::default() });
            call(app, target, w, "glance:open", vec![json!(fixture())]);
            smoke.blurs_at = smoke.blurs;
            wait_for(app, smoke, 13, 10_000, move |app, _| app.windows.get(&w).and_then(|x| x.overlays.get("glance")).is_some_and(|o| o.loaded));
        }
        13 => {
            shot(app, w, "7-glance");
            let shown = |n: &str| app.overlay_visible(w, n);
            let all = shown("glance") && shown("glance-backdrop") && shown("glance-bar");
            // Losing the window's focus closes a glance, as it should.
            let blurred = smoke.blurs > smoke.blurs_at;
            smoke.check(
                "glance opens with backdrop and header, and stays open",
                all || blurred,
                format!("{} {} {}", shown("glance"), shown("glance-backdrop"), shown("glance-bar")),
            );
            if !all {
                println!("  the window lost the focus: the glance is opened again");
                call(app, target, w, "glance:open", vec![json!(fixture())]);
            }
            let from_bar = Call { from: ViewKey::Overlay(w, "glance-bar".into()), kind: Kind::Send, channel: "glance:bar-promote".into(), args: vec![], trusted: true };
            handlers::route(app, target, &from_bar).ok();
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check("expanding a glance loads it into the tab", url == fixture() && !crate::features::reading::is_glancing(app, w), &url);
            call(app, target, w, "glance:open", vec![json!(fixture())]);
            call(app, target, w, "window-click", vec![json!({"x": 10, "y": 300})]);
            smoke.check("a click away closes the glance", !crate::features::reading::is_glancing(app, w) && !app.overlay_visible(w, "glance-backdrop"), "still open");
            call(app, target, w, "glance:open", vec![json!(fixture())]);
            post(&app.proxy, UserEvent::Shortcut(ViewKey::Overlay(w, "glance".into()), crate::event::Chord { ctrl: false, shift: false, alt: false, vk: 0x1B }));
            schedule(app, 14, 600);
        }
        14 => {
            smoke.check("Esc closes the glance", !crate::features::reading::is_glancing(app, w), "still open");
            // Focus mode greys the page out and reports itself to the chrome.
            let on = call(app, target, w, "focus-mode-toggle", vec![]);
            smoke.check("focus mode turns on", on == json!(true) && call(app, target, w, "focus-mode-get", vec![]) == json!(true), on);
            schedule(app, 15, 800);
        }
        15 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            probe_tab(app, w, a, "filter", "getComputedStyle(document.documentElement).filter");
            schedule(app, 16, 600);
        }
        16 => {
            shot(app, w, "8-focus-mode");
            let f = probe_value(smoke, "filter").cloned().unwrap_or_default();
            smoke.check("focus mode greys the page", f.as_str().map(|s| s.contains("grayscale")).unwrap_or(false), &f);
            call(app, target, w, "focus-mode-toggle", vec![]);
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            probe_tab(app, w, a, "filter-off", "getComputedStyle(document.documentElement).filter");
            schedule(app, 17, 600);
        }
        17 => {
            let f = probe_value(smoke, "filter-off").cloned().unwrap_or_default();
            smoke.check("leaving focus mode restores colour", f == json!("none"), &f);
            // Mini player: a muted tab plays a tone, then we walk away from it.
            smoke.media_from = app.windows.get(&w).and_then(|x| x.active);
            app.create_tab(w, &media_fixture(), TabOpts { active: true, ..Default::default() });
            schedule(app, 18, 1500);
        }
        18 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            if let Some(t) = app.windows.get_mut(&w).and_then(|x| x.tabs.get_mut(&a)) {
                t.muted = true;
                if let Some(v) = &t.view {
                    crate::surface::set_muted(v, true);
                    crate::surface::eval_with_gesture(v, "window.startTone()");
                }
            }
            schedule(app, 19, 1500);
        }
        19 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let audible = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.audible).unwrap_or(false);
            smoke.check("a playing tab reports audio (muted)", audible, "not playing");
            smoke.media_tab = Some(a);
            let back = smoke.media_from?;
            call(app, target, w, "switchTab", vec![json!(back)]);
            schedule(app, 20, 2000);
        }
        20 => {
            shot(app, w, "9-mini-player");
            let media = smoke.media_tab?;
            smoke.check(
                "walking away from a playing tab shows the mini player",
                app.overlay_visible(w, "miniplayer") && crate::features::mini::bound_tab(app, w) == Some(media),
                format!("{:?}", crate::features::mini::bound_tab(app, w)),
            );
            let from_panel = Call { from: ViewKey::Overlay(w, "miniplayer".into()), kind: Kind::Invoke, channel: "mp-action".into(), args: vec![json!("goto")], trusted: true };
            handlers::route(app, target, &from_panel).ok();
            let active = app.windows.get(&w).and_then(|x| x.active);
            smoke.check("the mini player's go-to returns to the media tab", active == Some(media) && !app.overlay_visible(w, "miniplayer"), format!("{active:?}"));
            call(app, target, w, "removeTab", vec![json!(media)]);
            // Import from another browser, against a stand-in Edge profile
            // (never the machine's real browsers).
            let root = app.state.data_dir.join("import-fixture");
            let prof = root.join("local").join("Microsoft").join("Edge").join("User Data").join("Default");
            let _ = std::fs::create_dir_all(&prof);
            let _ = std::fs::write(
                prof.join("Bookmarks"),
                r#"{"roots":{"bookmark_bar":{"children":[{"type":"url","name":"Smoke One","url":"https://one.example/"},{"type":"folder","name":"Reading","children":[{"type":"url","name":"Smoke Two","url":"https://two.example/"}]}]},"other":{"children":[]}}}"#,
            );
            std::env::set_var("NORTHSTAR_IMPORT_ROOT", &root);
            let list = call(app, target, w, "import-wizard:sources", vec![]);
            let first = list.get(0).cloned().unwrap_or_default();
            smoke.check(
                "import finds the other browser, without paths",
                list.as_array().map(|a| a.len()) == Some(1) && first["browser"] == "Microsoft Edge" && first["bookmarks"] == 2 && !list.to_string().contains("User Data"),
                &list,
            );
            let r = call(app, target, w, "import-wizard:run", vec![first["id"].clone(), json!(["bookmarks"])]);
            let all = call(app, target, w, "bookmarks-get", vec![]);
            let folder = all.as_array().map(|a| a.iter().any(|b| b["title"] == "Imported from Microsoft Edge")).unwrap_or(false);
            smoke.check("import brings the bookmarks over in their own folder", r["ok"] == true && r["bookmarks"] == 2 && folder, &r);
            app.create_tab(w, "settings/import", TabOpts { active: true, ..Default::default() });
            schedule(app, 21, 3000);
        }
        21 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            probe_tab(app, w, a, "import-page", "(document.getElementById('imp-trigger').click(), document.getElementById('imp-list').textContent.includes('Microsoft Edge'))");
            schedule(app, 22, 700);
        }
        22 => {
            shot(app, w, "10-import");
            let v = probe_value(smoke, "import-page").cloned().unwrap_or_default();
            smoke.check("Settings > Import lists the browser", v == json!(true), &v);
            // Updates, rehearsed against a local release feed and a stand-in
            // install folder (never this build's own files).
            let fake = app.state.data_dir.join("fake-install");
            let _ = std::fs::create_dir_all(fake.join("resources"));
            let _ = std::fs::write(fake.join("northstar.exe"), b"old build");
            let feed = serve_update_feed();
            std::env::set_var("NORTHSTAR_UPDATE_FEED", &feed);
            std::env::set_var("NORTHSTAR_UPDATE_DIR", &fake);
            let s = call(app, target, w, "app:check-update", vec![]);
            smoke.check("an update check starts", s["status"] == "checking" && s["canInstall"] == true, &s);
            schedule(app, 23, 4000);
        }
        23 => {
            let s = call(app, target, w, "app:update-state", vec![]);
            smoke.check("a newer build downloads, verifies and waits for relaunch", s["status"] == "ready" && s["latest"] == "99.0.0", &s);
            let fake = app.state.data_dir.join("fake-install");
            let staged = fake.join(".update").join("99.0.0");
            let applied = crate::features::update::apply(&staged, &fake).is_ok()
                && std::fs::read(fake.join("northstar.exe")).ok().as_deref() == Some(&b"new build"[..])
                && std::fs::read(fake.join("locales").join("en-US.pak")).ok().as_deref() == Some(&b"new locale"[..]);
            smoke.check("installing swaps the new build in", applied, staged.display());
            // Back/forward history: two pages in one tab, then Back.
            app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() });
            schedule(app, 24, 1500);
        }
        24 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            app.load_in_tab(w, a, &media_fixture());
            schedule(app, 25, 1500);
        }
        25 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let can = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.can_back).unwrap_or(false);
            smoke.check("a second page offers Back", can, "no Back");
            call(app, target, w, "goBack", vec![json!(a)]);
            schedule(app, 26, 1500);
        }
        26 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let (url, fwd) = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| (t.url.clone(), t.can_forward)).unwrap_or_default();
            smoke.check("Back returns to the first page and offers Forward", url == fixture() && fwd, format!("{url} fwd={fwd}"));
            let saved = crate::features::nav::saved(app, w, a);
            smoke.check(
                "the session keeps the tab's history",
                saved.as_ref().map(|(e, i)| e.len() == 2 && *i == 0 && e[1].0 == media_fixture()).unwrap_or(false),
                format!("{saved:?}"),
            );
            // A restored tab: only its current page is loaded, yet Back works.
            let n = app.create_tab(w, &media_fixture(), TabOpts { active: true, ..Default::default() })?;
            crate::features::nav::restore(app, w, n, &[(fixture(), None), (media_fixture(), None)], 1);
            smoke.media_tab = Some(n);
            schedule(app, 27, 1500);
        }
        27 => {
            let n = smoke.media_tab?;
            let can = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).map(|t| t.can_back).unwrap_or(false);
            smoke.check("a restored tab offers Back to pages from before the restart", can, "no Back");
            call(app, target, w, "goBack", vec![json!(n)]);
            schedule(app, 28, 1500);
        }
        28 => {
            let n = smoke.media_tab?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check("Back from a restored tab loads the earlier page", url == fixture(), &url);
            // An Essential stays on its site: an off-site link opens as a glance.
            let page = serve_page(WEB_PAGE);
            call(app, target, w, "essentials:add", vec![json!(page), json!("Smoke site")]);
            call(app, target, w, "essentials:open", vec![json!(page)]);
            smoke.web_page = Some(page);
            schedule(app, 29, 2000);
        }
        29 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()) {
                crate::surface::eval_with_gesture(v, "document.getElementById('away').click()");
            }
            smoke.media_from = Some(a);
            schedule(app, 30, 1500);
        }
        30 => {
            let a = smoke.media_from?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.url.clone()).unwrap_or_default();
            let glance = app.windows.get(&w).and_then(|x| x.overlays.get("glance")).map(|o| o.state["url"].clone()).unwrap_or_default();
            smoke.check(
                "an Essential's off-site link opens as a glance, the tab stays put",
                Some(&url) == smoke.web_page.as_ref() && glance == json!("https://example.invalid/away"),
                format!("tab {url}, glance {glance}"),
            );
            crate::features::reading::close_glance(app, w);
            // Save as: the download waits for a location and goes there.
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            crate::features::panels::prompt_next_download(w, a);
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()) {
                crate::surface::eval_with_gesture(v, "(() => { const l = document.createElement('a'); l.href = location.href; l.download = 'article.html'; document.body.append(l); l.click(); })()");
            }
            schedule(app, 31, 2500);
        }
        31 => {
            let saved = app.state.data_dir.join("saved-as.html");
            let ok = std::fs::read_to_string(&saved).map(|s| s.contains("Smoke site page")).unwrap_or(false);
            smoke.check("Save as puts the download where the dialog said", ok, saved.display());
            // The Back/Forward long-press list.
            app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() });
            schedule(app, 32, 1500);
        }
        32 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            app.load_in_tab(w, a, &media_fixture());
            schedule(app, 33, 1500);
        }
        33 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let shown = call(app, target, w, "show-nav-history-menu", vec![json!(a), json!(90), json!(60)]);
            let rows = app.windows.get(&w).and_then(|x| x.overlays.get("ctxmenu")).map(|o| o.state["rows"].clone()).unwrap_or_default();
            smoke.check(
                "the Back list shows the tab's pages, newest first, current checked",
                shown == json!(true) && rows[0]["checked"] == true && rows[1]["label"] == "Field Notes on Quiet Software",
                &rows,
            );
            schedule(app, 34, 900);
        }
        34 => {
            shot(app, w, "11-back-list");
            let pick = Call { from: ViewKey::Overlay(w, "ctxmenu".into()), kind: Kind::Invoke, channel: "ctxmenu:pick".into(), args: vec![json!([1])], trusted: true };
            handlers::route(app, target, &pick).ok();
            // Until the tab is there (a fixed wait flaked under load).
            wait_for(app, smoke, 35, 8000, move |app, _| app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).is_some_and(|t| t.url == fixture()));
        }
        35 => {
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check("picking an entry from the Back list goes there", url == fixture() && !app.overlay_visible(w, "ctxmenu"), &url);
            let tail = call(app, target, w, "app:log-tail", vec![]);
            // A favicon the first ask has to fetch still comes back on that ask.
            let icon = serve_icon();
            if let Some(win) = app.windows.get(&w) {
                let js = format!(
                    "window.__nsBridge.ipcRenderer.invoke('favicon-fetch', {}).then(v => window.__nsBridge.ipcRenderer.send('__ns:smoke', 'favicon', String(v).slice(0, 22)));",
                    serde_json::to_string(&icon).unwrap()
                );
                let _ = win.chrome.evaluate_script(&js);
            }
            smoke.check(
                "Settings shows the app's log",
                tail.as_str().map(|t| t.contains("[northstar] profile:") && t.contains("update:")).unwrap_or(false),
                tail.as_str().map(|t| t.lines().last().unwrap_or("").to_string()).unwrap_or_default(),
            );
            schedule(app, 36, 2500);
        }
        36 => {
            let v = probe_value(smoke, "favicon").cloned().unwrap_or_default();
            smoke.check("a favicon that has to be fetched answers the first ask", v == json!("data:image/png;base64,"), &v);
            // Compact mode's edge peek: the docked layout for a moment.
            call(app, target, w, "sidebar:toggleCompact", vec![]);
            let compact_x = app.windows.get(&w).map(|x| x.page_bounds().x).unwrap_or(0.0);
            let tokens = json!({"open": {"ms": 120, "ease": "cubic-bezier(0.2, 0, 0, 1)"}, "close": {"ms": 120, "ease": "cubic-bezier(0.3, 0, 1, 1)"}});
            let on = call(app, target, w, "sidebar:peek", vec![tokens]);
            let (peek_x, side) = app.windows.get(&w).map(|x| (x.page_bounds().x, x.layout.sidebar_width)).unwrap_or_default();
            smoke.check(
                "the edge peek docks the sidebar without leaving compact mode",
                on == json!(true) && peek_x == side && compact_x < side && app.windows.get(&w).map(|x| x.layout.compact).unwrap_or(false),
                format!("on={on} x {compact_x} -> {peek_x}"),
            );
            probe(app, w, "peek-attr", "document.documentElement.dataset.peek || ''");
            schedule(app, 37, 150);
        }
        37 => {
            let v = probe_value(smoke, "peek-attr").cloned().unwrap_or_default();
            smoke.check("the chrome draws the peek", v == json!("on"), &v);
            // The pointer is not over the sidebar (or the window is in the
            // background): the peek puts itself away.
            schedule(app, 38, 1200);
        }
        38 => {
            let open = crate::features::peek::is_open(app, w);
            let x = app.windows.get(&w).map(|x| x.page_bounds().x).unwrap_or(0.0);
            smoke.check("the peek goes when the pointer is elsewhere", !open && x < 20.0, format!("open={open} x={x}"));
            call(app, target, w, "sidebar:toggleCompact", vec![]);
            // Open in container: its own cookie jar.
            let n = call(app, target, w, "tab:openInContainer", vec![Value::Null, json!(smoke.web_page.clone().unwrap_or_default())]);
            let n = n.as_u64().map(|n| n as u32);
            let t = n.and_then(|n| app.windows.get(&w).and_then(|x| x.tabs.get(&n)));
            let (container, profile) = t.map(|t| (t.container.clone(), t.profile.clone())).unwrap_or_default();
            smoke.check(
                "open in container gives the tab its container's jar",
                container.is_some() && profile == container.as_deref().map(crate::features::session::container_profile),
                format!("{container:?} {profile:?}"),
            );
            smoke.media_tab = n;
            schedule(app, 39, 2000);
        }
        39 => {
            let n = smoke.media_tab?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("document.cookie = 'nsjar=container; path=/; max-age=600'");
            }
            probe_tab(app, w, n, "jar-container", "document.cookie");
            let page = smoke.web_page.clone().unwrap_or_default();
            let d = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() })?;
            smoke.media_from = Some(d);
            schedule(app, 40, 2000);
        }
        40 => {
            let d = smoke.media_from?;
            probe_tab(app, w, d, "jar-default", "document.cookie");
            schedule(app, 41, 700);
        }
        41 => {
            let c = probe_value(smoke, "jar-container").and_then(Value::as_str).unwrap_or("").to_string();
            let d = probe_value(smoke, "jar-default").and_then(Value::as_str).map(String::from);
            smoke.check(
                "a container's cookies stay out of other tabs",
                c.contains("nsjar=container") && d.as_deref().is_some_and(|d| !d.contains("nsjar")),
                format!("container {c:?}, default {d:?}"),
            );
            // The sidebar drag: with no button held it ends on its first tick,
            // saving the width and bringing the page back.
            call(app, target, w, "sidebar:resize-start", vec![]);
            smoke.check("a sidebar drag starts from the chrome", crate::features::resize::is_dragging(app, w), "not dragging");
            // Its ticks come from a thread: late ones on a busy machine.
            wait_for(app, smoke, 42, 10_000, move |app, _| !crate::features::resize::is_dragging(app, w));
        }
        42 => {
            let saved = app.state.get("sidebarWidth");
            smoke.check("a released drag ends and keeps the width", !crate::features::resize::is_dragging(app, w) && saved.is_number(), &saved);
            // A web page may not navigate itself onto an internal page.
            let page = serve_page(
                "<!doctype html><title>Plain page</title><script>setTimeout(() => { location.href = 'northstar://app/renderer/Settings/index.html'; }, 300);</script>",
            );
            smoke.media_from = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() });
            schedule(app, 43, 2500);
        }
        43 => {
            let a = smoke.media_from?;
            let live = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("a web page cannot navigate itself onto an internal page", live.starts_with("http://127.0.0.1"), &live);
            // The browser itself may still open one in that tab.
            app.load_in_tab(w, a, "history");
            schedule(app, 44, 2000);
        }
        44 => {
            let a = smoke.media_from?;
            let live = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).and_then(|t| t.view.as_ref()).and_then(|v| v.url().ok()).unwrap_or_default();
            smoke.check("the browser's own load of an internal page still goes", live.contains("/renderer/History/"), &live);
            // Internal pages live on the browser's own profile; leaving one for
            // the web moves the tab to a view on the space's profile.
            let n = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            let ui = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).map(|t| t.ui).unwrap_or(false);
            smoke.check("the new-tab page is on the browser's own profile", ui, "not on the UI profile");
            smoke.media_tab = Some(n);
            schedule(app, 45, 1500);
        }
        45 => {
            let n = smoke.media_tab?;
            let page = smoke.web_page.clone().unwrap_or_default();
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script(&format!("location.href = {}", serde_json::to_string(&page).unwrap()));
            }
            schedule(app, 46, 2000);
        }
        46 => {
            let n = smoke.media_tab?;
            let page = smoke.web_page.clone().unwrap_or_default();
            let (url, ui) = app.windows.get(&w).and_then(|x| x.tabs.get(&n)).map(|t| (t.url.clone(), t.ui)).unwrap_or_default();
            smoke.check("leaving the new-tab page for a site moves the tab to a web view", url == page && !ui, format!("{url} ui={ui}"));
            // Extensions: a content script on <all_urls> runs on web pages and
            // never on the browser's own pages.
            let ext = app.state.data_dir.join("smoke-ext");
            let _ = std::fs::create_dir_all(&ext);
            let _ = std::fs::write(
                ext.join("manifest.json"),
                r#"{"manifest_version": 3, "name": "Smoke Marker", "version": "1.0", "description": "Marks pages it runs on.", "content_scripts": [{"matches": ["<all_urls>"], "js": ["cs.js"], "run_at": "document_end"}]}"#,
            );
            let _ = std::fs::write(ext.join("cs.js"), "document.documentElement.dataset.nsext = '1';");
            let t = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() })?;
            smoke.media_from = Some(t);
            schedule(app, 47, 2500);
        }
        47 => {
            let r = call(app, target, w, "extensions-add", vec![json!("unpacked")]);
            let listed = call(app, target, w, "extensions-list", vec![]);
            smoke.check(
                "an unpacked extension installs and is listed",
                r["ok"] == true && listed.as_array().is_some_and(|a| a.iter().any(|e| e["name"] == "Smoke Marker")),
                &r,
            );
            schedule(app, 48, 2500);
        }
        48 => {
            // The engine has the extension by now (adding is asynchronous): a
            // reload loads the page with it in place.
            let t = smoke.media_from?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|x| x.view.as_ref()) {
                let _ = v.reload();
            }
            schedule(app, 51, 2500);
        }
        51 => {
            let t = smoke.media_from?;
            probe_tab(app, w, t, "ext-web", "document.documentElement.dataset.nsext || ''");
            let seed = app.state.data_dir.join("smoke-seed-ext");
            let id = crate::features::extensions::unpacked_id_pub(&seed.to_string_lossy());
            let url = format!("chrome-extension://{id}/popup.html");
            let n = app.create_tab(w, "about:blank", TabOpts { active: false, ..Default::default() });
            if let Some(v) = n.and_then(|n| app.windows.get(&w).and_then(|x| x.tabs.get(&n)).and_then(|t| t.view.as_ref())) {
                let _ = v.load_url(&url);
            }
            smoke.popup_tab = n;
            let n = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            smoke.media_tab = Some(n);
            schedule(app, 49, 2000);
        }
        49 => {
            let n = smoke.media_tab?;
            probe_tab(app, w, n, "ext-ui", "document.documentElement.dataset.nsext || ''");
            schedule(app, 50, 700);
        }
        50 => {
            // An extension's own page (its action popup) runs with the extension APIs.
            let popup = smoke.popup_tab.and_then(|n| app.windows.get(&w).and_then(|x| x.tabs.get(&n))).map(|t| t.title.clone()).unwrap_or_default();
            smoke.check("an extension's popup page runs with its APIs", popup.starts_with("popup:") && popup.ends_with(":object:object:object"), &popup);
            shot(app, w, "12-extension-isolation");
            // The seeded extension (seed_profile) loaded with the engine.
            let web = probe_value(smoke, "ext-web").cloned().unwrap_or_default();
            let ui = probe_value(smoke, "ext-ui").cloned().unwrap_or_default();
            smoke.check("an extension's content script runs on web pages", web == json!("1"), &web);
            smoke.check("and never on the browser's own pages", ui == json!(""), &ui);
            // One installed now loads from the next launch on.
            let listed = call(app, target, w, "extensions-list", vec![]);
            let marker = listed.as_array().and_then(|a| a.iter().find(|e| e["name"] == "Smoke Marker")).cloned().unwrap_or_default();
            let id = marker["id"].as_str().unwrap_or("").to_string();
            smoke.check("the engine's id is recorded", id.len() == 32, &id);
            let path = app.state.data_dir.join("smoke-ext").to_string_lossy().into_owned();
            let loads = |app: &App| {
                crate::features::extensions::startup_switches(&app.state.data_dir)
                    .iter()
                    .any(|(k, v)| k == "load-extension" && v.as_deref().is_some_and(|v| v.split(',').any(|p| p == path)))
            };
            smoke.check("an installed extension loads from the next launch", loads(app), "not in the engine's switches");
            call(app, target, w, "extensions-remove", vec![json!(id)]);
            let after = call(app, target, w, "extensions-list", vec![]);
            let gone = after.as_array().map(|a| !a.iter().any(|e| e["name"] == "Smoke Marker")).unwrap_or(false);
            smoke.check("removing an extension takes it off the list", gone, &after);
            smoke.check("a removed extension is not loaded on the next launch", !loads(app), "still in the engine's switches");
            if let Some(win) = app.windows.get(&w) {
                let _ = win.chrome.evaluate_script("setTimeout(() => window.__nsBridge.ipcRenderer.send('__ns:smoke', 'ext-notice', document.getElementById('notice-bar')?.classList.contains('hidden') ? '' : (document.getElementById('notice-text')?.textContent || '')), 300);");
            }
            // The toolbar: the seeded extension's action, and its popup.
            let state = call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.getState")]);
            let seed = state["actions"].as_array().and_then(|a| a.iter().find(|x| x["title"] == "Seed")).cloned().unwrap_or_default();
            smoke.check("the toolbar lists an extension's action", seed["popup"] == "popup.html" && seed["id"].as_str().is_some_and(|s| s.len() == 32), &state);
            let id = seed["id"].as_str().unwrap_or("").to_string();
            let anchor = json!({"x": 1100, "y": 10, "width": 28, "height": 28});
            let opened = call(app, target, w, "crx-msg-remote", vec![json!("_self"), json!("browserAction.activate"), json!({"extensionId": id, "anchorRect": anchor})]);
            smoke.check("clicking an action opens its popup", opened == json!(true), &opened);
            // The popup takes its page's size once that page has laid out.
            wait_for(app, smoke, 52, 15_000, move |app, s| popup_fitted(app, w) && probe_value(s, "ext-notice").is_some());
        }
        52 => {
            let notice = probe_value(smoke, "ext-notice").cloned().unwrap_or_default();
            smoke.check("an extension change says it applies at the next start", notice.as_str().is_some_and(|s| s.contains("next time")), &notice);
            let popup = app.windows.get(&w).and_then(|x| x.overlays.get(crate::features::extensions::POPUP)).map(|o| (o.bounds.w, o.bounds.h, o.view.url().unwrap_or_default()));
            shot(app, w, "13-extension-popup");
            smoke.check("the popup is sized to its page", popup_fitted(app, w), format!("{popup:?}"));
            call(app, target, w, "extensions-close-action-popup", vec![]);
            let gone = app.windows.get(&w).is_some_and(|x| !x.overlays.contains_key(crate::features::extensions::POPUP));
            smoke.check("the popup closes", gone, "still open");
            let shown = call(app, target, w, "extensions-panel-toggle", vec![json!({"left": 1180, "right": 1210, "top": 10, "bottom": 40})]);
            smoke.check("the extensions panel opens", shown == json!(true) && app.overlay_visible(w, "extensions"), &shown);
            let id = call(app, target, w, "extensions-list", vec![])
                .as_array()
                .and_then(|a| a.iter().find(|e| e["name"] == "Smoke Seed").map(|e| e["id"].as_str().unwrap_or("").to_string()))
                .unwrap_or_default();
            call(app, target, w, "extensions-set-pinned", vec![json!(id), json!(false)]);
            let row = call(app, target, w, "extensions-list", vec![]).as_array().and_then(|a| a.iter().find(|e| e["id"] == json!(id)).cloned()).unwrap_or_default();
            smoke.check("unpinning an extension is remembered", row["pinned"] == json!(false) && app.state.get("extPinned")[&id] == json!(false), &row);
            call(app, target, w, "extensions-panel-close", vec![]);
            smoke.check("the extensions panel closes", !app.overlay_visible(w, "extensions"), "still open");
            schedule(app, 60, 100);
        }
        _ => return Some(1),
    }
    None
}

/// The extension popup is open at its page's size (the seed popup's body
/// is 220×90 plus the page's margins).
fn popup_fitted(app: &App, w: u32) -> bool {
    let popup = app.windows.get(&w).and_then(|x| x.overlays.get(crate::features::extensions::POPUP));
    popup.is_some_and(|o| {
        o.view.url().is_ok_and(|u| u.starts_with("chrome-extension://")) && (220.0..300.0).contains(&o.bounds.w) && (90.0..200.0).contains(&o.bounds.h)
    })
}
