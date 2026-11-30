//! The text of an off-screen page as UI Automation's Text pattern reads it
//! (osr_uia.rs): the document's text runs and plain fields in reading
//! order, a line break between blocks, in UTF-16 units (as Chromium counts
//! selection offsets and UIA hands out strings). Lines are where a block or
//! a line break ends, or where the next inline text box starts lower down
//! (a wrapped line); words are runs of letters and digits with the spaces
//! after them, each punctuation mark a word of its own.
//!
//! A position in the text is kept as a node and an offset in its run
//! (`Anchor`), so a range survives the page changing elsewhere.

use crate::osr_a11y::{Ax, Ref};

/// A node and an offset in its text.
pub(crate) type Anchor = (Ref, usize);

/// A box text is drawn in: an inline text box, or the run's own node when
/// it has none.
pub(crate) struct Piece {
    pub node: Ref,
    pub start: usize,
    pub len: usize,
}

/// One node's text: a text run, or a plain field's value.
pub(crate) struct Seg {
    pub node: Ref,
    pub start: usize,
    pub len: usize,
    pub pieces: Vec<Piece>,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Unit {
    Char,
    Word,
    Line,
    Para,
    Doc,
}

#[derive(Default)]
pub(crate) struct Text {
    pub units: Vec<u16>,
    pub segs: Vec<Seg>,
    /// Where lines and paragraphs start (sorted).
    lines: Vec<usize>,
    paras: Vec<usize>,
}

const NL: u16 = b'\n' as u16;

/// Space, word, punctuation, line break.
fn class(u: u16) -> u8 {
    match char::from_u32(u as u32) {
        Some('\n') => 3,
        Some(c) if c.is_whitespace() => 0,
        Some(c) if c.is_alphanumeric() || c == '_' || c == '\'' || c == '\u{2019}' => 1,
        Some(_) => 2,
        // Half of a surrogate pair: part of a word.
        None => 1,
    }
}

struct Build<'a> {
    ax: &'a Ax,
    t: Text,
    /// The last unit is a break between blocks, not a node's text.
    sep: bool,
    /// The last box drawn, to see a wrapped line.
    last: Option<[f64; 4]>,
    wraps: Vec<usize>,
}

impl Build<'_> {
    fn brk(&mut self) {
        if !self.t.units.is_empty() && self.t.units.last() != Some(&NL) {
            self.t.units.push(NL);
            self.sep = true;
        }
        self.last = None;
    }

    fn emit(&mut self, node: Ref, text: &str, boxes: Vec<(Ref, usize)>) {
        let start = self.t.units.len();
        self.t.units.extend(text.encode_utf16());
        let len = self.t.units.len() - start;
        if len > 0 {
            self.sep = false;
        }
        let whole = boxes.iter().map(|b| b.1).sum::<usize>() == len && !boxes.is_empty();
        let boxes = if whole { boxes } else { vec![(node, len)] };
        let mut pieces = Vec::new();
        let mut at = start;
        for (b, n) in boxes {
            let rect = self.ax.bounds(b);
            if rect[3] > 0.0 {
                if self.last.is_some_and(|l| rect[1] >= l[1] + l[3] / 2.0) && at > 0 && self.t.units[at - 1] != NL {
                    self.wraps.push(at);
                }
                self.last = Some(rect);
            }
            pieces.push(Piece { node: b, start: at, len: n });
            at += n;
        }
        self.t.segs.push(Seg { node, start, len, pieces });
    }

    fn walk(&mut self, r: Ref, depth: u32) {
        let Some(n) = self.ax.node(r) else { return };
        if depth > 256 {
            return;
        }
        let ignored = n.has("ignored");
        match n.role.as_str() {
            "staticText" if !ignored => {
                let boxes = n
                    .children
                    .iter()
                    .map(|&c| (r.0, c))
                    .filter_map(|c| self.ax.node(c).filter(|k| k.role == "inlineTextBox").map(|k| (c, k.name.encode_utf16().count())))
                    .collect();
                self.emit(r, &n.name.clone(), boxes);
            }
            "staticText" | "inlineTextBox" => {}
            "lineBreak" if !ignored => self.emit(r, "\n", Vec::new()),
            _ if n.field() && !ignored => self.emit(r, &n.value.clone(), Vec::new()),
            _ => {
                let block = n.breaks && !ignored;
                if block {
                    self.brk();
                }
                let sub = n.child_tree.and_then(|t| self.ax.trees.get(&t).and_then(|x| x.root).map(|root| (t, root)));
                for c in sub.into_iter().chain(n.children.iter().map(|&c| (r.0, c))) {
                    self.walk(c, depth + 1);
                }
                if block {
                    self.brk();
                }
            }
        }
    }
}

