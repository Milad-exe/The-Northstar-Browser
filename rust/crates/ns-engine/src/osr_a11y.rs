//! Screen-reader access to off-screen pages (Windows; see osr.rs).
//!
//! A windowless browser makes no platform accessibility objects: CEF hands
//! its accessibility tree to a `CefAccessibilityHandler` instead, as
//! updates in Chromium's `AXTreeUpdate` shape. Here, as in CEF's own sample
//! (cefclient's `osr_accessibility_helper` / `osr_ax_node_win`), that tree
//! is kept per page and served as MSAA `IAccessible` objects from the
//! page's input window (`WM_GETOBJECT`, `OBJID_CLIENT`); UI Automation
//! clients read them through its MSAA proxy. Changes are announced with
//! `NotifyWinEvent` (focus, name, value, state, reorder). The same tree is
//! served natively to UI Automation clients (osr_uia.rs, `UiaRootObjectId`),
//! which get what MSAA cannot say: headings, landmarks, text ranges, live
//! regions. Actions (default action, focus, select, set value) run through
//! osr_act.rs.
//!
//! Accessibility is switched on for a page the first time something asks
//! its window for its client object (as Chromium does for its own windows),
//! so pages nobody reads build no tree.
//!
//! The objects are free-threaded (clients call them on their own threads):
//! the trees live behind one lock, which is never held while calling out.

use std::{
    collections::{HashMap, HashSet},
    sync::{Arc, Mutex, MutexGuard, OnceLock},
};

use cef::*;
use serde_json::Value as Json;

use crate::{
    osr_act::{Act, Job},
    osr_text::Text,
};
use windows::{
    core::{implement, Error, Interface, Result, BSTR, GUID, PCWSTR},
    Win32::{
        Foundation::{E_FAIL, E_INVALIDARG, E_NOTIMPL, HWND, LPARAM, LRESULT, POINT, WPARAM},
        Graphics::Gdi::ClientToScreen,
        System::{
            Com::{IDispatch, IDispatch_Impl, ITypeInfo, DISPATCH_FLAGS, DISPPARAMS, EXCEPINFO},
            Variant::{VARIANT, VT_EMPTY, VT_I4},
        },
        UI::{
            Accessibility::*,
            Controls::{STATE_SYSTEM_FOCUSABLE, STATE_SYSTEM_INVISIBLE, STATE_SYSTEM_UNAVAILABLE},
            HiDpi::GetDpiForWindow,
            WindowsAndMessaging::{
                PostMessageW, CHILDID_SELF, EVENT_OBJECT_FOCUS, EVENT_OBJECT_NAMECHANGE, EVENT_OBJECT_REORDER, EVENT_OBJECT_STATECHANGE, EVENT_OBJECT_VALUECHANGE,
                OBJID_CLIENT, OBJID_WINDOW, STATE_SYSTEM_BUSY, STATE_SYSTEM_CHECKED, STATE_SYSTEM_COLLAPSED, STATE_SYSTEM_EXPANDED,
                STATE_SYSTEM_FOCUSED, STATE_SYSTEM_LINKED, STATE_SYSTEM_MIXED, STATE_SYSTEM_MULTISELECTABLE,
                STATE_SYSTEM_PROTECTED, STATE_SYSTEM_READONLY, STATE_SYSTEM_SELECTABLE, STATE_SYSTEM_SELECTED, WM_APP, WM_GETOBJECT,
            },
        },
    },
};

/// Posted to a page's input window: run the page's queued actions (on the
/// UI thread, where the browser takes input).
const WM_AX_RUN: u32 = WM_APP + 0x41;
/// Posted to a page's input window: read the selection's focus.
const WM_AX_SELECTION: u32 = WM_APP + 0x42;

/// A node: (tree, node id). Trees are numbered as they are first seen.
pub(crate) type Ref = (u32, i32);

#[derive(Default, Clone, PartialEq)]
pub(crate) struct Node {
    pub role: String,
    pub states: Vec<String>,
    pub name: String,
    pub value: String,
    pub description: String,
    pub url: String,
    /// What its default action does ("click", "jump", "press", …).
    pub verb: String,
    pub checked: String,
    pub restriction: String,
    pub level: i64,
    pub selected: Option<bool>,
    pub busy: bool,
    pub children: Vec<i32>,
    pub parent: Option<i32>,
    /// x, y, width, height (device pixels: Chromium lays out zoomed for
    /// the screen's scale), relative to `container`.
    pub bounds: [f64; 4],
    pub container: Option<i32>,
    pub scroll: (f64, f64),
    /// Scroll limits: x min, x max, y min, y max.
    pub scroll_range: [f64; 4],
    pub scrollable: bool,
    /// An iframe's document.
    pub child_tree: Option<u32>,
    /// The element's `id`.
    pub html_id: String,
    /// `aria-live` of a live region's root, and of every node in one.
    pub live: String,
    pub in_live: String,
    /// It starts and ends a line of text (a block).
    pub breaks: bool,
    /// An inline text box's right edge after each character (from its left).
    pub char_ends: Vec<f64>,
    /// A field's text selection (start, end).
    pub text_sel: Option<(i64, i64)>,
    pub pos_in_set: i64,
    pub set_size: i64,
}

impl Node {
    pub(crate) fn has(&self, state: &str) -> bool {
        self.states.iter().any(|s| s == state)
    }

    /// A plain text field: its text is its value.
    pub(crate) fn field(&self) -> bool {
        matches!(self.role.as_str(), "textField" | "searchBox" | "textFieldWithComboBox") && !self.has("richlyEditable")
    }

    /// UIA's toggle state: off, on, indeterminate (none: not a toggle).
    pub(crate) fn toggle(&self) -> Option<i32> {
        match self.checked.as_str() {
            "false" => Some(0),
            "true" => Some(1),
            "mixed" => Some(2),
            _ => None,
        }
    }

    /// UIA's expand state: collapsed, expanded, or a leaf.
    pub(crate) fn expand(&self) -> i32 {
        if self.has("expanded") {
            1
        } else if self.has("collapsed") {
            0
        } else {
            3
        }
    }

    /// Its children are its own content (text runs, a field's text, a
    /// button's label), which platform trees leave out.
    pub(crate) fn leaf(&self) -> bool {
        match self.role.as_str() {
            "textField" | "searchBox" | "textFieldWithComboBox" => !self.has("richlyEditable"),
            "staticText" | "inlineTextBox" | "button" | "toggleButton" | "popUpButton" | "checkBox" | "radioButton" | "switch" | "image" | "meter"
            | "progressIndicator" | "scrollBar" | "slider" | "spinButton" | "splitter" => true,
            _ => false,
        }
    }
}

#[derive(Default)]
pub(crate) struct Tree {
    pub root: Option<i32>,
    /// The tree of the frame that hosts this one (an iframe's document).
    pub parent: Option<u32>,
    pub focus: Option<i32>,
    pub nodes: HashMap<i32, Node>,
    /// The text selection: anchor node and offset, focus node and offset.
    pub sel: Option<[i32; 4]>,
}

impl Tree {
    /// The selection, its focus as the page has it (`Ax::sel_focus`).
    pub(crate) fn selection(&self, fix: Option<([i32; 4], i32, i32)>) -> Option<[i32; 4]> {
        let s = self.sel?;
        Some(match fix {
            Some((was, id, off)) if was == s => [s[0], s[1], id, off],
            _ => s,
        })
    }
}

