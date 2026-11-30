//! Accessibility actions on off-screen pages (osr_a11y.rs, osr_uia.rs).
//!
//! CEF 156 has no call that runs an accessibility action (Chromium's
//! `AXActionData`: its `CefAccessibilityHandler` only reports), so actions
//! go through DevTools. The page's tree there (`Accessibility.getFullAXTree`)
//! carries the same node ids as the one CEF hands us, each with its DOM
//! node; that node becomes a script object (`DOM.resolveNode`) and the
//! action runs as a function on it: focus, click, scroll into view, select
//! text, or set a field's value by editing it as typing would (select all,
//! then the `insertText` editing command, so the page sees `input` events;
//! the value setter when the field refuses). Where that cannot run (a node
//! in a frame, or one with no DOM node) a click lands on the node's centre
//! instead, and setting a value clicks the field, selects all with Ctrl+A
//! and commits the text as an input method would.
//!
//! UI thread only: jobs start from the input window's message loop and go
//! on in DevTools' replies.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    rc::Rc,
};

use cef::*;
use serde_json::{json, Value as Json};

use crate::osr_a11y::Ref;

/// What a client asked of a node.
pub(crate) enum Act {
    Focus(Ref),
    /// Its default action: a click (an option of a select is chosen).
    Activate(Ref),
    ScrollIntoView(Ref),
    SetValue(Ref, String),
    /// Scroll by UIA amounts (±1 a step, ±2 a page), horizontal, vertical.
    ScrollBy(Ref, i32, i32),
    /// Scroll to percentages (negative: leave that axis).
    ScrollTo(Ref, f64, f64),
    /// Select text: anchor node and offset, focus node and offset.
    Select(Ref, usize, Ref, usize),
}

/// A script run on a node as `el`: the element itself, for a text node its
/// element, for the document the element that scrolls.
macro_rules! script {
    ($body:literal $(,)?) => {
        concat!("function(){const el=this.nodeType===3?this.parentElement:this.nodeType===9?(document.scrollingElement||document.documentElement):this;", $body, "}")
    };
}

impl Act {
    /// The nodes the script takes (`this`, then arguments), the script, and
    /// its other arguments.
    pub(crate) fn parts(&self) -> (Vec<Ref>, &'static str, Vec<Json>) {
        match self {
            Act::Focus(r) => (vec![*r], script!("el.focus&&el.focus();"), vec![]),
            Act::Activate(r) => (
                vec![*r],
                script!("if(el instanceof HTMLOptionElement){const s=el.closest('select');el.selected=true;\
                     if(s){s.dispatchEvent(new Event('input',{bubbles:true}));s.dispatchEvent(new Event('change',{bubbles:true}));}}\
                     else{el.focus&&el.focus();el.click();}",
                ),
                vec![],
            ),
            Act::ScrollIntoView(r) => (vec![*r], script!("el.scrollIntoView({block:'nearest',inline:'nearest'});"), vec![]),
            Act::SetValue(r, v) => (
                vec![*r],
                SET_VALUE,
                vec![json!(v)],
            ),
            Act::ScrollBy(r, h, v) => (
                vec![*r],
                script!("const d=(a,c)=>a===0?0:Math.sign(a)*(Math.abs(a)>1?c*0.875:40);el.scrollBy(d(arguments[0],el.clientWidth),d(arguments[1],el.clientHeight));"),
                vec![json!(h), json!(v)],
            ),
            Act::ScrollTo(r, h, v) => (
                vec![*r],
                script!("const[h,v]=arguments;if(h>=0)el.scrollLeft=(el.scrollWidth-el.clientWidth)*h/100;if(v>=0)el.scrollTop=(el.scrollHeight-el.clientHeight)*v/100;",
                ),
                vec![json!(h), json!(v)],
            ),
            Act::Select(a, ao, b, bo) => (vec![*a, *b], SELECT, vec![json!(ao), json!(bo)]),
        }
    }

    /// A click at the node stands in when the script cannot run.
    pub(crate) fn clicks(&self) -> bool {
        matches!(self, Act::Activate(_) | Act::SetValue(..))
    }

    /// The text to type after the stand-in click.
    pub(crate) fn typed(&self) -> Option<String> {
        match self {
            Act::SetValue(_, v) => Some(v.clone()),
            _ => None,
        }
    }
}

const SET_VALUE: &str = "function(t){const el=this;el.focus&&el.focus();\
    if(el.isContentEditable){const r=document.createRange();r.selectNodeContents(el);const s=getSelection();s.removeAllRanges();s.addRange(r);}\
    else if(el.select)el.select();\
    const typed=document.execCommand('insertText',false,t);\
    if(!typed||('value' in el&&el.value!==t)){\
    if('value' in el){const d=Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el),'value');if(d&&d.set)d.set.call(el,t);else el.value=t;\
    el.dispatchEvent(new Event('input',{bubbles:true}));el.dispatchEvent(new Event('change',{bubbles:true}));}\
    else el.textContent=t;}}";