impl Text {
    /// The text under `scope` (the document, or a field).
    pub(crate) fn of(ax: &Ax, scope: Ref) -> Text {
        let mut b = Build { ax, t: Text::default(), sep: false, last: None, wraps: Vec::new() };
        b.walk(scope, 0);
        if b.sep {
            b.t.units.pop();
        }
        let Build { mut t, wraps, .. } = b;
        t.finish(wraps);
        t
    }

    /// Line and paragraph starts, from the line breaks and `wraps`.
    fn finish(&mut self, wraps: Vec<usize>) {
        let len = self.units.len();
        self.paras = std::iter::once(0).chain(self.units.iter().enumerate().filter(|(i, &u)| u == NL && i + 1 < len).map(|(i, _)| i + 1)).collect();
        self.lines = self.paras.iter().copied().chain(wraps.into_iter().filter(|&w| w < len)).collect();
        self.lines.sort_unstable();
        self.lines.dedup();
    }

    #[cfg(test)]
    pub(crate) fn plain(s: &str) -> Text {
        let mut t = Text { units: s.encode_utf16().collect(), ..Default::default() };
        t.segs.push(Seg { node: (0, 1), start: 0, len: t.units.len(), pieces: Vec::new() });
        t.finish(Vec::new());
        t
    }

    pub(crate) fn len(&self) -> usize {
        self.units.len()
    }

    pub(crate) fn string(&self, s: usize, e: usize) -> String {
        String::from_utf16_lossy(&self.units[s.min(self.len())..e.min(self.len())])
    }

    pub(crate) fn seg(&self, node: Ref) -> Option<&Seg> {
        self.segs.iter().find(|s| s.node == node)
    }

    /// Where an anchor is now (its node gone: the start).
    pub(crate) fn pos(&self, a: Anchor) -> usize {
        self.seg(a.0).map_or(0, |s| s.start + a.1.min(s.len))
    }

    /// The anchor of position `p`: the run it starts, else the one it is in
    /// or ends.
    pub(crate) fn anchor(&self, p: usize) -> Anchor {
        let p = p.min(self.len());
        let s = self.segs.iter().find(|s| s.start == p).or_else(|| self.segs.iter().find(|s| s.start < p && p <= s.start + s.len)).or(self.segs.last());
        s.map_or(((0, 0), 0), |s| (s.node, p.saturating_sub(s.start).min(s.len)))
    }

    /// The run position `p` is in (at a run's end: that run).
    pub(crate) fn seg_at(&self, p: usize) -> Option<&Seg> {
        self.segs.iter().find(|s| s.start <= p && p < s.start + s.len).or_else(|| self.segs.iter().rev().find(|s| s.start <= p && p <= s.start + s.len))
    }

    fn is_start(&self, unit: Unit, p: usize) -> bool {
        let len = self.len();
        if p >= len {
            return false;
        }
        match unit {
            Unit::Char => !(0xDC00..0xE000).contains(&self.units[p]),
            Unit::Word => {
                let c = class(self.units[p]);
                c != 0 && (p == 0 || c != class(self.units[p - 1]) || c >= 2)
            }
            Unit::Line => self.lines.binary_search(&p).is_ok(),
            Unit::Para => self.paras.binary_search(&p).is_ok(),
            Unit::Doc => p == 0,
        }
    }