/// One page's accessibility.
#[derive(Default)]
pub(crate) struct Ax {
    enabled: bool,
    /// A UI Automation client has asked for the page's provider.
    pub uia: bool,
    ids: HashMap<String, u32>,
    pub trees: HashMap<u32, Tree>,
    /// The main frame's tree.
    pub root_tree: Option<u32>,
    /// The tree that holds the focus (the main frame's tree data says).
    focused_tree: Option<u32>,
    /// Node → the id it has in `NotifyWinEvent` (negated), `get_accChild`
    /// and UIA runtime ids.
    uids: HashMap<Ref, i32>,
    pub refs: HashMap<i32, Ref>,
    last_uid: i32,
    /// Text as the Text pattern reads it, per scope (dropped on change).
    pub texts: HashMap<Ref, Arc<Text>>,
    /// Actions waiting for the UI thread.
    pub actions: Vec<Act>,
    /// The main frame's selection as CEF reported it, and its real focus
    /// (node, offset) read from the page.
    pub sel_focus: Option<([i32; 4], i32, i32)>,
}

/// A UI Automation property value, as kept for a change event.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Prop {
    Str(String),
    Int(i32),
}

/// What UI Automation clients are told after an update.
#[derive(Clone, Debug, PartialEq)]
pub(crate) enum Ev {
    Focus(Ref),
    Changed(Ref, UIA_PROPERTY_ID, Prop, Prop),
    Live(Ref),
    TextSelection(Ref),
    Loaded(Ref),
    Children(Ref),
}

/// An update's announcements: WinEvents (event, child id) and UIA events.
#[derive(Default)]
pub(crate) struct Changes {
    pub win: Vec<(u32, i32)>,
    pub uia: Vec<Ev>,
    /// The main frame's selection moved and reads as collapsed: ask the
    /// page where its focus is (osr_act.rs `ask_selection`).
    pub ask_selection: bool,
}

fn int(v: &Json) -> Option<i64> {
    v.as_i64().or_else(|| v.as_f64().map(|f| f as i64)).or_else(|| v.as_str().and_then(|s| s.parse().ok()))
}

fn num(v: &Json) -> f64 {
    v.as_f64().or_else(|| v.as_str().and_then(|s| s.parse().ok())).unwrap_or(0.0)
}

fn text(v: &Json) -> String {
    match v {
        Json::String(s) => s.clone(),
        Json::Null => String::new(),
        other => other.to_string(),
    }
}

/// A tree id CEF sends for "none".
fn real_tree(id: &str) -> bool {
    !id.is_empty() && id != "<none>" && id != "<unknown>"
}

impl Ax {
    fn intern(&mut self, id: &str) -> u32 {
        let n = self.ids.len() as u32;
        *self.ids.entry(id.to_string()).or_insert(n)
    }

    pub(crate) fn node(&self, r: Ref) -> Option<&Node> {
        self.trees.get(&r.0)?.nodes.get(&r.1)
    }

    pub(crate) fn root(&self) -> Option<Ref> {
        let t = self.root_tree?;
        Some((t, self.trees.get(&t)?.root?))
    }

    pub(crate) fn focus(&self) -> Option<Ref> {
        let t = self.focused_tree.filter(|t| self.trees.contains_key(t)).or(self.root_tree)?;
        let id = self.trees.get(&t)?.focus?;
        self.node((t, id)).map(|_| (t, id))
    }

    pub(crate) fn uid(&mut self, r: Ref) -> i32 {
        if let Some(&u) = self.uids.get(&r) {
            return u;
        }
        self.last_uid += 1;
        let u = self.last_uid;
        self.uids.insert(r, u);
        self.refs.insert(u, r);
        u
    }

    /// The child id a client resolves on the client object to reach `r`.
    pub(crate) fn child_id(&mut self, r: Ref) -> i32 {
        if Some(r) == self.root() {
            CHILDID_SELF as i32
        } else {
            -self.uid(r)
        }
    }

    /// Nodes Chromium keeps for structure only; platform trees skip them.
    pub(crate) fn ignored(&self, r: Ref) -> bool {
        self.node(r).is_none_or(|n| n.has("ignored") || n.role == "none" || n.role == "ignored")
    }

    /// The node in the parent tree whose iframe shows tree `t`.
    pub(crate) fn host_of(&self, t: u32) -> Option<Ref> {
        let parent = self.trees.get(&t)?.parent?;
        let tree = self.trees.get(&parent)?;
        tree.nodes.iter().find(|(_, n)| n.child_tree == Some(t)).map(|(&id, _)| (parent, id))
    }

    /// The children a client sees: ignored nodes give way to theirs, an
    /// iframe's document hangs under the iframe.
    pub(crate) fn children(&self, r: Ref) -> Vec<Ref> {
        let mut out = Vec::new();
        self.collect(r, &mut out, 0);
        out
    }

    fn collect(&self, r: Ref, out: &mut Vec<Ref>, depth: u32) {
        let Some(n) = self.node(r) else { return };
        if depth > 64 || n.leaf() {
            return;
        }
        let sub = n.child_tree.and_then(|t| self.trees.get(&t).and_then(|x| x.root).map(|root| (t, root)));
        for c in sub.into_iter().chain(n.children.iter().map(|&c| (r.0, c))) {
            if self.node(c).is_none() {
                continue;
            }
            if self.ignored(c) {
                self.collect(c, out, depth + 1);
            } else {
                out.push(c);
            }
        }
    }

    pub(crate) fn parent(&self, r: Ref) -> Option<Ref> {
        let mut cur = r;
        for _ in 0..256 {
            let n = self.node(cur)?;
            let p = match n.parent {
                Some(p) => (cur.0, p),
                None => self.host_of(cur.0)?,
            };
            if !self.ignored(p) {
                return Some(p);
            }
            cur = p;
        }
        None
    }

    pub(crate) fn is_within(&self, r: Ref, ancestor: Ref) -> bool {
        let mut cur = Some(r);
        while let Some(c) = cur {
            if c == ancestor {
                return true;
            }
            cur = self.parent(c);
        }
        false
    }

    /// The node's box in the view (device pixels): offset by its container (less the
    /// container's scroll), or for a frame's nodes, by the iframe.
    pub(crate) fn bounds(&self, r: Ref) -> [f64; 4] {
        self.bounds_at(r, 0)
    }

    fn bounds_at(&self, r: Ref, depth: u32) -> [f64; 4] {
        let Some(n) = self.node(r) else { return [0.0; 4] };
        let mut b = n.bounds;
        if depth > 64 {
            return b;
        }
        let container = n.container.filter(|&c| c != r.1).map(|c| (r.0, c)).filter(|&c| self.node(c).is_some());
        if let Some(c) = container {
            let cb = self.bounds_at(c, depth + 1);
            let scroll = self.node(c).map(|x| x.scroll).unwrap_or_default();
            b[0] += cb[0] - scroll.0;
            b[1] += cb[1] - scroll.1;
        } else if let Some(h) = self.host_of(r.0) {
            let hb = self.bounds_at(h, depth + 1);
            b[0] += hb[0];
            b[1] += hb[1];
        }
        b
    }

