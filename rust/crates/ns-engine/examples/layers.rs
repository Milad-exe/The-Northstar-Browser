//! The view layers under churn: tabs come and go in the page layer while
//! panels are made over them. Every tab must stay alive until the shell
//! destroys it.
//!
//!   cargo run -p ns-engine --example layers

use std::{collections::BTreeSet, sync::Arc};

use ns_engine::{Event, Host, Placement, Rect, ViewId, ViewOpts, WinId};

fn page(text: &str) -> String {
    format!("data:text/html,<title>{text}</title><body style='background:%23234'>{text}</body>")
}

struct Check {
    win: Option<WinId>,
    tabs: Vec<ViewId>,
    destroyed: BTreeSet<u64>,
    closed_by_engine: Vec<u64>,
    step: u32,
}

fn tab(win: WinId, text: &str, visible: bool) -> ViewId {
    let v = ns_engine::create_view(win, ViewOpts { placement: Placement::Page, url: page(text), visible, ..Default::default() }).unwrap();
    ns_engine::set_bounds(v, Rect { x: 260.0, y: 60.0, w: 900.0, h: 600.0 });
    v
}

impl Host for Check {
    fn handle(&mut self, ev: Event) {
        match ev {
            Event::Ready => {
                let win = ns_engine::create_window(1200.0, 720.0, "layers");
                self.win = Some(win);
                ns_engine::create_view(win, ViewOpts { placement: Placement::Chrome, url: page("chrome"), ..Default::default() });
                for (i, t) in ["one", "two", "three"].iter().enumerate() {
                    self.tabs.push(tab(win, t, i == 2));
                }
                ns_engine::post_delayed(1500, || ns_engine::wake(Box::new(())));
            }
            Event::User(_) => {
                let win = self.win.unwrap();
                println!("    closed so far: {:?}", self.closed_by_engine);
                self.step += 1;
                match self.step {
                    1 => {
                        // Close the shown tab, show another, open a new one.
                        let gone = self.tabs.remove(2);
                        self.destroyed.insert(gone.0);
                        ns_engine::destroy_view(gone);
                        ns_engine::set_visible(self.tabs[1], true);
                        self.tabs.push(tab(win, "four", false));
                        println!("  step 1: closed a tab, made another");
                    }
                    2 => {
                        let p = ns_engine::create_view(win, ViewOpts { placement: Placement::Overlay, url: page("panel"), visible: true, ..Default::default() }).unwrap();
                        ns_engine::set_bounds(p, Rect { x: 900.0, y: 40.0, w: 260.0, h: 300.0 });
                        println!("  step 2: made a panel");
                    }
                    3 => {
                        ns_engine::set_visible(self.tabs[1], false);
                        ns_engine::set_visible(self.tabs[0], true);
                        println!("  step 3: switched tabs");
                    }
                    4 => {
                        // Views the shell talks to over DevTools (every one, for themes).
                        for t in &self.tabs {
                            ns_engine::devtools_method(*t, "Page.addScriptToEvaluateOnNewDocument", serde_json::json!({"source": "1"}), 0);
                        }
                        // Rebuild the shown tab in place: the new view first,
                        // then the old one goes (how the shell swaps a tab's view).
                        let new = tab(win, "rebuilt", true);
                        let old = std::mem::replace(&mut self.tabs[0], new);
                        self.destroyed.insert(old.0);
                        ns_engine::destroy_view(old);
                        println!("  step 4: rebuilt the shown tab");
                    }
                    5 => {
                        let new = tab(win, "rebuilt again", true);
                        ns_engine::load_url(new, "northstar://app/x.html");
                        let old = std::mem::replace(&mut self.tabs[0], new);
                        self.destroyed.insert(old.0);
                        ns_engine::destroy_view(old);
                        println!("  step 5: rebuilt it again");
                    }
                    _ => {
                        let ok = self.closed_by_engine.is_empty();
                        println!("  tabs the engine closed on its own: {:?} → {}", self.closed_by_engine, if ok { "ok" } else { "FAIL" });
                        ns_engine::close_window(win);
                        return;
                    }
                }
                ns_engine::post_delayed(1500, || ns_engine::wake(Box::new(())));
            }
            Event::Closed(v) => {
                if self.destroyed.contains(&v.0) {
                    println!("    closed {} (destroyed by the shell)", v.0);
                }
                if !self.destroyed.contains(&v.0) && self.win.is_some() && self.step < 6 {
                    self.closed_by_engine.push(v.0);
                }
            }
            Event::WindowCloseRequested(_) => ns_engine::quit(),
            _ => {}
        }
    }
}

fn main() {
    let assets: ns_engine::Assets = Arc::new(|_| None);
    let data = std::env::temp_dir().join(format!("ns-engine-layers-{}", std::process::id()));
    let code = ns_engine::run(ns_engine::Config::new(data.clone(), assets, String::new()), || {
        Box::new(Check { win: None, tabs: Vec::new(), destroyed: BTreeSet::new(), closed_by_engine: Vec::new(), step: 0 })
    });
    let _ = std::fs::remove_dir_all(&data);
    std::process::exit(code);
}
