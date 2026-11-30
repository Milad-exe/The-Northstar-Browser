//! "Save page as…" from the app menu (ipc/tabs.js `menu-save-page`).
//!
//! The dialog offers Electron's "Web page, complete" (the default: the HTML
//! plus a `<name>_files` folder of what it needs, so it opens offline) and
//! "Web page, single file" (MHTML, the DevTools protocol's
//! `Page.captureSnapshot`); the chosen file's extension says which (the
//! dialog does not report the chosen type, and switching type changes the
//! extension). The engine has no "complete" save, so it is built from the
//! DevTools protocol: the main frame's resources (`Page.getResourceTree`,
//! `Page.getResourceContent`) go into the folder, stylesheets' `url(…)`s
//! point at the saved copies, and the live document is written with its
//! references rewritten the same way and links made absolute. Frames keep
//! their online address.

use std::{
    cell::RefCell,
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    rc::Rc,
};

use base64::Engine as _;
use serde_json::json;

use crate::{
    app::{post, App},
    event::UserEvent,
    ipc::{Call, Reply},
    view::cdp_on,
};

pub fn route(app: &mut App, call: &Call) -> Option<Reply> {
    (call.channel == "menu-save-page").then(|| save(app, call.from.window()))
}

/// The suggested file stem: the page's host without `www.`.
fn stem(url: &str) -> String {
    let host = url::Url::parse(url).ok().and_then(|u| u.host_str().map(String::from)).unwrap_or_default();
    let host = host.trim_start_matches("www.");
    if host.is_empty() { "page" } else { host }.to_string()
}

/// The suggested file name ("Web page, complete").
pub fn file_name(url: &str) -> String {
    format!("{}.html", stem(url))
}

/// Whether `path` asks for one MHTML file rather than HTML and a folder.
fn single_file(path: &Path) -> bool {
    path.extension().and_then(|e| e.to_str()).is_some_and(|e| e.eq_ignore_ascii_case("mhtml") || e.eq_ignore_ascii_case("mht"))
}

pub fn save(app: &mut App, w: u32) -> Reply {
    app.hide_overlay(w, "menu");
    let Some(win) = app.windows.get(&w) else { return Ok(json!(false)) };
    let Some(tab) = win.active.and_then(|a| win.tabs.get(&a)) else { return Ok(json!(false)) };
    if tab.view.is_none() || tab.ui {
        return Ok(json!(false));
    }
    let name = file_name(&tab.url);
    // The smoke run cannot click a system dialog: it "chooses" a file in its
    // own data folder.
    let path = if app.smoke() {
        Some(app.state.data_dir.join(&name))
    } else {
        rfd::FileDialog::new()
            .set_title("Save page as")
            .set_file_name(&name)
            .add_filter("Web page, complete", &["html", "htm"])
            .add_filter("Web page, single file", &["mhtml"])
            .set_parent(&win.window)
            .save_file()
    };
    let Some(path) = path else { return Ok(json!(false)) };
    save_to(app, w, path)
}

/// Save the active tab's page at `path` (its extension picks the format);
/// answered once written.
pub fn save_to(app: &mut App, w: u32, path: PathBuf) -> Reply {
    let id = app.next_seq();
    let proxy = app.proxy.clone();
    let view = app.windows.get(&w).and_then(|x| x.active.and_then(|a| x.tabs.get(&a))).and_then(|t| t.view.as_ref());
    let Some(view) = view else { return Ok(json!(false)) };
    let done = move |ok: bool| post(&proxy, UserEvent::Feature("tools", "page-saved".into(), json!({"id": id, "ok": ok})));
    if single_file(&path) {
        view.cdp("Page.captureSnapshot", json!({"format": "mhtml"}), move |r| {
            let ok = match r.as_ref().and_then(|v| v["data"].as_str()) {
                Some(data) => write(&path, data.as_bytes()),
                None => {
                    log::warn!("save page: the page could not be captured");
                    false
                }
            };
            done(ok);
        });
    } else {
        complete(view.id(), path, Box::new(done));
    }
    crate::ipc::deferred(id)
}