    /// The deepest node under `from` whose box holds the point (view pixels).
    pub(crate) fn hit(&self, from: Ref, x: f64, y: f64) -> Option<Ref> {
        let inside = |r: Ref| {
            let b = self.bounds(r);
            x >= b[0] && y >= b[1] && x < b[0] + b[2] && y < b[1] + b[3]
        };
        if !inside(from) {
            return None;
        }
        let mut cur = from;
        'down: for _ in 0..256 {
            // The last child drawn is on top.
            for c in self.children(cur).into_iter().rev() {
                if !self.node(c).is_some_and(|n| n.has("invisible")) && inside(c) {
                    cur = c;
                    continue 'down;
                }
            }
            break;
        }
        Some(cur)
    }

    /// Drop tree `t` and the frames under it.
    fn drop_tree(&mut self, t: u32) {
        self.trees.remove(&t);
        self.uids.retain(|r, _| r.0 != t);
        self.refs.retain(|_, r| r.0 != t);
        let under: Vec<u32> = self.trees.iter().filter(|(_, x)| x.parent == Some(t)).map(|(&k, _)| k).collect();
        for u in under {
            self.drop_tree(u);
        }
    }

    fn drop_subtree(&mut self, r: Ref, keep: &HashSet<i32>) {
        let Some(tree) = self.trees.get_mut(&r.0) else { return };
        let mut stack = vec![r.1];
        while let Some(id) = stack.pop() {
            if keep.contains(&id) {
                continue;
            }
            if let Some(n) = tree.nodes.remove(&id) {
                stack.extend(n.children);
                if let Some(u) = self.uids.remove(&(r.0, id)) {
                    self.refs.remove(&u);
                }
            }
        }
    }

    /// The node's parent in the raw tree (ignored nodes included; a frame's
    /// root hangs under its iframe).
    pub(crate) fn raw_parent(&self, r: Ref) -> Option<Ref> {
        match self.node(r)?.parent {
            Some(p) => Some((r.0, p)),
            None => self.host_of(r.0),
        }
    }

    /// `r` is `ancestor` or under it in the raw tree.
    pub(crate) fn raw_within(&self, r: Ref, ancestor: Ref) -> bool {
        let mut cur = Some(r);
        for _ in 0..512 {
            match cur {
                Some(c) if c == ancestor => return true,
                Some(c) => cur = self.raw_parent(c),
                None => return false,
            }
        }
        false
    }

    /// The root of the live region `r` is in, if any.
    fn live_root(&self, r: Ref) -> Option<Ref> {
        let live = |s: &str| s == "polite" || s == "assertive";
        if !self.node(r).is_some_and(|n| live(&n.in_live) || live(&n.live)) {
            return None;
        }
        let mut cur = Some(r);
        for _ in 0..512 {
            let c = cur?;
            if self.node(c).is_some_and(|n| live(&n.live)) {
                return Some(c);
            }
            cur = self.raw_parent(c);
        }
        None
    }

    /// The node whose Text pattern holds the selection: the focused field,
    /// else the document.
    pub(crate) fn selection_owner(&self) -> Option<Ref> {
        self.focus().filter(|&f| self.node(f).is_some_and(Node::field)).or_else(|| self.root())
    }

    /// The tree that holds the focus, and so the selection.
    pub(crate) fn focused_tree(&self) -> Option<u32> {
        self.focused_tree.filter(|t| self.trees.contains_key(t)).or(self.root_tree)
    }

    /// Apply an `OnAccessibilityTreeChange` value; returns what to announce.
    pub(crate) fn update(&mut self, v: &Json) -> Changes {
        let Some(tid) = v["ax_tree_id"].as_str() else { return Changes::default() };
        let t = self.intern(tid);
        self.texts.clear();
        let focus_before = self.focus();
        let root_before = self.root();
        let sel_before: Vec<(u32, Option<[i32; 4]>)> = self.trees.iter().map(|(&k, x)| (k, x.sel)).collect();
        let field_sel_before = focus_before.and_then(|f| self.node(f)).map(|n| n.text_sel);
        let mut changed: Vec<(u32, Ref)> = Vec::new();
        let mut uia: Vec<Ev> = Vec::new();
        for u in v["updates"].as_array().into_iter().flatten() {
            self.apply(t, u, &mut changed, &mut uia);
        }
        let mut loaded = false;
        for e in v["events"].as_array().into_iter().flatten() {
            if e["event_type"] == "focus" {
                let et = e["ax_tree_id"].as_str().filter(|s| real_tree(s)).map(|s| self.intern(s)).unwrap_or(t);
                if let (Some(id), Some(tree)) = (int(&e["id"]), self.trees.get_mut(&et)) {
                    tree.focus = Some(id as i32);
                    self.focused_tree = Some(et);
                }
            }
            loaded |= e["event_type"] == "loadComplete" && Some(t) == self.root_tree;
        }
        let mut events = Vec::new();
        if self.root() != root_before {
            if let Some(r) = self.root() {
                events.push((EVENT_OBJECT_REORDER, self.child_id(r)));
                uia.push(Ev::Children(r));
            }
        }
        for (e, r) in changed {
            if self.node(r).is_some() && !self.ignored(r) {
                let id = self.child_id(r);
                if !events.contains(&(e, id)) {
                    events.push((e, id));
                }
            }
        }
        let focus = self.focus();
        if focus != focus_before {
            if let Some(f) = focus {
                events.push((EVENT_OBJECT_FOCUS, self.child_id(f)));
                uia.push(Ev::Focus(f));
            }
        }
        let sel_moved = self.trees.iter().any(|(k, x)| sel_before.iter().find(|(b, _)| b == k).map_or(x.sel.is_some(), |(_, s)| *s != x.sel));
        let field_sel_moved = focus == focus_before && focus.and_then(|f| self.node(f)).map(|n| n.text_sel) != field_sel_before;
        if sel_moved || field_sel_moved {
            if let Some(o) = self.selection_owner() {
                uia.push(Ev::TextSelection(o));
            }
        }
        if loaded {
            if let Some(r) = self.root() {
                uia.push(Ev::Loaded(r));
            }
        }
        let main_sel = self.root_tree.and_then(|r| self.trees.get(&r)).and_then(|x| x.sel);
        let ask_selection = sel_moved && main_sel.is_some_and(|s| s[0] == s[2] && s[1] == s[3]);
        let mut seen = Vec::new();
        uia.retain(|e| {
            let keep = !seen.contains(e);
            seen.push(e.clone());
            keep
        });
        Changes { win: events, uia, ask_selection }
    }

    fn apply(&mut self, t: u32, u: &Json, changed: &mut Vec<(u32, Ref)>, uia: &mut Vec<Ev>) {
        if u["has_tree_data"] == true {
            let td = &u["tree_data"];
            let parent = td["parent_tree_id"].as_str().filter(|s| real_tree(s)).map(|s| self.intern(s));
            let focused = td["focused_tree_id"].as_str().filter(|s| real_tree(s)).map(|s| self.intern(s));
            let tree = self.trees.entry(t).or_default();
            tree.parent = parent;
            if let Some(f) = int(&td["focus_id"]) {
                tree.focus = (f > 0).then_some(f as i32);
            }
            tree.sel = match (int(&td["sel_anchor_object_id"]), int(&td["sel_focus_object_id"])) {
                (Some(a), Some(f)) if a > 0 && f > 0 => {
                    Some([a as i32, int(&td["sel_anchor_offset"]).unwrap_or(0) as i32, f as i32, int(&td["sel_focus_offset"]).unwrap_or(0) as i32])
                }
                _ => None,
            };
            // A frame whose tree data names no parent is still a frame if
            // an iframe shows it.
            let hosted = self.trees.values().any(|x| x.nodes.values().any(|n| n.child_tree == Some(t)));
            if parent.is_none() && !hosted {
                if let Some(old) = self.root_tree.filter(|&o| o != t) {
                    self.drop_tree(old);
                }
                self.root_tree = Some(t);
                if focused.is_some() {
                    self.focused_tree = focused;
                }
            }
        }
        let tree = self.trees.entry(t).or_default();
        let existed = !tree.nodes.is_empty();
        if let Some(clear) = int(&u["node_id_to_clear"]).filter(|&c| c > 0) {
            let kids = tree.nodes.get(&(clear as i32)).map(|n| n.children.clone()).unwrap_or_default();
            for k in kids {
                self.drop_subtree((t, k), &HashSet::new());
            }
        }
        let tree = self.trees.entry(t).or_default();
        if let Some(root) = int(&u["root_id"]).filter(|&r| r > 0) {
            tree.root = Some(root as i32);
        }
        let nodes: Vec<&Json> = u["nodes"].as_array().map(|a| a.iter().collect()).unwrap_or_default();
        let parented: HashSet<i32> = nodes.iter().flat_map(|n| n["child_ids"].as_array().into_iter().flatten().filter_map(int).map(|c| c as i32)).collect();
        let mut orphans = Vec::new();
        // Nodes whose text or content changed: a live region's, if any, speaks.
        let mut touched = Vec::new();
        for n in nodes {
            let Some(id) = int(&n["id"]).map(|i| i as i32) else { continue };
            let mut node = self.parse(n);
            let tree = self.trees.entry(t).or_default();
            if tree.root.is_none() {
                tree.root = Some(id);
            }
            let r = (t, id);
            match tree.nodes.get(&id) {
                Some(old) => {
                    node.parent = old.parent;
                    if old.name != node.name {
                        changed.push((EVENT_OBJECT_NAMECHANGE, r));
                        uia.push(Ev::Changed(r, UIA_NamePropertyId, Prop::Str(old.name.clone()), Prop::Str(node.name.clone())));
                        touched.push(id);
                    }
                    if old.value != node.value {
                        changed.push((EVENT_OBJECT_VALUECHANGE, r));
                        uia.push(Ev::Changed(r, UIA_ValueValuePropertyId, Prop::Str(old.value.clone()), Prop::Str(node.value.clone())));
                        touched.push(id);
                    }
                    if old.states != node.states || old.checked != node.checked || old.selected != node.selected || old.restriction != node.restriction {
                        changed.push((EVENT_OBJECT_STATECHANGE, r));
                    }
                    if let (Some(a), Some(b)) = (old.toggle(), node.toggle()) {
                        if a != b {
                            uia.push(Ev::Changed(r, UIA_ToggleToggleStatePropertyId, Prop::Int(a), Prop::Int(b)));
                        }
                    }
                    if old.expand() != node.expand() {
                        uia.push(Ev::Changed(r, UIA_ExpandCollapseExpandCollapseStatePropertyId, Prop::Int(old.expand()), Prop::Int(node.expand())));
                    }
                    if old.selected != node.selected {
                        let on = |s: Option<bool>| Prop::Int((s == Some(true)) as i32);
                        uia.push(Ev::Changed(r, UIA_SelectionItemIsSelectedPropertyId, on(old.selected), on(node.selected)));
                    }
                    if old.children != node.children {
                        changed.push((EVENT_OBJECT_REORDER, r));
                        uia.push(Ev::Children(r));
                        orphans.extend(old.children.iter().filter(|c| !parented.contains(c)).copied());
                        touched.push(id);
                    }
                }
                None if existed => touched.push(id),
                None => {}
            }
            for &c in &node.children {
                if let Some(k) = tree.nodes.get_mut(&c) {
                    k.parent = Some(id);
                }
            }
            tree.nodes.insert(id, node);
        }
        // Parents first in an update: set the children's back links now
        // that every node of it is in.
        let tree = self.trees.entry(t).or_default();
        let links: Vec<(i32, i32)> = tree.nodes.iter().flat_map(|(&p, n)| n.children.iter().map(move |&c| (c, p))).filter(|(c, _)| parented.contains(c)).collect();
        for (c, p) in links {
            if let Some(k) = tree.nodes.get_mut(&c) {
                k.parent = Some(p);
            }
        }
        for o in orphans {
            self.drop_subtree((t, o), &parented);
        }
        for id in touched {
            if let Some(live) = self.live_root((t, id)) {
                uia.push(Ev::Live(live));
            }
        }
    }

    fn parse(&mut self, n: &Json) -> Node {
        let a = &n["attributes"];
        let loc = &n["location"];
        let child_tree = a["childTreeId"].as_str().filter(|s| real_tree(s)).map(|s| s.to_string());
        Node {
            role: text(&n["role"]),
            states: n["state"].as_array().map(|s| s.iter().map(text).collect()).unwrap_or_default(),
            name: text(&a["name"]),
            value: text(&a["value"]),
            description: text(&a["description"]),
            url: text(&a["url"]),
            verb: text(&a["defaultActionVerb"]),
            checked: text(&a["checkedState"]),
            restriction: text(&a["restriction"]),
            level: int(&a["hierarchicalLevel"]).unwrap_or(0),
            selected: a["selected"].as_bool(),
            busy: a["busy"] == true,
            children: n["child_ids"].as_array().into_iter().flatten().filter_map(int).map(|c| c as i32).collect(),
            parent: None,
            bounds: [num(&loc["x"]), num(&loc["y"]), num(&loc["width"]), num(&loc["height"])],
            container: int(&n["offset_container_id"]).filter(|&c| c > 0).map(|c| c as i32),
            scroll: (num(&a["scrollX"]), num(&a["scrollY"])),
            scroll_range: [num(&a["scrollXMin"]), num(&a["scrollXMax"]), num(&a["scrollYMin"]), num(&a["scrollYMax"])],
            scrollable: a["scrollable"] == true,
            child_tree: child_tree.map(|s| self.intern(&s)),
            html_id: text(&a["htmlId"]),
            live: text(&a["liveStatus"]),
            in_live: text(&a["containerLiveStatus"]),
            breaks: a["isLineBreakingObject"] == true,
            char_ends: a["characterOffsets"].as_array().map(|o| o.iter().map(num).collect()).unwrap_or_default(),
            text_sel: int(&a["textSelStart"]).zip(int(&a["textSelEnd"])),
            pos_in_set: int(&a["posInSet"]).unwrap_or(0),
            set_size: int(&a["setSize"]).unwrap_or(0),
        }
    }

    /// Apply an `OnAccessibilityLocationChange` value.
    fn relocate(&mut self, v: &Json) {
        self.texts.clear();
        for c in v.as_array().into_iter().flatten() {
            let (Some(tid), Some(id)) = (c["ax_tree_id"].as_str(), int(&c["id"])) else { continue };
            let t = self.intern(tid);
            let loc = &c["new_location"];
            let Some(n) = self.trees.get_mut(&t).and_then(|x| x.nodes.get_mut(&(id as i32))) else { continue };
            let b = &loc["bounds"];
            if b.is_object() {
                n.bounds = [num(&b["x"]), num(&b["y"]), num(&b["width"]), num(&b["height"])];
            }
            if let Some(c) = int(&loc["offset_container_id"]) {
                n.container = (c > 0).then_some(c as i32);
            }
        }
    }

    pub(crate) fn role(&self, r: Ref) -> u32 {
        let Some(n) = self.node(r) else { return ROLE_SYSTEM_CLIENT };
        match n.role.as_str() {
            "rootWebArea" | "webArea" => ROLE_SYSTEM_DOCUMENT,
            "button" | "toggleButton" => ROLE_SYSTEM_PUSHBUTTON,
            "popUpButton" => ROLE_SYSTEM_BUTTONMENU,
            "link" => ROLE_SYSTEM_LINK,
            "textField" | "searchBox" | "textFieldWithComboBox" => ROLE_SYSTEM_TEXT,
            "checkBox" | "switch" | "menuItemCheckBox" => ROLE_SYSTEM_CHECKBUTTON,
            "radioButton" | "menuItemRadio" => ROLE_SYSTEM_RADIOBUTTON,
            "comboBoxSelect" | "comboBoxGrouping" | "comboBoxMenuButton" => ROLE_SYSTEM_COMBOBOX,
            "list" | "listBox" | "descriptionList" => ROLE_SYSTEM_LIST,
            "listItem" | "listBoxOption" | "menuListOption" => ROLE_SYSTEM_LISTITEM,
            "menu" | "menuListPopup" => ROLE_SYSTEM_MENUPOPUP,
            "menuBar" => ROLE_SYSTEM_MENUBAR,
            "menuItem" => ROLE_SYSTEM_MENUITEM,
            "staticText" | "inlineTextBox" => ROLE_SYSTEM_STATICTEXT,
            "image" | "svgRoot" | "canvas" => ROLE_SYSTEM_GRAPHIC,
            "table" | "grid" | "treeGrid" => ROLE_SYSTEM_TABLE,
            "row" => ROLE_SYSTEM_ROW,
            "cell" | "gridCell" => ROLE_SYSTEM_CELL,
            "columnHeader" => ROLE_SYSTEM_COLUMNHEADER,
            "rowHeader" => ROLE_SYSTEM_ROWHEADER,
            "tab" => ROLE_SYSTEM_PAGETAB,
            "tabList" => ROLE_SYSTEM_PAGETABLIST,
            "tabPanel" => ROLE_SYSTEM_PROPERTYPAGE,
            "slider" => ROLE_SYSTEM_SLIDER,
            "spinButton" => ROLE_SYSTEM_SPINBUTTON,
            "progressIndicator" | "meter" => ROLE_SYSTEM_PROGRESSBAR,
            "dialog" | "alertDialog" => ROLE_SYSTEM_DIALOG,
            "alert" => ROLE_SYSTEM_ALERT,
            "toolbar" => ROLE_SYSTEM_TOOLBAR,
            "tooltip" => ROLE_SYSTEM_TOOLTIP,
            "separator" | "splitter" => ROLE_SYSTEM_SEPARATOR,
            "tree" => ROLE_SYSTEM_OUTLINE,
            "treeItem" => ROLE_SYSTEM_OUTLINEITEM,
            "scrollBar" => ROLE_SYSTEM_SCROLLBAR,
            "math" | "mathMLMath" => ROLE_SYSTEM_EQUATION,
            _ => ROLE_SYSTEM_GROUPING,
        }
    }

    pub(crate) fn state(&self, r: Ref) -> u32 {
        let Some(n) = self.node(r) else { return STATE_SYSTEM_UNAVAILABLE.0 };
        let mut s = 0;
        for (state, flag) in [
            ("focusable", STATE_SYSTEM_FOCUSABLE.0),
            ("invisible", STATE_SYSTEM_INVISIBLE.0),
            ("linked", STATE_SYSTEM_LINKED),
            ("protected", STATE_SYSTEM_PROTECTED),
            ("collapsed", STATE_SYSTEM_COLLAPSED),
            ("expanded", STATE_SYSTEM_EXPANDED),
            ("multiselectable", STATE_SYSTEM_MULTISELECTABLE),
        ] {
            if n.has(state) {
                s |= flag;
            }
        }
        if n.role == "link" {
            s |= STATE_SYSTEM_LINKED;
        }
        if n.states.iter().any(|x| x.starts_with("hasPopup")) {
            s |= STATE_SYSTEM_HASPOPUP;
        }
        match n.checked.as_str() {
            "true" => s |= STATE_SYSTEM_CHECKED,
            "mixed" => s |= STATE_SYSTEM_MIXED,
            _ => {}
        }
        match n.restriction.as_str() {
            "readOnly" => s |= STATE_SYSTEM_READONLY,
            "disabled" => s |= STATE_SYSTEM_UNAVAILABLE.0,
            _ => {}
        }
        if let Some(sel) = n.selected {
            s |= STATE_SYSTEM_SELECTABLE | if sel { STATE_SYSTEM_SELECTED } else { 0 };
        }
        if n.busy {
            s |= STATE_SYSTEM_BUSY;
        }
        if self.focus() == Some(r) {
            s |= STATE_SYSTEM_FOCUSED | STATE_SYSTEM_FOCUSABLE.0;
        }
        s
    }

    pub(crate) fn value(&self, r: Ref) -> String {
        let Some(n) = self.node(r) else { return String::new() };
        if n.value.is_empty() && n.role == "link" {
            n.url.clone()
        } else {
            n.value.clone()
        }
    }

    /// MSAA has no heading role (they are groupings), so the level is told
    /// in the description.
    pub(crate) fn description(&self, r: Ref) -> String {
        let Some(n) = self.node(r) else { return String::new() };
        if n.description.is_empty() && n.role == "heading" {
            if n.level > 0 { format!("heading level {}", n.level) } else { "heading".into() }
        } else {
            n.description.clone()
        }
    }

    pub(crate) fn action(&self, r: Ref) -> String {
        let Some(n) = self.node(r) else { return String::new() };
        let verb = match n.verb.as_str() {
            "" | "none" => return String::new(),
            "clickAncestor" => "click",
            v => v,
        };
        let mut c = verb.chars();
        c.next().map(|f| f.to_uppercase().chain(c).collect()).unwrap_or_default()
    }
}

