//! Smoke steps 60–99: split view, the drop sheet, the side panel and tabs
//! moving between windows.

use serde_json::{json, Value};

use super::{call, fixture, from_overlay, probe_tab, probe_value, schedule, shot, view_rect, Smoke};
use crate::{
    app::{App, TabOpts, Target},
    handlers,
};

/// Split view, the drop sheet, the side panel and tabs moving between
/// windows (features/layout). Calls made here skip the loop's after-event
/// pass, so they run it themselves.
pub(super) fn step(app: &mut App, target: &Target, smoke: &mut Smoke, w: u32, n: usize) -> Option<i32> {
    use crate::features::{after_event, layout};
    match n {
        60 => {
            let page = smoke.web_page.clone().unwrap_or_default();
            let a = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() })?;
            let b = app.create_tab(w, &fixture(), TabOpts { active: true, ..Default::default() })?;
            call(app, target, w, "tab:split", vec![json!(a), json!("right")]);
            after_event(app);
            let pair = layout::split::is_split(app, w);
            smoke.check("tab:split pairs a tab with the active one, the active on the right", pair == Some((a, b)), format!("{pair:?}"));
            let (ra, rb) = (view_rect(app, w, a), view_rect(app, w, b));
            let page_w = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            smoke.check(
                "the two panes sit side by side, each half the card",
                ra.y == rb.y && ra.x + ra.w + layout::split::GAP == rb.x && (ra.w - rb.w).abs() <= 1.0 && ra.w + rb.w + layout::split::GAP == page_w,
                format!("{ra:?} {rb:?} card {page_w}"),
            );
            let shown = layout::split::CONTROLS.iter().all(|c| app.overlay_visible(w, c));
            smoke.check("the divider and both pane handles show", shown, "hidden");
            smoke.media_from = Some(a);
            smoke.media_tab = Some(b);
            schedule(app, 61, 2000);
        }
        61 => {
            probe_tab(app, w, smoke.media_from?, "pane-a", "innerWidth");
            probe_tab(app, w, smoke.media_tab?, "pane-b", "innerWidth");
            schedule(app, 62, 700);
        }
        62 => {
            shot(app, w, "13-split-light");
            let half = app.windows.get(&w).map(|x| (x.page_bounds().w - layout::split::GAP) / 2.0).unwrap_or(0.0);
            let pa = probe_value(smoke, "pane-a").and_then(Value::as_f64).unwrap_or(0.0);
            let pb = probe_value(smoke, "pane-b").and_then(Value::as_f64).unwrap_or(0.0);
            smoke.check("both pages render at half the card's width", (pa - half).abs() < 10.0 && (pb - half).abs() < 10.0, format!("{pa} {pb} (half {half})"));
            let (a, b) = (smoke.media_from?, smoke.media_tab?);
            from_overlay(app, target, w, "split-pane0", "split:move", vec![json!(0), json!("bottom")]);
            after_event(app);
            let (ra, rb) = (view_rect(app, w, a), view_rect(app, w, b));
            smoke.check(
                "a pane handle sends its pane to the bottom",
                layout::split::is_split(app, w) == Some((b, a)) && ra.x == rb.x && rb.y + rb.h + layout::split::GAP == ra.y,
                format!("{ra:?} {rb:?}"),
            );
            layout::split::set_ratio(app, w, 0.3);
            let card_h = app.windows.get(&w).map(|x| x.page_bounds().h).unwrap_or(0.0);
            let rb = view_rect(app, w, b);
            smoke.check("a new share resizes the panes", (rb.h - ((card_h - layout::split::GAP) * 0.3).round()).abs() < 1.0, format!("{} of {card_h}", rb.h));
            from_overlay(app, target, w, "split-divider", "split:resize-start", vec![]);
            smoke.check("a divider drag starts from the divider", layout::split::is_resizing(app, w), "not resizing");
            schedule(app, 63, 400);
        }
        63 => {
            smoke.check("a released divider drag ends", !layout::split::is_resizing(app, w), "still resizing");
            from_overlay(app, target, w, "split-pane1", "split:move", vec![json!(1), json!("right")]);
            call(app, target, w, "settings-set", vec![json!("theme"), json!("default")]);
            after_event(app);
            schedule(app, 64, 1500);
        }
        64 => {
            shot(app, w, "14-split-dark");
            handlers::run_action(app, target, w, "split");
            after_event(app);
            let full = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            smoke.check("Ctrl+Shift+E ends the split", layout::split::is_split(app, w).is_none() && view_rect(app, w, a).w == full, view_rect(app, w, a).w);
            handlers::run_action(app, target, w, "split");
            after_event(app);
            smoke.check("and splits again against the last tab", layout::split::is_split(app, w).is_some(), "no split");
            let c = app.create_tab(w, "home", TabOpts { active: true, ..Default::default() })?;
            after_event(app);
            let hidden = !layout::split::CONTROLS.iter().any(|n| app.overlay_visible(w, n));
            smoke.check("showing a tab outside the pair ends the split", layout::split::is_split(app, w).is_none() && hidden, "still split");
            // A tab dragged onto the left edge of the page card.
            call(app, target, w, "tab-drag-track", vec![json!(true), json!(c)]);
            smoke.check("a tab drag puts the drop sheet over the page", app.overlay_visible(w, layout::drag::SHEET) && layout::drag::is_tracking(app), "no sheet");
            from_overlay(app, target, w, layout::drag::SHEET, "split-drop:drop", vec![json!("left")]);
            after_event(app);
            let pair = layout::split::is_split(app, w);
            smoke.check(
                "dropping it on the left edge splits, the dragged tab on the left",
                pair.map(|p| p.0) == Some(c) && !app.overlay_visible(w, layout::drag::SHEET) && !layout::drag::is_tracking(app),
                format!("{pair:?}"),
            );
            call(app, target, w, "tab:closeSplit", vec![]);
            after_event(app);
            smoke.check("closing the split leaves one pane", layout::split::is_split(app, w).is_none(), "still split");
            schedule(app, 65, 800);
        }
        65 => {
            let listed = call(app, target, w, "extensions-list", vec![]);
            let id = listed.as_array().and_then(|a| a.iter().find(|e| e["name"] == "Smoke Seed")).and_then(|e| e["id"].as_str()).unwrap_or("").to_string();
            let behaviour = call(app, target, w, "side-panel-behavior-get", vec![]);
            // The seed has a popup too: a click opens that, not its side panel.
            smoke.check("an extension with a popup keeps the click for it", behaviour.as_array().is_some_and(|a| !a.contains(&json!(id))), &behaviour);
            let before = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            let r = call(app, target, w, "side-panel-open-for", vec![json!(id)]);
            let after = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            smoke.check(
                "the side panel opens and the page gives it room",
                r["ok"] == true && layout::side_panel::is_open(app, w) && before - after == 340.0,
                format!("{r} {before} -> {after}"),
            );
            schedule(app, 66, 2500);
        }
        66 => {
            let url = app.windows.get(&w).and_then(|x| x.overlays.get(layout::side_panel::PAGE)).and_then(|o| o.view.url().ok()).unwrap_or_default();
            smoke.check("the panel shows the extension's page", url.starts_with("chrome-extension://") && url.ends_with("/panel.html"), &url);
            let page = app.windows.get(&w).map(|x| x.page_bounds()).unwrap_or_default();
            let head = app.windows.get(&w).and_then(|x| x.overlays.get(layout::side_panel::HEADER)).and_then(|o| o.view.bounds().ok()).unwrap_or_default();
            smoke.check(
                "its header sits beside the page card",
                app.overlay_visible(w, layout::side_panel::HEADER) && head.x == page.x + page.w + 6.0 && head.y == page.y,
                format!("{head:?}"),
            );
            shot(app, w, "15-side-panel-dark");
            call(app, target, w, "settings-set", vec![json!("theme"), json!("fog")]);
            schedule(app, 67, 1500);
        }
        67 => {
            shot(app, w, "16-side-panel-light");
            let before = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            let closed = from_overlay(app, target, w, layout::side_panel::HEADER, "side-panel-close", vec![]);
            let after = app.windows.get(&w).map(|x| x.page_bounds().w).unwrap_or(0.0);
            smoke.check(
                "the header's close button gives the page its room back",
                closed == json!(true) && after - before == 340.0 && !app.overlay_visible(w, layout::side_panel::PAGE),
                format!("{before} -> {after}"),
            );
            let page = smoke.web_page.clone().unwrap_or_default();
            smoke.media_from = app.create_tab(w, &page, TabOpts { active: true, ..Default::default() });
            schedule(app, 68, 1500);
        }
        68 => {
            app.load_in_tab(w, smoke.media_from?, &fixture());
            schedule(app, 69, 1500);
        }
        69 => {
            let t = smoke.media_from?;
            if let Some(v) = app.windows.get(&w).and_then(|x| x.tabs.get(&t)).and_then(|t| t.view.as_ref()) {
                let _ = v.evaluate_script("window.__nsLive = 42;");
            }
            let id = call(app, target, w, "get-this-window-id", vec![]);
            smoke.check("the chrome learns its window id", id == json!(w), &id);
            let ok = call(app, target, w, "detach-to-new-window", vec![json!(t), json!(0), json!(0), json!(fixture())]);
            let gone = !app.windows.get(&w).map(|x| x.tabs.contains_key(&t)).unwrap_or(true);
            smoke.check("a tab detaches into a new window", ok == json!(true) && gone && app.windows.len() == 2, format!("{ok} gone={gone}"));
            schedule(app, 70, 3000);
        }
        70 => {
            let w2 = *app.windows.keys().find(|k| **k != w)?;
            let win = app.windows.get(&w2)?;
            let t2 = win.active?;
            let (url, back) = win.tabs.get(&t2).map(|t| (t.url.clone(), t.can_back)).unwrap_or_default();
            smoke.check(
                "the new window holds just that tab, with its history",
                win.tabs.len() == 1 && url == fixture() && back,
                format!("{} tabs, {url}, back={back}", win.tabs.len()),
            );
            probe_tab(app, w2, t2, "live", "window.__nsLive || 0");
            smoke.media_tab = Some(t2);
            schedule(app, 71, 700);
        }
        71 => {
            let w2 = *app.windows.keys().find(|k| **k != w)?;
            shot(app, w2, "17-detached");
            let v = probe_value(smoke, "live").cloned().unwrap_or_default();
            smoke.check("a detached tab keeps its live page", v == json!(42), &v);
            let ok = call(app, target, w, "move-tab-to-window", vec![json!(w2), json!(smoke.media_tab?), json!(w), json!(fixture())]);
            let a = app.windows.get(&w).and_then(|x| x.active)?;
            let url = app.windows.get(&w).and_then(|x| x.tabs.get(&a)).map(|t| t.url.clone()).unwrap_or_default();
            smoke.check(
                "moving its last tab back closes the other window",
                ok == json!(true) && app.windows.len() == 1 && url == fixture(),
                format!("{ok} {} windows, {url}", app.windows.len()),
            );
            probe_tab(app, w, a, "live-back", "window.__nsLive || 0");
            schedule(app, 72, 800);
        }
        72 => {
            let v = probe_value(smoke, "live-back").cloned().unwrap_or_default();
            smoke.check("and the page is still live after moving back", v == json!(42), &v);
            schedule(app, 100, 200);
        }
        _ => return Some(1),
    }
    None
}