fn write(path: &Path, data: &[u8]) -> bool {
    match std::fs::write(path, data) {
        Ok(()) => true,
        Err(e) => {
            log::warn!("save page: could not write {}: {e}", path.display());
            false
        }
    }
}

// ── Web page, complete ───────────────────────────────────────────────────────

/// The resources worth a copy: what the page shows offline.
const SAVED_TYPES: &[&str] = &["Stylesheet", "Image", "Font", "Script", "Media"];

/// One resource to save: its address, its file in the folder, its type.
struct Item {
    url: String,
    file: String,
    kind: String,
}

/// A file name for `url` in the folder, unique (ignoring case) among `taken`.
fn item_name(url: &str, mime: &str, taken: &mut HashSet<String>) -> String {
    let last = url::Url::parse(url).ok().and_then(|u| u.path_segments().and_then(|mut s| s.next_back().map(String::from))).unwrap_or_default();
    let last: String = url::form_urlencoded::parse(format!("x={}", last.replace('+', "%2B")).as_bytes()).map(|(_, v)| v.into_owned()).next().unwrap_or_default();
    let clean: String = last.chars().map(|c| if c.is_alphanumeric() || "._-".contains(c) { c } else { '_' }).collect();
    let mut base = clean.trim_matches('.').to_string();
    if base.is_empty() {
        base = "file".into();
    }
    if !base.contains('.') {
        let ext = match mime {
            "text/css" => "css",
            "image/png" => "png",
            "image/jpeg" => "jpg",
            "image/gif" => "gif",
            "image/webp" => "webp",
            "image/svg+xml" => "svg",
            "font/woff2" => "woff2",
            "font/woff" => "woff",
            m if m.contains("javascript") => "js",
            _ => "bin",
        };
        base = format!("{base}.{ext}");
    }
    let (stem, ext) = match base.rsplit_once('.') {
        Some((a, b)) => (a.to_string(), format!(".{b}")),
        None => (base.clone(), String::new()),
    };
    let mut name = base;
    let mut n = 1;
    while !taken.insert(name.to_ascii_lowercase()) {
        name = format!("{stem}({n}){ext}");
        n += 1;
    }
    name
}

/// `css` with each `url(…)` naming a saved resource pointed at its copy
/// (`map`: absolute URL → what to write); relative URLs resolve against `base`.
fn rewrite_css(css: &str, base: &str, map: &HashMap<String, String>) -> String {
    let base = url::Url::parse(base).ok();
    let mut out = String::with_capacity(css.len());
    let mut rest = css;
    while let Some(at) = rest.find("url(") {
        out.push_str(&rest[..at + 4]);
        rest = &rest[at + 4..];
        let Some(end) = rest.find(')') else { break };
        let unquoted = rest[..end].trim().trim_matches(|c| c == '"' || c == '\'');
        let abs = base.as_ref().and_then(|b| b.join(unquoted).ok()).map(|u| u.to_string());
        match abs.and_then(|a| map.get(&a)) {
            Some(local) => out.push_str(&format!("\"{local}\"")),
            None => out.push_str(&rest[..end]),
        }
        rest = &rest[end..];
    }
    out.push_str(rest);
    out
}