impl Ax {
    /// What running `act` takes: the main frame's node ids for DevTools
    /// (an inline text box runs on its text), and where to click instead
    /// (DIPs, `scale` device pixels each).
    fn job(&self, act: Act, scale: f64) -> Job {
        let (nodes, func, args) = act.parts();
        let dom = |r: Ref| -> Option<i32> {
            let n = self.node(r)?;
            let r = if n.role == "inlineTextBox" { self.raw_parent(r)? } else { r };
            (Some(r.0) == self.root_tree).then_some(r.1)
        };
        let click = act.clicks().then(|| nodes.first().map(|&r| self.bounds(r))).flatten().filter(|b| b[2] > 0.0 && b[3] > 0.0);
        let ids: Option<Vec<i32>> = if func.is_empty() { Some(Vec::new()) } else { nodes.iter().map(|&r| dom(r)).collect() };
        Job {
            nodes: ids.unwrap_or_default(),
            func: if nodes.is_empty() || func.is_empty() { "" } else { func },
            args,
            click: click.map(|[x, y, w, h]| (((x + w / 2.0) / scale) as i32, ((y + h / 2.0) / scale) as i32)),
            typed: act.typed(),
        }
    }
}

pub(crate) fn pages() -> MutexGuard<'static, HashMap<isize, Ax>> {
    static P: OnceLock<Mutex<HashMap<isize, Ax>>> = OnceLock::new();
    P.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