    /// The first unit start after `p`, else the end.
    pub(crate) fn next(&self, unit: Unit, p: usize) -> usize {
        (p + 1..self.len()).find(|&q| self.is_start(unit, q)).unwrap_or(self.len())
    }

    /// The last unit start at or before `p`, else 0.
    pub(crate) fn prev(&self, unit: Unit, p: usize) -> usize {
        (0..=p.min(self.len().saturating_sub(1))).rev().find(|&q| self.is_start(unit, q)).unwrap_or(0)
    }

    /// The unit around `s` (ExpandToEnclosingUnit).
    pub(crate) fn expand(&self, unit: Unit, s: usize) -> (usize, usize) {
        let a = self.prev(unit, s);
        (a, self.next(unit, a))
    }

    /// Move a range by `count` units (ITextRangeProvider::Move): a
    /// collapsed range stays collapsed, another becomes the unit it lands
    /// on. Returns the range and how far it moved.
    pub(crate) fn move_range(&self, unit: Unit, s: usize, e: usize, count: i32) -> (usize, usize, i32) {
        if count == 0 {
            return (s, e, 0);
        }
        let collapsed = s == e;
        let len = self.len();
        let mut p = if collapsed { s } else { self.prev(unit, s) };
        let mut moved = 0;
        if count > 0 {
            while moved < count && p < len {
                let q = self.next(unit, p);
                // A whole unit cannot start at the end.
                if !collapsed && q >= len {
                    break;
                }
                p = q;
                moved += 1;
            }
        } else {
            while moved > count && p > 0 {
                p = self.prev(unit, p - 1);
                moved -= 1;
            }
        }
        let e = if collapsed { p } else { self.next(unit, p) };
        (p, e, moved)
    }

    /// Move one end by `count` units (MoveEndpointByUnit).
    pub(crate) fn move_end(&self, unit: Unit, mut p: usize, count: i32) -> (usize, i32) {
        let mut moved = 0;
        while moved < count && p < self.len() {
            p = self.next(unit, p);
            moved += 1;
        }
        while moved > count && p > 0 {
            p = self.prev(unit, p - 1);
            moved -= 1;
        }
        (p, moved)
    }

    /// Where a selection end (node and offset, as the tree data has it)
    /// falls: in a run or field, an inline text box, a field's inner text,
    /// or between a container's children.
    pub(crate) fn locate(&self, ax: &Ax, r: Ref, off: usize) -> Option<usize> {
        if let Some(s) = self.seg(r) {
            return Some(s.start + off.min(s.len));
        }
        let n = ax.node(r)?;
        if n.role == "inlineTextBox" {
            let parent = ax.raw_parent(r)?;
            let piece = self.seg(parent)?.pieces.iter().find(|p| p.node == r)?;
            return Some(piece.start + off.min(piece.len));
        }
        let mut up = ax.raw_parent(r);
        for _ in 0..64 {
            let Some(u) = up else { break };
            if let Some(s) = self.seg(u).filter(|_| ax.node(u).is_some_and(|x| x.field())) {
                return Some(s.start + off.min(s.len));
            }
            up = ax.raw_parent(u);
        }
        // An offset among the node's children: the text from that child on.
        let kids = &n.children;
        if let Some(&c) = kids.get(off) {
            if let Some(s) = self.segs.iter().find(|s| ax.raw_within(s.node, (r.0, c))) {
                return Some(s.start);
            }
        }
        self.segs.iter().rev().find(|s| ax.raw_within(s.node, r)).map(|s| s.start + s.len)
    }

    /// The span of `r`'s text, if it has any.
    pub(crate) fn span(&self, ax: &Ax, r: Ref) -> Option<(usize, usize)> {
        let first = self.segs.iter().find(|s| ax.raw_within(s.node, r))?;
        let last = self.segs.iter().rev().find(|s| ax.raw_within(s.node, r))?;
        Some((first.start, last.start + last.len))
    }