/// Called with the URL → local path table: the live document with every
/// reference to a saved resource rewritten, links made absolute, the
/// charset declared as UTF-8 (what is written) and Chrome's "saved from"
/// mark.
const SERIALIZE_JS: &str = r#"((map) => {
  const local = (v) => { try { return map[new URL(v, document.baseURI).href] || null; } catch (e) { return null; } };
  const abs = (v) => { try { return new URL(v, document.baseURI).href; } catch (e) { return v; } };
  const css = (t) => t.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g, (m, q, u) => { const l = local(u); return l ? 'url("' + l + '")' : m; });
  const root = document.documentElement.cloneNode(true);
  // The browser's own ad-hiding sheet is not the page's.
  for (const b of root.querySelectorAll('base, #__northstar-adblock')) b.remove();
  for (const m of root.querySelectorAll('meta[charset], meta[http-equiv="Content-Type" i]')) m.remove();
  const away = new Set(['A', 'AREA', 'IFRAME', 'FRAME']);
  for (const el of root.querySelectorAll('[src], [href], [poster], [data]')) {
    for (const at of ['src', 'href', 'poster', 'data']) {
      const v = el.getAttribute(at);
      if (v === null || v.startsWith('#') || v.startsWith('javascript:') || v.startsWith('data:')) continue;
      el.setAttribute(at, (!away.has(el.tagName) && local(v)) || abs(v));
    }
  }
  for (const el of root.querySelectorAll('[srcset]')) {
    el.setAttribute('srcset', el.getAttribute('srcset').split(',').map((part) => {
      const [u, ...d] = part.trim().split(/\s+/);
      return [local(u) || abs(u), ...d].join(' ');
    }).join(', '));
  }
  for (const f of root.querySelectorAll('form[action]')) f.setAttribute('action', abs(f.getAttribute('action')));
  for (const s of root.querySelectorAll('style')) s.textContent = css(s.textContent);
  for (const el of root.querySelectorAll('[style]')) el.setAttribute('style', css(el.getAttribute('style')));
  const head = root.querySelector('head');
  if (head) { const m = document.createElement('meta'); m.setAttribute('charset', 'utf-8'); head.prepend(m); }
  const dt = document.doctype ? '<!DOCTYPE ' + document.doctype.name + '>\n' : '';
  const url = location.href;
  return dt + '<!-- saved from url=(' + String(url.length).padStart(4, '0') + ')' + url + ' -->\n' + root.outerHTML;
})"#;

/// What a "complete" save gathers as the DevTools answers arrive.
struct Complete {
    view: ns_engine::ViewId,
    path: PathBuf,
    folder: PathBuf,
    /// The folder's name as the HTML refers to it.
    href: String,
    items: Vec<Item>,
    got: HashMap<String, Vec<u8>>,
    pending: usize,
    done: Option<Box<dyn FnOnce(bool)>>,
}