/// A page's window is gone.
pub(crate) fn forget(key: isize) {
    let uia = pages().remove(&key).is_some_and(|ax| ax.uia);
    crate::osr_act::forget(key);
    if uia {
        crate::osr_uia::disconnect(key);
    }
}

/// The page says the main frame's selection ends at node `id`, offset
/// `off`: keep it while CEF's report stays the same, and tell clients.
pub(crate) fn selection_focus(key: isize, id: i32, off: i32) {
    let owner = {
        let mut p = pages();
        let Some(ax) = p.get_mut(&key) else { return };
        let Some(sel) = ax.root_tree.and_then(|r| ax.trees.get(&r)).and_then(|x| x.sel) else { return };
        if ax.sel_focus == Some((sel, id, off)) || (sel[2] == id && sel[3] == off) {
            return;
        }
        ax.sel_focus = Some((sel, id, off));
        ax.selection_owner()
    };
    if let Some(o) = owner {
        crate::osr_uia::raise(key, vec![Ev::TextSelection(o)]);
    }
}

/// Run `act` on the page in window `key` (from any thread).
pub(crate) fn queue(key: isize, act: Act) -> Result<()> {
    pages().get_mut(&key).ok_or_else(gone)?.actions.push(act);
    // SAFETY: posts to the page's input window, which runs it.
    unsafe { PostMessageW(Some(HWND(key as _)), WM_AX_RUN, WPARAM(0), LPARAM(0)) }
}