    /// Boxes (view device pixels) of the text from `s` to `e`: a run's
    /// characters within its inline text boxes, else the whole box.
    pub(crate) fn rects(&self, ax: &Ax, s: usize, e: usize) -> Vec<[f64; 4]> {
        let mut out = Vec::new();
        for p in self.segs.iter().flat_map(|g| &g.pieces) {
            let (a, b) = (s.max(p.start), e.min(p.start + p.len));
            if a >= b {
                continue;
            }
            let r = ax.bounds(p.node);
            let ends = ax.node(p.node).map(|n| n.char_ends.as_slice()).unwrap_or_default();
            let rect = if ends.len() == p.len {
                let x0 = if a > p.start { ends[a - p.start - 1] } else { 0.0 };
                let x1 = ends[b - p.start - 1];
                [r[0] + x0, r[1], (x1 - x0).max(0.0), r[3]]
            } else {
                r
            };
            if rect[2] > 0.0 && rect[3] > 0.0 {
                out.push(rect);
            }
        }
        out
    }

    /// The position at a point in the view (device pixels): in the box
    /// under it, else the nearest one.
    pub(crate) fn at_point(&self, ax: &Ax, x: f64, y: f64) -> usize {
        let mut best: Option<(f64, usize)> = None;
        for p in self.segs.iter().flat_map(|g| &g.pieces) {
            let r = ax.bounds(p.node);
            let dx = (r[0] - x).max(x - (r[0] + r[2])).max(0.0);
            let dy = (r[1] - y).max(y - (r[1] + r[3])).max(0.0);
            let d = dx * dx + dy * dy;
            let ends = ax.node(p.node).map(|n| n.char_ends.as_slice()).unwrap_or_default();
            let i = if ends.len() == p.len { ends.iter().position(|&end| x < r[0] + end).unwrap_or(p.len) } else if x > r[0] + r[2] / 2.0 { p.len } else { 0 };
            if best.is_none_or(|(bd, _)| d < bd) {
                best = Some((d, p.start + i));
            }
        }
        best.map_or(0, |b| b.1)
    }