const SELECT: &str = "function(b,ao,bo){const L=n=>n.nodeType===3?n.length:(n.setSelectionRange?n.value.length:n.childNodes.length);\
    ao=Math.min(ao,L(this));bo=Math.min(bo,L(b));\
    if(this===b&&this.setSelectionRange){this.focus();this.setSelectionRange(Math.min(ao,bo),Math.max(ao,bo),ao>bo?'backward':'forward');return;}\
    getSelection().setBaseAndExtent(this,ao,b,bo);}";

/// An action ready to run on the UI thread (osr_a11y.rs `Ax::job`).
pub(crate) struct Job {
    /// The main frame's node ids: `this`, then the script's first arguments.
    /// Empty when the script cannot run.
    pub nodes: Vec<i32>,
    pub func: &'static str,
    pub args: Vec<Json>,
    /// Where to click instead (DIPs in the view), then what to type.
    pub click: Option<(i32, i32)>,
    pub typed: Option<String>,
}

struct Run {
    key: isize,
    job: Job,
    objects: Vec<Option<String>>,
    left: usize,
    failed: bool,
}

enum Wait {
    Tree(Rc<RefCell<Run>>),
    Resolve(Rc<RefCell<Run>>, usize),
    Call(Rc<RefCell<Run>>),
    Release,
    /// The selection's focus: its offset, then its node, then that node's id.
    SelOffset(isize),
    SelNode(isize, i32),
    SelAx(isize, i32),
}

thread_local! {
    static WAITING: RefCell<HashMap<i32, Wait>> = RefCell::new(HashMap::new());
    static OBSERVERS: RefCell<HashMap<isize, Option<Registration>>> = RefCell::new(HashMap::new());
    /// Message ids well clear of the views' own DevTools calls.
    static NEXT: Cell<i32> = const { Cell::new(1 << 30) };
}

/// Script objects are made in this group and released together.
const GROUP: &str = "ns-a11y";

/// The page's window is gone.
pub(crate) fn forget(key: isize) {
    OBSERVERS.with(|o| o.borrow_mut().remove(&key));
    WAITING.with(|w| {
        w.borrow_mut().retain(|_, x| match x {
            Wait::Tree(r) | Wait::Resolve(r, _) | Wait::Call(r) => r.borrow().key != key,
            Wait::Release => true,
            Wait::SelOffset(k) | Wait::SelNode(k, _) | Wait::SelAx(k, _) => *k != key,
        })
    });
}

pub(crate) fn run(key: isize, host: &BrowserHost, job: Job) {
    if job.nodes.is_empty() || job.func.is_empty() {
        stand_in(host, &job, "no script for it");
        return;
    }
    observe(key, host);
    let n = job.nodes.len();
    let run = Rc::new(RefCell::new(Run { key, job, objects: vec![None; n], left: n, failed: false }));
    send(host, "Accessibility.getFullAXTree", json!({}), Wait::Tree(run));
}

/// Read the selection's focus from the page: CEF hands over the tree data's
/// selection with the anchor's offset as the focus offset too, so a
/// selection reads as collapsed at its anchor.
pub(crate) fn ask_selection(key: isize, host: &BrowserHost) {
    observe(key, host);
    send(host, "Runtime.evaluate", json!({ "expression": "getSelection().rangeCount ? getSelection().focusOffset : null", "returnByValue": true }), Wait::SelOffset(key));
}

fn observe(key: isize, host: &BrowserHost) {
    OBSERVERS.with(|o| {
        o.borrow_mut().entry(key).or_insert_with(|| {
            let mut obs = Results::new();
            host.add_dev_tools_message_observer(Some(&mut obs))
        });
    });
}

fn send(host: &BrowserHost, method: &str, params: Json, wait: Wait) {
    let id = NEXT.with(|n| n.replace(n.get() + 1));
    let msg = json!({ "id": id, "method": method, "params": params }).to_string();
    let run = match &wait {
        Wait::Tree(r) | Wait::Resolve(r, _) | Wait::Call(r) => Some(r.clone()),
        _ => None,
    };
    WAITING.with(|w| w.borrow_mut().insert(id, wait));
    if host.send_dev_tools_message(Some(msg.as_bytes())) == 0 {
        WAITING.with(|w| w.borrow_mut().remove(&id));
        if let Some(r) = run {
            fail(host, &r, &format!("{method} was not sent"));
        }
    }
}

/// The script could not run: click (and type) instead, once.
fn fail(host: &BrowserHost, run: &Rc<RefCell<Run>>, why: &str) {
    let mut r = run.borrow_mut();
    if std::mem::replace(&mut r.failed, true) {
        return;
    }
    stand_in(host, &r.job, why);
}