fn complete(view: ns_engine::ViewId, path: PathBuf, done: Box<dyn FnOnce(bool)>) {
    let stem = path.file_stem().map(|s| s.to_string_lossy().into_owned()).unwrap_or_else(|| "page".into());
    let folder = path.with_file_name(format!("{stem}_files"));
    let href = format!("{stem}_files").replace('%', "%25").replace(' ', "%20").replace('#', "%23");
    let job = Rc::new(RefCell::new(Complete { view, path, folder, href, items: Vec::new(), got: HashMap::new(), pending: 0, done: Some(done) }));
    // The page agent answers resource contents only once enabled.
    cdp_on(view, "Page.enable", json!({}), move |_| {});
    cdp_on(view, "Page.getResourceTree", json!({}), move |r| {
        let Some(tree) = r.as_ref().map(|v| &v["frameTree"]).filter(|t| t.is_object()) else {
            log::warn!("save page: no resource tree");
            finish(&job, false);
            return;
        };
        let frame = tree["frame"]["id"].as_str().unwrap_or("").to_string();
        let mut taken = HashSet::new();
        let items: Vec<Item> = tree["resources"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or(&[])
            .iter()
            .filter(|r| SAVED_TYPES.contains(&r["type"].as_str().unwrap_or("")) && r["failed"] != json!(true))
            .filter_map(|r| {
                let url = r["url"].as_str()?.to_string();
                url.starts_with("http").then(|| Item { file: item_name(&url, r["mimeType"].as_str().unwrap_or(""), &mut taken), url, kind: r["type"].as_str().unwrap_or("").to_string() })
            })
            .collect();
        let urls: Vec<String> = items.iter().map(|i| i.url.clone()).collect();
        {
            let mut j = job.borrow_mut();
            j.pending = urls.len();
            j.items = items;
        }
        if urls.is_empty() {
            serialize(&job);
        }
        for url in urls {
            let job = job.clone();
            let params = json!({"frameId": frame, "url": url});
            cdp_on(view, "Page.getResourceContent", params, move |r| {
                let body = r.as_ref().and_then(|v| {
                    let text = v["content"].as_str()?;
                    if v["base64Encoded"] == json!(true) {
                        base64::engine::general_purpose::STANDARD.decode(text).ok()
                    } else {
                        Some(text.as_bytes().to_vec())
                    }
                });
                let last = {
                    let mut j = job.borrow_mut();
                    match body {
                        Some(b) => {
                            j.got.insert(url, b);
                        }
                        None => log::debug!("save page: no content for {url}"),
                    }
                    j.pending -= 1;
                    j.pending == 0
                };
                if last {
                    serialize(&job);
                }
            });
        }
    });
}

/// With the resources in: the document, then everything written.
fn serialize(job: &Rc<RefCell<Complete>>) {
    let (view, map) = {
        let j = job.borrow();
        let map: HashMap<String, String> = j.items.iter().filter(|i| j.got.contains_key(&i.url)).map(|i| (i.url.clone(), format!("{}/{}", j.href, i.file))).collect();
        (j.view, map)
    };
    let js = format!("{SERIALIZE_JS}({})", serde_json::to_string(&map).unwrap_or_else(|_| "{}".into()));
    let job = job.clone();
    cdp_on(view, "Runtime.evaluate", json!({"expression": js, "returnByValue": true}), move |r| {
        let html = r.as_ref().and_then(|v| v["result"]["value"].as_str()).map(String::from);
        let ok = match html {
            Some(html) => write_complete(&job.borrow(), &html, &map),
            None => {
                log::warn!("save page: the document could not be serialized");
                false
            }
        };
        finish(&job, ok);
    });
}

fn write_complete(j: &Complete, html: &str, map: &HashMap<String, String>) -> bool {
    if !j.got.is_empty() {
        if let Err(e) = std::fs::create_dir_all(&j.folder) {
            log::warn!("save page: could not make {}: {e}", j.folder.display());
            return false;
        }
    }
    // Stylesheets sit beside what they point at: bare file names.
    let beside: HashMap<String, String> = map.iter().map(|(u, l)| (u.clone(), l.rsplit('/').next().unwrap_or(l).to_string())).collect();
    for item in &j.items {
        let Some(body) = j.got.get(&item.url) else { continue };
        let ok = if item.kind == "Stylesheet" {
            write(&j.folder.join(&item.file), rewrite_css(&String::from_utf8_lossy(body), &item.url, &beside).as_bytes())
        } else {
            write(&j.folder.join(&item.file), body)
        };
        if !ok {
            return false;
        }
    }
    write(&j.path, html.as_bytes())
}

fn finish(job: &Rc<RefCell<Complete>>, ok: bool) {
    let done = job.borrow_mut().done.take();
    if let Some(f) = done {
        f(ok);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names() {
        assert_eq!(file_name("https://www.example.com/a/b"), "example.com.html");
        assert_eq!(file_name("about:blank"), "page.html");
        assert!(single_file(Path::new("a/example.com.mhtml")) && single_file(Path::new("x.MHT")));
        assert!(!single_file(Path::new("example.com.html")));
    }

    #[test]
    fn resource_names_are_unique_and_typed() {
        let mut t = HashSet::new();
        assert_eq!(item_name("https://a.test/css/site.css?v=2", "text/css", &mut t), "site.css");
        assert_eq!(item_name("https://b.test/Site.css", "text/css", &mut t), "Site(1).css");
        assert_eq!(item_name("https://a.test/img/", "image/png", &mut t), "file.png");
        assert_eq!(item_name("https://a.test/my%20pic", "image/jpeg", &mut t), "my_pic.jpg");
    }

    #[test]
    fn stylesheet_urls_point_at_copies() {
        let map = HashMap::from([("https://a.test/img/bg.png".to_string(), "bg.png".to_string())]);
        let css = "a{background:url(../img/bg.png)} b{background:url('https://x.test/other.png')}";
        assert_eq!(rewrite_css(css, "https://a.test/css/site.css", &map), "a{background:url(\"bg.png\")} b{background:url('https://x.test/other.png')}");
    }
}