/// Lowest-common JSON of a CEF value (the accessibility updates are small
/// dictionaries and lists).
fn json(v: &Value) -> Json {
    let t = v.get_type();
    if t == ValueType::BOOL {
        Json::Bool(v.bool() != 0)
    } else if t == ValueType::INT {
        v.int().into()
    } else if t == ValueType::DOUBLE {
        serde_json::Number::from_f64(v.double()).map_or(Json::Null, Json::Number)
    } else if t == ValueType::STRING {
        Json::String(CefString::from(&v.string()).to_string())
    } else if t == ValueType::DICTIONARY {
        v.dictionary().map_or(Json::Null, |d| {
            let mut keys = CefStringList::new();
            d.keys(Some(&mut keys));
            Json::Object(keys.into_iter().map(|k| (k.to_string(), d.value(Some(&CefString::from(k.to_string().as_str()))).map_or(Json::Null, |x| json(&x)))).collect())
        })
    } else if t == ValueType::LIST {
        v.list().map_or(Json::Null, |l| Json::Array((0..l.size()).map(|i| l.value(i).map_or(Json::Null, |x| json(&x))).collect()))
    } else {
        Json::Null
    }
}

fn raise(key: isize, events: Vec<(u32, i32)>) {
    for (e, child) in events {
        // SAFETY: announces an event on a window handle; no lock is held.
        unsafe { NotifyWinEvent(e, HWND(key as _), OBJID_CLIENT.0, child) };
    }
}

wrap_accessibility_handler! {
    pub(crate) struct Handler {
        key: isize,
    }

    impl AccessibilityHandler {
        fn on_accessibility_tree_change(&self, value: Option<&mut Value>) {
            let Some(v) = value.map(|v| json(v)) else { return };
            let changes = pages().entry(self.key).or_default().update(&v);
            raise(self.key, changes.win);
            crate::osr_uia::raise(self.key, changes.uia);
            if changes.ask_selection && pages().get(&self.key).is_some_and(|ax| ax.uia) {
                // SAFETY: posts to the page's input window, which asks.
                if let Err(e) = unsafe { PostMessageW(Some(HWND(self.key as _)), WM_AX_SELECTION, WPARAM(0), LPARAM(0)) } {
                    log::warn!("engine: asking for a page's selection failed: {e}");
                }
            }
        }

        fn on_accessibility_location_change(&self, value: Option<&mut Value>) {
            let Some(v) = value.map(|v| json(v)) else { return };
            pages().entry(self.key).or_default().relocate(&v);
        }
    }
}

/// The accessibility handler of the page in input window `key`.
pub(crate) fn handler(key: isize) -> AccessibilityHandler {
    Handler::new(key)
}

/// Switch the page's accessibility on the first time a client asks.
fn enable(key: isize, host: &BrowserHost, uia: bool) {
    let first = {
        let mut p = pages();
        let ax = p.entry(key).or_default();
        ax.uia |= uia;
        !std::mem::replace(&mut ax.enabled, true)
    };
    if first {
        log::debug!("engine: accessibility on for an off-screen page");
        host.set_accessibility_state(State::ENABLED);
    }
}

/// The input window's messages this module answers.
pub(crate) fn message(h: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, host: &BrowserHost) -> Option<LRESULT> {
    let key = h.0 as isize;
    match msg {
        WM_GETOBJECT if lparam.0 as i32 == OBJID_CLIENT.0 => {
            enable(key, host, false);
            let acc: IAccessible = Acc { key, node: None }.into();
            // SAFETY: hands the client object to the asking client.
            Some(unsafe { LresultFromObject(&IAccessible::IID, wparam, &acc) })
        }
        WM_GETOBJECT if lparam.0 as i32 == UiaRootObjectId => {
            enable(key, host, true);
            Some(crate::osr_uia::provide(key, wparam, lparam))
        }
        WM_AX_SELECTION => {
            crate::osr_act::ask_selection(key, host);
            Some(LRESULT(0))
        }
        WM_AX_RUN => {
            let s = scale(key);
            let jobs: Vec<Job> = {
                let mut p = pages();
                let Some(ax) = p.get_mut(&key) else { return Some(LRESULT(0)) };
                std::mem::take(&mut ax.actions).into_iter().map(|a| ax.job(a, s)).collect()
            };
            for j in jobs {
                crate::osr_act::run(key, host, j);
            }
            Some(LRESULT(0))
        }
        _ => None,
    }
}

/// The view's origin on screen (device pixels).
pub(crate) fn origin(key: isize) -> POINT {
    let mut o = POINT::default();
    // SAFETY: a window handle (a dead one leaves 0s) and an out-point.
    let _ = unsafe { ClientToScreen(HWND(key as _), &mut o) };
    o
}

/// Device pixels per DIP (input to the browser is in DIPs).
fn scale(key: isize) -> f64 {
    // SAFETY: a window handle; 0 for a dead one.
    let dpi = unsafe { GetDpiForWindow(HWND(key as _)) };
    if dpi == 0 { 1.0 } else { dpi as f64 / 96.0 }
}

pub(crate) fn gone() -> Error {
    Error::from(E_FAIL)
}

fn var_int(i: i32) -> VARIANT {
    VARIANT::from(i)
}

/// A node as an MSAA object; `node: None` is the page's client object (the
/// main frame's document, whichever it is now).
#[implement(IAccessible)]
pub(crate) struct Acc {
    pub key: isize,
    pub node: Option<Ref>,
}

impl Acc {
    fn object(&self, ax: &Ax, r: Ref) -> IDispatch {
        let node = (Some(r) != ax.root()).then_some(r);
        let acc: IAccessible = Acc { key: self.key, node }.into();
        acc.into()
    }