    /// The first match of `needle` from `s` to `e` (or the last one).
    pub(crate) fn find(&self, s: usize, e: usize, needle: &str, backward: bool, ignore_case: bool) -> Option<(usize, usize)> {
        let fold = |u: u16| -> u16 {
            if !ignore_case {
                return u;
            }
            char::from_u32(u as u32).and_then(|c| {
                let mut l = c.to_lowercase();
                l.next().filter(|_| l.next().is_none())
            }).and_then(|c| u16::try_from(c as u32).ok()).unwrap_or(u)
        };
        let n: Vec<u16> = needle.encode_utf16().map(fold).collect();
        let e = e.min(self.len());
        if n.is_empty() || e < s + n.len() {
            return None;
        }
        let hit = |i: usize| (0..n.len()).all(|k| fold(self.units[i + k]) == n[k]);
        let mut starts = s..=e - n.len();
        let at = if backward { starts.rev().find(|&i| hit(i)) } else { starts.find(|&i| hit(i)) };
        at.map(|i| (i, i + n.len()))
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn words_carry_their_spaces_and_punctuation_stands_alone() {
        let t = Text::plain("Hello brave, new world");
        assert_eq!(t.expand(Unit::Word, 0), (0, 6));
        assert_eq!(t.string(0, 6), "Hello ");
        let (s, e, moved) = t.move_range(Unit::Word, 0, 6, 1);
        assert_eq!((t.string(s, e), moved), ("brave".into(), 1));
        let (s, e, _) = t.move_range(Unit::Word, s, e, 1);
        assert_eq!(t.string(s, e), ", ");
        let (s, e, moved) = t.move_range(Unit::Word, s, e, -2);
        assert_eq!((t.string(s, e), moved), ("Hello ".into(), -2));
    }

    #[test]
    fn a_whole_unit_stops_before_the_end_and_a_caret_reaches_it() {
        let t = Text::plain("one two");
        let (s, e, moved) = t.move_range(Unit::Word, 0, 4, 5);
        assert_eq!((s, e, moved), (4, 7, 1));
        let (s, e, moved) = t.move_range(Unit::Word, 0, 0, 5);
        assert_eq!((s, e, moved), (7, 7, 2));
        // From inside a word, going back first reaches its start.
        assert_eq!(t.move_range(Unit::Word, 5, 5, -1), (4, 4, -1));
        assert_eq!(t.move_range(Unit::Char, 7, 7, -3), (4, 4, -3));
    }

    #[test]
    fn ends_move_by_units_and_lines_split_at_breaks() {
        let t = Text::plain("first line\nsecond line\nthird");
        assert_eq!(t.expand(Unit::Line, 13), (11, 23));
        assert_eq!(t.string(11, 23), "second line\n");
        assert_eq!(t.move_end(Unit::Line, 0, 2), (23, 2));
        assert_eq!(t.move_end(Unit::Line, 28, -1), (23, -1));
        assert_eq!(t.move_end(Unit::Para, 28, 9), (28, 0));
        assert_eq!(t.expand(Unit::Doc, 5), (0, 28));
        assert_eq!(t.find(0, 28, "LINE", true, true), Some((18, 22)));
        assert_eq!(t.find(0, 28, "LINE", false, false), None);
    }

    #[test]
    fn a_page_reads_in_order_with_blocks_on_their_own_lines() {
        let mut ax = Ax::default();
        ax.update(&json!({
            "ax_tree_id": "T",
            "updates": [{
                "has_tree_data": true,
                "tree_data": { "sel_anchor_object_id": 4, "sel_anchor_offset": 6, "sel_focus_object_id": 4, "sel_focus_offset": 11 },
                "root_id": 1,
                "nodes": [
                    { "id": 1, "role": "rootWebArea", "child_ids": [2, 3, 7], "attributes": { "isLineBreakingObject": true } },
                    { "id": 2, "role": "heading", "child_ids": [5], "attributes": { "isLineBreakingObject": true } },
                    { "id": 5, "role": "staticText", "attributes": { "name": "Title" } },
                    { "id": 3, "role": "paragraph", "child_ids": [4], "attributes": { "isLineBreakingObject": true } },
                    { "id": 4, "role": "staticText", "child_ids": [8, 9], "attributes": { "name": "Hello brave world" } },
                    { "id": 8, "role": "inlineTextBox", "location": { "x": 0, "y": 20, "width": 60, "height": 10 },
                      "attributes": { "name": "Hello brave ", "characterOffsets": [5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55, 60] } },
                    { "id": 9, "role": "inlineTextBox", "location": { "x": 0, "y": 30, "width": 25, "height": 10 }, "attributes": { "name": "world" } },
                    { "id": 7, "role": "textField", "attributes": { "value": "typed" }, "child_ids": [10] },
                    { "id": 10, "role": "staticText", "attributes": { "name": "typed" } }
                ]
            }]
        }));
        let root = ax.root().unwrap();
        let t = Text::of(&ax, root);
        assert_eq!(t.string(0, t.len()), "Title\nHello brave world\ntyped");
        // "world" wrapped onto a line of its own.
        assert_eq!(t.expand(Unit::Line, 6), (6, 18));
        assert_eq!(t.expand(Unit::Para, 6), (6, 24));
        let sel = ax.trees[&0].sel.unwrap();
        let (a, b) = (t.locate(&ax, (0, sel[0]), sel[1] as usize), t.locate(&ax, (0, sel[2]), sel[3] as usize));
        assert_eq!(t.string(a.unwrap(), b.unwrap()), "brave");
        // A container offset: before its second child.
        assert_eq!(t.locate(&ax, root, 1), Some(6));
        // "brave" is characters 6..11 of the first box: 30px to 55px.
        assert_eq!(t.rects(&ax, 12, 17), vec![[30.0, 20.0, 25.0, 10.0]]);
        assert_eq!(t.at_point(&ax, 32.0, 25.0), 12);
        assert_eq!(t.span(&ax, (0, 7)), Some((24, 29)));
        assert_eq!(t.pos(t.anchor(24)), 24);
        assert_eq!(t.anchor(23), ((0, 4), 17));
    }
}