fn stand_in(host: &BrowserHost, job: &Job, why: &str) {
    let Some((x, y)) = job.click else {
        log::warn!("engine: an accessibility action did not run ({why})");
        return;
    };
    log::debug!("engine: an accessibility action clicks instead ({why})");
    let e = MouseEvent { x, y, modifiers: 0 };
    host.send_mouse_move_event(Some(&e), 0);
    host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 0, 1);
    host.send_mouse_click_event(Some(&e), MouseButtonType::LEFT, 1, 1);
    if let Some(text) = &job.typed {
        // Ctrl+A, then the text as an input method commits it.
        const CONTROL: u32 = 4;
        for type_ in [KeyEventType::RAWKEYDOWN, KeyEventType::KEYUP] {
            host.send_key_event(Some(&KeyEvent { type_, modifiers: CONTROL, windows_key_code: 0x41, ..Default::default() }));
        }
        let none = cef::Range { from: u32::MAX, to: u32::MAX };
        host.ime_commit_text(Some(&CefString::from(text.as_str())), Some(&none), 0);
    }
}

fn result(host: &BrowserHost, id: i32, ok: bool, body: &[u8]) {
    let Some(wait) = WAITING.with(|w| w.borrow_mut().remove(&id)) else { return };
    let v: Json = serde_json::from_slice(body).unwrap_or(Json::Null);
    match wait {
        Wait::Tree(run) => {
            if !ok {
                return fail(host, &run, &format!("no accessibility tree: {v}"));
            }
            let dom: HashMap<String, i64> =
                v["nodes"].as_array().into_iter().flatten().filter_map(|n| Some((n["nodeId"].as_str()?.to_string(), n["backendDOMNodeId"].as_i64()?))).collect();
            let nodes = run.borrow().job.nodes.clone();
            let mut backend = Vec::new();
            for n in nodes {
                match dom.get(&n.to_string()) {
                    Some(&b) => backend.push(b),
                    None => return fail(host, &run, &format!("node {n} has no DOM node")),
                }
            }
            for (i, b) in backend.into_iter().enumerate() {
                send(host, "DOM.resolveNode", json!({ "backendNodeId": b, "objectGroup": GROUP }), Wait::Resolve(run.clone(), i));
            }
        }
        Wait::Resolve(run, i) => {
            let object = v["object"]["objectId"].as_str().filter(|_| ok).map(str::to_string);
            if object.is_none() {
                return fail(host, &run, &format!("the node did not resolve: {v}"));
            }
            let ready = {
                let mut r = run.borrow_mut();
                r.objects[i] = object;
                r.left -= 1;
                r.left == 0 && !r.failed
            };
            if ready {
                let params = {
                    let r = run.borrow();
                    let objects: Vec<&str> = r.objects.iter().flatten().map(String::as_str).collect();
                    let mut args: Vec<Json> = objects[1..].iter().map(|o| json!({ "objectId": o })).collect();
                    args.extend(r.job.args.iter().map(|a| json!({ "value": a })));
                    json!({ "objectId": objects[0], "functionDeclaration": r.job.func, "arguments": args, "silent": true })
                };
                send(host, "Runtime.callFunctionOn", params, Wait::Call(run));
            }
        }
        Wait::Call(run) => {
            if !ok || v.get("exceptionDetails").is_some() {
                fail(host, &run, &format!("the script failed: {v}"));
            }
            send(host, "Runtime.releaseObjectGroup", json!({ "objectGroup": GROUP }), Wait::Release);
        }
        Wait::SelOffset(key) => match v["result"]["value"].as_i64().filter(|_| ok) {
            Some(off) => send(host, "Runtime.evaluate", json!({ "expression": "getSelection().focusNode", "objectGroup": GROUP }), Wait::SelNode(key, off as i32)),
            None => log::debug!("engine: no selection to read: {v}"),
        },
        Wait::SelNode(key, off) => match v["result"]["objectId"].as_str().filter(|_| ok) {
            Some(object) => send(host, "Accessibility.getPartialAXTree", json!({ "objectId": object, "fetchRelatives": false }), Wait::SelAx(key, off)),
            None => log::debug!("engine: the selection has no focus node: {v}"),
        },
        Wait::SelAx(key, off) => {
            send(host, "Runtime.releaseObjectGroup", json!({ "objectGroup": GROUP }), Wait::Release);
            let id = v["nodes"][0]["nodeId"].as_str().and_then(|s| s.parse().ok()).filter(|_| ok);
            match id {
                Some(id) => crate::osr_a11y::selection_focus(key, id, off),
                None => log::debug!("engine: the selection's focus has no accessible node: {v}"),
            }
        }
        Wait::Release => {
            if !ok {
                log::debug!("engine: releasing accessibility script objects failed: {v}");
            }
        }
    }
}

wrap_dev_tools_message_observer! {
    struct Results {}

    impl DevToolsMessageObserver {
        fn on_dev_tools_method_result(&self, browser: Option<&mut Browser>, message_id: i32, success: i32, result: Option<&[u8]>) {
            if message_id < (1 << 30) {
                return;
            }
            let Some(host) = browser.and_then(|b| b.host()) else { return };
            self::result(&host, message_id, success != 0, result.unwrap_or_default());
        }
    }
}