    /// The node `child` (an MSAA child id) means, from this object.
    fn target(&self, ax: &Ax, child: &VARIANT) -> Result<Ref> {
        let me = self.node.or_else(|| ax.root());
        let id = if child.vt() == VT_EMPTY { 0 } else { i32::try_from(child).map_err(|_| Error::from(E_INVALIDARG))? };
        match id {
            0 => me.ok_or_else(gone),
            n if n > 0 => me.and_then(|m| ax.children(m).get(n as usize - 1).copied()).ok_or_else(|| Error::from(E_INVALIDARG)),
            n => ax.refs.get(&-n).copied().filter(|&r| ax.node(r).is_some()).ok_or_else(|| Error::from(E_INVALIDARG)),
        }
    }

    fn with<T>(&self, child: &VARIANT, f: impl FnOnce(&Ax, Ref) -> T) -> Result<T> {
        let p = pages();
        let ax = p.get(&self.key).ok_or_else(gone)?;
        let r = self.target(ax, child)?;
        Ok(f(ax, r))
    }
}

impl IDispatch_Impl for Acc_Impl {
    fn GetTypeInfoCount(&self) -> Result<u32> {
        Ok(0)
    }
    fn GetTypeInfo(&self, _: u32, _: u32) -> Result<ITypeInfo> {
        Err(E_NOTIMPL.into())
    }
    fn GetIDsOfNames(&self, _: *const GUID, _: *const PCWSTR, _: u32, _: u32, _: *mut i32) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
    fn Invoke(&self, _: i32, _: *const GUID, _: u32, _: DISPATCH_FLAGS, _: *const DISPPARAMS, _: *mut VARIANT, _: *mut EXCEPINFO, _: *mut u32) -> Result<()> {
        Err(E_NOTIMPL.into())
    }
}

impl IAccessible_Impl for Acc_Impl {
    fn accParent(&self) -> Result<IDispatch> {
        let parent = {
            let p = pages();
            let ax = p.get(&self.key).ok_or_else(gone)?;
            match self.node.and_then(|n| ax.parent(n)) {
                Some(r) => Some(self.object(ax, r)),
                None => None,
            }
        };
        if let Some(p) = parent {
            return Ok(p);
        }
        // The client object's parent is its window's.
        let mut out = std::ptr::null_mut();
        // SAFETY: asks the system for the window object; `out` receives it.
        unsafe {
            CreateStdAccessibleObject(HWND(self.key as _), OBJID_WINDOW.0, &IDispatch::IID, &mut out)?;
            Ok(IDispatch::from_raw(out))
        }
    }

    fn accChildCount(&self) -> Result<i32> {
        self.with(&VARIANT::default(), |ax, r| ax.children(r).len() as i32)
    }

    fn get_accChild(&self, child: &VARIANT) -> Result<IDispatch> {
        if child.vt() == VT_I4 && i32::try_from(child).ok() == Some(0) {
            return Err(E_INVALIDARG.into());
        }
        let p = pages();
        let ax = p.get(&self.key).ok_or_else(gone)?;
        let r = self.target(ax, child)?;
        Ok(self.object(ax, r))
    }

    fn get_accName(&self, child: &VARIANT) -> Result<BSTR> {
        self.with(child, |ax, r| BSTR::from(ax.node(r).map(|n| n.name.as_str()).unwrap_or_default()))
    }

    fn get_accValue(&self, child: &VARIANT) -> Result<BSTR> {
        self.with(child, |ax, r| BSTR::from(ax.value(r)))
    }

    fn get_accDescription(&self, child: &VARIANT) -> Result<BSTR> {
        self.with(child, |ax, r| BSTR::from(ax.description(r)))
    }

    fn get_accRole(&self, child: &VARIANT) -> Result<VARIANT> {
        self.with(child, |ax, r| var_int(ax.role(r) as i32))
    }

    fn get_accState(&self, child: &VARIANT) -> Result<VARIANT> {
        self.with(child, |ax, r| var_int(ax.state(r) as i32))
    }

    fn get_accHelp(&self, _: &VARIANT) -> Result<BSTR> {
        Ok(BSTR::new())
    }

    fn get_accHelpTopic(&self, _: *mut BSTR, _: &VARIANT) -> Result<i32> {
        Err(E_NOTIMPL.into())
    }

    fn get_accKeyboardShortcut(&self, _: &VARIANT) -> Result<BSTR> {
        Ok(BSTR::new())
    }

    fn accFocus(&self) -> Result<VARIANT> {
        let p = pages();
        let ax = p.get(&self.key).ok_or_else(gone)?;
        let me = self.node.or_else(|| ax.root()).ok_or_else(gone)?;
        Ok(match ax.focus() {
            Some(f) if f == me => var_int(CHILDID_SELF as i32),
            Some(f) if ax.is_within(f, me) => VARIANT::from(self.object(ax, f)),
            _ => VARIANT::default(),
        })
    }

    fn accSelection(&self) -> Result<VARIANT> {
        Ok(VARIANT::default())
    }

    fn get_accDefaultAction(&self, child: &VARIANT) -> Result<BSTR> {
        self.with(child, |ax, r| BSTR::from(ax.action(r)))
    }

    fn accSelect(&self, flags: i32, child: &VARIANT) -> Result<()> {
        let r = self.with(child, |_, r| r)?;
        if flags & SELFLAG_TAKEFOCUS as i32 != 0 {
            queue(self.key, Act::Focus(r))?;
        }
        if flags & SELFLAG_TAKESELECTION as i32 != 0 {
            queue(self.key, Act::Activate(r))?;
        }
        Ok(())
    }

    fn accLocation(&self, left: *mut i32, top: *mut i32, width: *mut i32, height: *mut i32, child: &VARIANT) -> Result<()> {
        let b = self.with(child, |ax, r| ax.bounds(r))?;
        let o = origin(self.key);
        if left.is_null() || top.is_null() || width.is_null() || height.is_null() {
            return Err(E_INVALIDARG.into());
        }
        // SAFETY: the caller's out-parameters, checked above.
        unsafe {
            *left = o.x + b[0].round() as i32;
            *top = o.y + b[1].round() as i32;
            *width = b[2].round() as i32;
            *height = b[3].round() as i32;
        }
        Ok(())
    }

    fn accNavigate(&self, dir: i32, start: &VARIANT) -> Result<VARIANT> {
        let p = pages();
        let ax = p.get(&self.key).ok_or_else(gone)?;
        let r = self.target(ax, start)?;
        let to = match dir as u32 {
            NAVDIR_FIRSTCHILD => ax.children(r).first().copied(),
            NAVDIR_LASTCHILD => ax.children(r).last().copied(),
            NAVDIR_NEXT | NAVDIR_PREVIOUS => ax.parent(r).and_then(|parent| {
                let sib = ax.children(parent);
                let i = sib.iter().position(|&x| x == r)?;
                if dir as u32 == NAVDIR_NEXT { sib.get(i + 1).copied() } else { i.checked_sub(1).and_then(|j| sib.get(j).copied()) }
            }),
            _ => None,
        };
        Ok(to.map(|t| VARIANT::from(self.object(ax, t))).unwrap_or_default())
    }

    fn accHitTest(&self, x: i32, y: i32) -> Result<VARIANT> {
        let o = origin(self.key);
        let p = pages();
        let ax = p.get(&self.key).ok_or_else(gone)?;
        let me = self.node.or_else(|| ax.root()).ok_or_else(gone)?;
        let (dx, dy) = ((x - o.x) as f64, (y - o.y) as f64);
        Ok(match ax.hit(me, dx, dy) {
            Some(h) if h == me => var_int(CHILDID_SELF as i32),
            Some(h) => VARIANT::from(self.object(ax, h)),
            None => VARIANT::default(),
        })
    }

    fn accDoDefaultAction(&self, child: &VARIANT) -> Result<()> {
        let r = self.with(child, |_, r| r)?;
        queue(self.key, Act::Activate(r))
    }

    fn put_accName(&self, _: &VARIANT, _: &BSTR) -> Result<()> {
        Err(E_NOTIMPL.into())
    }

    fn put_accValue(&self, child: &VARIANT, value: &BSTR) -> Result<()> {
        let r = self.with(child, |_, r| r)?;
        queue(self.key, Act::SetValue(r, value.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn page() -> Ax {
        let mut ax = Ax::default();
        ax.update(&json!({
            "ax_tree_id": "T",
            "updates": [{
                "has_tree_data": true,
                "tree_data": { "tree_id": "T", "focus_id": 1 },
                "root_id": 1,
                "nodes": [
                    { "id": 1, "role": "rootWebArea", "child_ids": [2, 3], "location": { "x": 0, "y": 0, "width": 800, "height": 600 },
                      "attributes": { "name": "Page", "scrollY": 100 } },
                    { "id": 2, "role": "genericContainer", "state": ["ignored"], "child_ids": [4], "offset_container_id": 1,
                      "location": { "x": 0, "y": 100, "width": 800, "height": 50 } },
                    { "id": 3, "role": "button", "state": ["focusable"], "offset_container_id": 1,
                      "location": { "x": 10, "y": 200, "width": 80, "height": 20 }, "attributes": { "name": "Go", "defaultActionVerb": "press" } },
                    { "id": 4, "role": "link", "offset_container_id": "1", "location": { "x": 5, "y": 110, "width": 40, "height": 10 },
                      "attributes": { "name": "Home", "url": "https://example.test/" } }
                ]
            }]
        }));
        ax
    }

    #[test]
    fn ignored_nodes_give_way_to_their_children() {
        let ax = page();
        let root = ax.root().unwrap();
        assert_eq!(ax.children(root), vec![(0, 4), (0, 3)]);
        assert_eq!(ax.parent((0, 4)), Some(root));
        assert_eq!(ax.role((0, 4)), ROLE_SYSTEM_LINK);
        assert_eq!(ax.value((0, 4)), "https://example.test/");
        assert_eq!(ax.action((0, 3)), "Press");
    }

    #[test]
    fn boxes_are_offset_by_the_container_less_its_scroll() {
        let ax = page();
        assert_eq!(ax.bounds((0, 3)), [10.0, 100.0, 80.0, 20.0]);
        assert_eq!(ax.hit((0, 1), 20.0, 105.0), Some((0, 3)));
        assert_eq!(ax.hit((0, 1), 1.0, 1.0), Some((0, 1)));
    }

    #[test]
    fn focus_and_name_changes_are_announced() {
        let mut ax = page();
        let ev = ax.update(&json!({
            "ax_tree_id": "T",
            "updates": [{ "nodes": [{ "id": 3, "role": "button", "state": ["focusable"], "attributes": { "name": "Went" } }] }],
            "events": [{ "event_type": "focus", "id": 3 }]
        }));
        let uid = -ax.uids[&(0, 3)];
        assert!(ev.win.contains(&(EVENT_OBJECT_NAMECHANGE, uid)));
        assert!(ev.win.contains(&(EVENT_OBJECT_FOCUS, uid)));
        assert!(ev.uia.contains(&Ev::Focus((0, 3))));
        assert!(ev.uia.contains(&Ev::Changed((0, 3), UIA_NamePropertyId, Prop::Str("Go".into()), Prop::Str("Went".into()))));
        assert_ne!(ax.state((0, 3)) & STATE_SYSTEM_FOCUSED, 0);
    }

    #[test]
    fn live_regions_checkboxes_and_the_selection_are_announced() {
        let mut ax = page();
        ax.update(&json!({
            "ax_tree_id": "T",
            "updates": [{ "nodes": [
                { "id": 1, "role": "rootWebArea", "child_ids": [2, 3, 5, 7] },
                { "id": 5, "role": "genericContainer", "child_ids": [6], "attributes": { "liveStatus": "polite", "containerLiveStatus": "polite" } },
                { "id": 6, "role": "staticText", "attributes": { "name": "calm", "containerLiveStatus": "polite" } },
                { "id": 7, "role": "checkBox", "attributes": { "checkedState": "false" } }
            ] }]
        }));
        let ev = ax.update(&json!({
            "ax_tree_id": "T",
            "updates": [{
                "has_tree_data": true,
                "tree_data": { "focus_id": 1, "sel_anchor_object_id": 6, "sel_anchor_offset": 0, "sel_focus_object_id": 6, "sel_focus_offset": 2 },
                "nodes": [
                    { "id": 6, "role": "staticText", "attributes": { "name": "stormy", "containerLiveStatus": "polite" } },
                    { "id": 7, "role": "checkBox", "attributes": { "checkedState": "true" } }
                ]
            }],
            "events": [{ "event_type": "loadComplete", "id": 1 }]
        }));
        assert!(ev.uia.contains(&Ev::Live((0, 5))), "{:?}", ev.uia);
        assert!(ev.uia.contains(&Ev::Changed((0, 7), UIA_ToggleToggleStatePropertyId, Prop::Int(0), Prop::Int(1))));
        assert!(ev.uia.contains(&Ev::TextSelection((0, 1))));
        assert!(ev.uia.contains(&Ev::Loaded((0, 1))));
    }

    #[test]
    fn removed_children_leave_the_tree() {
        let mut ax = page();
        ax.update(&json!({
            "ax_tree_id": "T",
            "updates": [{ "nodes": [{ "id": 1, "role": "rootWebArea", "child_ids": [3] }] }]
        }));
        assert!(ax.node((0, 2)).is_none() && ax.node((0, 4)).is_none());
        assert_eq!(ax.children((0, 1)), vec![(0, 3)]);
    }

    #[test]
    fn a_frame_hangs_under_its_iframe() {
        let mut ax = page();
        ax.update(&json!({
            "ax_tree_id": "T",
            "updates": [{ "nodes": [
                { "id": 1, "role": "rootWebArea", "child_ids": [2, 3, 5] },
                { "id": 5, "role": "iframe", "offset_container_id": 1, "location": { "x": 0, "y": 300, "width": 100, "height": 100 }, "attributes": { "childTreeId": "F" } }
            ] }]
        }));
        ax.update(&json!({
            "ax_tree_id": "F",
            "updates": [{ "has_tree_data": true, "tree_data": { "parent_tree_id": "T" }, "root_id": 1,
                "nodes": [{ "id": 1, "role": "rootWebArea", "location": { "x": 0, "y": 0, "width": 100, "height": 100 }, "attributes": { "name": "Inner" } }] }]
        }));
        let f = ax.ids["F"];
        assert_eq!(ax.root(), Some((0, 1)));
        assert_eq!(ax.children((0, 5)), vec![(f, 1)]);
        assert_eq!(ax.parent((f, 1)), Some((0, 5)));
        assert_eq!(ax.bounds((f, 1)), [0.0, 300.0, 100.0, 100.0]);
    }
}
