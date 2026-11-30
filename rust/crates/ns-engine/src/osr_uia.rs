//! A native UI Automation provider for off-screen pages (Windows; the tree
//! is osr_a11y.rs's). MSAA has no headings, landmarks, text ranges or live
//! regions; served natively, UIA clients get them: control types,
//! `HeadingLevel`, `LandmarkType`, `LiveSetting`, the Text pattern over the
//! page's text (osr_text.rs), Invoke, Toggle, ExpandCollapse, Value,
//! Selection, Scroll, and `LegacyIAccessible` for clients that want MSAA's
//! view of a node. The page's input window hands out the root for
//! `UiaRootObjectId`; MSAA clients still get osr_a11y's objects for
//! `OBJID_CLIENT`.
//!
//! The providers are free-threaded and hold only (window, node): every call
//! takes the tree lock briefly, and nothing calls into UIA while holding it.
//! Actions are queued for the UI thread (osr_act.rs).

// UIA's ids are matched by their Windows names.
#![allow(non_upper_case_globals)]

use std::sync::{Arc, Mutex};

use windows::{
    core::{implement, Error, IUnknown, Interface, Ref as ComRef, Result, BOOL, BSTR, HRESULT, PCWSTR},
    Win32::{
        Foundation::{E_INVALIDARG, HWND, LPARAM, LRESULT, WPARAM},
        System::{
            Com::SAFEARRAY,
            Ole::{SafeArrayCreateVector, SafeArrayPutElement},
            Variant::{VARENUM, VARIANT, VT_I4, VT_R8, VT_UNKNOWN},
        },
        UI::{Accessibility::*, WindowsAndMessaging::CHILDID_SELF},
    },
};

use crate::{
    osr_a11y::{gone, origin, pages, queue, Acc, Ax, Ev, Prop, Ref},
    osr_act::Act,
    osr_text::{Anchor, Text, Unit},
};

/// The window's root provider, for `WM_GETOBJECT` / `UiaRootObjectId`.
pub(crate) fn provide(key: isize, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    let root: IRawElementProviderSimple = Root { key }.into();
    // SAFETY: hands the provider to UI Automation for this window.
    unsafe { UiaReturnRawElementProvider(HWND(key as _), wparam, lparam, &root) }
}

/// The window is going: UIA lets go of its providers.
pub(crate) fn disconnect(key: isize) {
    // SAFETY: a null provider releases the window's.
    unsafe { UiaReturnRawElementProvider(HWND(key as _), WPARAM(0), LPARAM(0), None::<&IRawElementProviderSimple>) };
}

/// Tell UI Automation clients what changed (no lock held).
pub(crate) fn raise(key: isize, events: Vec<Ev>) {
    // SAFETY: a query with no arguments.
    if events.is_empty() || !unsafe { UiaClientsAreListening() }.as_bool() {
        return;
    }
    let ready: Vec<(IRawElementProviderSimple, Vec<i32>, Ev)> = {
        let mut p = pages();
        let Some(ax) = p.get_mut(&key).filter(|ax| ax.uia) else { return };
        events
            .into_iter()
            .filter_map(|e| {
                let r = match &e {
                    Ev::Focus(r) | Ev::Changed(r, ..) | Ev::Live(r) | Ev::TextSelection(r) | Ev::Loaded(r) | Ev::Children(r) => *r,
                };
                (ax.node(r).is_some() && !ax.ignored(r)).then(|| (simple(key, ax, r), runtime_id(ax, r), e))
            })
            .collect()
    };
    let var = |p: &Prop| match p {
        Prop::Str(s) => VARIANT::from(BSTR::from(s.as_str())),
        Prop::Int(i) => VARIANT::from(*i),
    };
    for (p, mut rid, e) in ready {
        // SAFETY: UI Automation calls on a provider of ours; no lock held.
        let r = unsafe {
            match &e {
                Ev::Focus(_) => UiaRaiseAutomationEvent(&p, UIA_AutomationFocusChangedEventId),
                Ev::Changed(_, id, old, new) => UiaRaiseAutomationPropertyChangedEvent(&p, *id, &var(old), &var(new)),
                Ev::Live(_) => UiaRaiseAutomationEvent(&p, UIA_LiveRegionChangedEventId),
                Ev::TextSelection(_) => UiaRaiseAutomationEvent(&p, UIA_Text_TextSelectionChangedEventId),
                Ev::Loaded(_) => UiaRaiseAsyncContentLoadedEvent(&p, AsyncContentLoadedState_Completed, 100.0),
                Ev::Children(_) => UiaRaiseStructureChangedEvent(&p, StructureChangeType_ChildrenInvalidated, rid.as_mut_ptr(), rid.len() as i32),
            }
        };
        if let Err(err) = r {
            log::debug!("engine: raising {e:?} for a screen reader failed: {err}");
        }
    }
}

fn simple(key: isize, ax: &Ax, r: Ref) -> IRawElementProviderSimple {
    if Some(r) == ax.root() { Root { key }.into() } else { Elem { key, node: r }.into() }
}

fn fragment(key: isize, ax: &Ax, r: Ref) -> IRawElementProviderFragment {
    if Some(r) == ax.root() { Root { key }.into() } else { Elem { key, node: r }.into() }
}

fn runtime_id(ax: &mut Ax, r: Ref) -> Vec<i32> {
    vec![UiaAppendRuntimeId as i32, ax.uid(r)]
}

fn uia_err(code: u32) -> Error {
    HRESULT(code as i32).into()
}

/// No interface, and no failure (UIA's "none").
fn none<T>() -> Result<T> {
    Err(Error::empty())
}

fn array<T: Copy>(vt: VARENUM, items: &[T]) -> Result<*mut SAFEARRAY> {
    // SAFETY: a new vector, filled within its bounds.
    unsafe {
        let a = SafeArrayCreateVector(vt, 0, items.len() as u32);
        if a.is_null() {
            return Err(gone());
        }
        for (i, x) in items.iter().enumerate() {
            SafeArrayPutElement(a, &(i as i32), x as *const T as *const _)?;
        }
        Ok(a)
    }
}

fn unknowns(items: Vec<IUnknown>) -> Result<*mut SAFEARRAY> {
    // SAFETY: a new vector of interface pointers (each AddRef'd by the put).
    unsafe {
        let a = SafeArrayCreateVector(VT_UNKNOWN, 0, items.len() as u32);
        if a.is_null() {
            return Err(gone());
        }
        for (i, x) in items.iter().enumerate() {
            SafeArrayPutElement(a, &(i as i32), x.as_raw())?;
        }
        Ok(a)
    }
}

/// The node whose text a field's or the document's Text pattern reads.
fn text_of(ax: &mut Ax, scope: Ref) -> Arc<Text> {
    if let Some(t) = ax.texts.get(&scope) {
        return t.clone();
    }
    let t = Arc::new(Text::of(ax, scope));
    ax.texts.insert(scope, t.clone());
    t
}

fn control_type(ax: &Ax, r: Ref) -> UIA_CONTROLTYPE_ID {
    let Some(n) = ax.node(r) else { return UIA_CustomControlTypeId };
    match n.role.as_str() {
        "rootWebArea" | "webArea" => UIA_DocumentControlTypeId,
        "button" | "toggleButton" => UIA_ButtonControlTypeId,
        "popUpButton" | "comboBoxSelect" | "comboBoxGrouping" | "comboBoxMenuButton" | "textFieldWithComboBox" => UIA_ComboBoxControlTypeId,
        "link" => UIA_HyperlinkControlTypeId,
        "textField" | "searchBox" => UIA_EditControlTypeId,
        "checkBox" | "switch" | "menuItemCheckBox" => UIA_CheckBoxControlTypeId,
        "radioButton" | "menuItemRadio" => UIA_RadioButtonControlTypeId,
        "list" | "listBox" | "descriptionList" => UIA_ListControlTypeId,
        "listItem" | "listBoxOption" | "menuListOption" => UIA_ListItemControlTypeId,
        "menu" | "menuListPopup" => UIA_MenuControlTypeId,
        "menuBar" => UIA_MenuBarControlTypeId,
        "menuItem" => UIA_MenuItemControlTypeId,
        "staticText" | "inlineTextBox" | "heading" | "labelText" => UIA_TextControlTypeId,
        "image" | "svgRoot" | "canvas" => UIA_ImageControlTypeId,
        "table" | "treeGrid" => UIA_TableControlTypeId,
        "grid" => UIA_DataGridControlTypeId,
        "row" | "cell" | "gridCell" => UIA_DataItemControlTypeId,
        "columnHeader" | "rowHeader" => UIA_HeaderItemControlTypeId,
        "tab" => UIA_TabItemControlTypeId,
        "tabList" => UIA_TabControlTypeId,
        "slider" => UIA_SliderControlTypeId,
        "spinButton" => UIA_SpinnerControlTypeId,
        "progressIndicator" | "meter" => UIA_ProgressBarControlTypeId,
        "toolbar" => UIA_ToolBarControlTypeId,
        "tooltip" => UIA_ToolTipControlTypeId,
        "separator" => UIA_SeparatorControlTypeId,
        "splitter" => UIA_ThumbControlTypeId,
        "tree" => UIA_TreeControlTypeId,
        "treeItem" => UIA_TreeItemControlTypeId,
        "scrollBar" => UIA_ScrollBarControlTypeId,
        "iframe" | "iframePresentational" | "tabPanel" | "dialog" | "alertDialog" => UIA_PaneControlTypeId,
        _ => UIA_GroupControlTypeId,
    }
}

/// A landmark's type and, for a custom one, its name.
fn landmark(role: &str) -> Option<(UIA_LANDMARKTYPE_ID, &'static str)> {
    Some(match role {
        "main" => (UIA_MainLandmarkTypeId, ""),
        "navigation" => (UIA_NavigationLandmarkTypeId, ""),
        "search" => (UIA_SearchLandmarkTypeId, ""),
        "form" => (UIA_FormLandmarkTypeId, ""),
        "banner" | "header" => (UIA_CustomLandmarkTypeId, "banner"),
        "contentInfo" | "footer" => (UIA_CustomLandmarkTypeId, "content information"),
        "complementary" => (UIA_CustomLandmarkTypeId, "complementary"),
        "region" => (UIA_CustomLandmarkTypeId, "region"),
        _ => return None,
    })
}

fn property(ax: &Ax, r: Ref, id: UIA_PROPERTY_ID) -> VARIANT {
    let Some(n) = ax.node(r) else { return VARIANT::default() };
    let s = |v: &str| VARIANT::from(BSTR::from(v));
    let in_view = || {
        let (b, v) = (ax.bounds(r), ax.root().map(|x| ax.bounds(x)).unwrap_or_default());
        b[0] < v[0] + v[2] && b[1] < v[1] + v[3] && b[0] + b[2] > v[0] && b[1] + b[3] > v[1]
    };
    let plain = matches!(n.role.as_str(), "genericContainer" | "group" | "sectionWithoutName" | "none") && n.name.is_empty();
    match id {
        UIA_ControlTypePropertyId => VARIANT::from(control_type(ax, r).0),
        UIA_LocalizedControlTypePropertyId if n.role == "heading" => s("heading"),
        UIA_LocalizedControlTypePropertyId if n.role == "paragraph" => s("paragraph"),
        UIA_NamePropertyId => s(&n.name),
        UIA_AutomationIdPropertyId if !n.html_id.is_empty() => s(&n.html_id),
        UIA_HelpTextPropertyId | UIA_FullDescriptionPropertyId if !n.description.is_empty() => s(&n.description),
        UIA_AriaRolePropertyId => s(&n.role),
        UIA_IsKeyboardFocusablePropertyId => VARIANT::from(n.has("focusable") || ax.focus() == Some(r)),
        UIA_HasKeyboardFocusPropertyId => VARIANT::from(ax.focus() == Some(r)),
        UIA_IsEnabledPropertyId => VARIANT::from(n.restriction != "disabled"),
        UIA_IsOffscreenPropertyId => VARIANT::from(n.has("invisible") || !in_view()),
        UIA_IsPasswordPropertyId => VARIANT::from(n.has("protected")),
        UIA_IsRequiredForFormPropertyId => VARIANT::from(n.has("required")),
        UIA_IsControlElementPropertyId | UIA_IsContentElementPropertyId => VARIANT::from(!plain),
        UIA_IsDialogPropertyId => VARIANT::from(matches!(n.role.as_str(), "dialog" | "alertDialog")),
        UIA_HeadingLevelPropertyId => {
            let level = if n.role == "heading" { n.level.clamp(0, 9) as i32 } else { 0 };
            VARIANT::from(HeadingLevel_None.0 + level)
        }
        UIA_LandmarkTypePropertyId => landmark(&n.role).map(|l| VARIANT::from(l.0 .0)).unwrap_or_default(),
        UIA_LocalizedLandmarkTypePropertyId => landmark(&n.role).filter(|l| !l.1.is_empty()).map(|l| s(l.1)).unwrap_or_default(),
        UIA_LiveSettingPropertyId => VARIANT::from(match n.live.as_str() {
            "polite" => Polite.0,
            "assertive" => Assertive.0,
            _ => 0,
        }),
        UIA_PositionInSetPropertyId if n.pos_in_set > 0 => VARIANT::from(n.pos_in_set as i32),
        UIA_SizeOfSetPropertyId if n.set_size > 0 => VARIANT::from(n.set_size as i32),
        UIA_LevelPropertyId if n.level > 0 && n.role != "heading" => VARIANT::from(n.level as i32),
        _ => VARIANT::default(),
    }
}

/// Patterns a node supports.
fn supports(ax: &Ax, r: Ref, id: UIA_PATTERN_ID) -> bool {
    let Some(n) = ax.node(r) else { return false };
    let role = n.role.as_str();
    let expandable = n.has("expanded") || n.has("collapsed") || matches!(role, "popUpButton" | "comboBoxSelect" | "comboBoxMenuButton" | "textFieldWithComboBox");
    match id {
        UIA_InvokePatternId => {
            n.toggle().is_none()
                && !expandable
                && n.selected.is_none()
                && (matches!(role, "button" | "link" | "menuItem") || matches!(n.verb.as_str(), "click" | "press" | "jump" | "activate" | "open"))
        }
        UIA_TogglePatternId => n.toggle().is_some(),
        UIA_ExpandCollapsePatternId => expandable,
        UIA_ValuePatternId => n.field() || n.has("editable") && n.has("richlyEditable") || matches!(role, "comboBoxSelect" | "popUpButton" | "slider" | "spinButton" | "link"),
        UIA_SelectionItemPatternId => n.selected.is_some() || matches!(role, "radioButton" | "menuItemRadio"),
        UIA_SelectionPatternId => matches!(role, "listBox" | "tabList" | "tree" | "grid" | "treeGrid" | "radioGroup" | "menuListPopup"),
        UIA_ScrollPatternId => n.scrollable,
        UIA_TextPatternId => Some(r) == ax.root() || n.field(),
        UIA_ScrollItemPatternId | UIA_LegacyIAccessiblePatternId => true,
        _ => false,
    }
}

/// The parts every provider shares, on node `r` of window `key`.
fn get_property(key: isize, node: Option<Ref>, id: UIA_PROPERTY_ID) -> Result<VARIANT> {
    let p = pages();
    let ax = p.get(&key).ok_or_else(gone)?;
    match node.or_else(|| ax.root()) {
        Some(r) => Ok(property(ax, r, id)),
        // No tree yet: the window's host provider answers.
        None => Ok(VARIANT::default()),
    }
}

fn get_pattern(key: isize, node: Option<Ref>, id: UIA_PATTERN_ID) -> Result<IUnknown> {
    let p = pages();
    let ax = p.get(&key).ok_or_else(gone)?;
    let Some(r) = node.or_else(|| ax.root()) else { return none() };
    if supports(ax, r, id) {
        Ok(Elem { key, node: r }.into())
    } else {
        none()
    }
}

fn navigate(key: isize, node: Option<Ref>, dir: NavigateDirection) -> Result<IRawElementProviderFragment> {
    let p = pages();
    let ax = p.get(&key).ok_or_else(gone)?;
    let Some(me) = node.or_else(|| ax.root()) else { return none() };
    let to = match dir {
        NavigateDirection_Parent => node.and_then(|n| ax.parent(n)),
        NavigateDirection_FirstChild => ax.children(me).first().copied(),
        NavigateDirection_LastChild => ax.children(me).last().copied(),
        NavigateDirection_NextSibling | NavigateDirection_PreviousSibling if node.is_some() => ax.parent(me).and_then(|parent| {
            let sib = ax.children(parent);
            let i = sib.iter().position(|&x| x == me)?;
            if dir == NavigateDirection_NextSibling { sib.get(i + 1).copied() } else { i.checked_sub(1).and_then(|j| sib.get(j).copied()) }
        }),
        _ => None,
    };
    match to {
        Some(t) => Ok(fragment(key, ax, t)),
        None => none(),
    }
}

fn rect(key: isize, node: Option<Ref>) -> Result<UiaRect> {
    let o = origin(key);
    let p = pages();
    let ax = p.get(&key).ok_or_else(gone)?;
    let Some(r) = node.or_else(|| ax.root()) else { return Ok(UiaRect::default()) };
    let b = ax.bounds(r);
    Ok(UiaRect { left: o.x as f64 + b[0], top: o.y as f64 + b[1], width: b[2], height: b[3] })
}

fn rid(key: isize, node: Option<Ref>) -> Result<*mut SAFEARRAY> {
    let mut p = pages();
    let ax = p.get_mut(&key).ok_or_else(gone)?;
    match node {
        Some(r) if ax.node(r).is_some() => array(VT_I4, &runtime_id(ax, r)),
        Some(_) => Err(uia_err(UIA_E_ELEMENTNOTAVAILABLE)),
        // The root's id is its window's.
        None => Ok(std::ptr::null_mut()),
    }
}

/// The root: the page's document, whichever it is now, in the input window.
#[implement(IRawElementProviderSimple, IRawElementProviderFragment, IRawElementProviderFragmentRoot)]
struct Root {
    key: isize,
}

impl IRawElementProviderSimple_Impl for Root_Impl {
    fn ProviderOptions(&self) -> Result<ProviderOptions> {
        Ok(ProviderOptions_ServerSideProvider)
    }
    fn GetPatternProvider(&self, id: UIA_PATTERN_ID) -> Result<IUnknown> {
        get_pattern(self.key, None, id)
    }
    fn GetPropertyValue(&self, id: UIA_PROPERTY_ID) -> Result<VARIANT> {
        get_property(self.key, None, id)
    }
    fn HostRawElementProvider(&self) -> Result<IRawElementProviderSimple> {
        // SAFETY: the window's own provider.
        unsafe { UiaHostProviderFromHwnd(HWND(self.key as _)) }
    }
}

impl IRawElementProviderFragment_Impl for Root_Impl {
    fn Navigate(&self, dir: NavigateDirection) -> Result<IRawElementProviderFragment> {
        navigate(self.key, None, dir)
    }
    fn GetRuntimeId(&self) -> Result<*mut SAFEARRAY> {
        rid(self.key, None)
    }
    fn BoundingRectangle(&self) -> Result<UiaRect> {
        rect(self.key, None)
    }
    fn GetEmbeddedFragmentRoots(&self) -> Result<*mut SAFEARRAY> {
        Ok(std::ptr::null_mut())
    }
    fn SetFocus(&self) -> Result<()> {
        let r = pages().get(&self.key).and_then(|ax| ax.root()).ok_or_else(gone)?;
        queue(self.key, Act::Focus(r))
    }
    fn FragmentRoot(&self) -> Result<IRawElementProviderFragmentRoot> {
        Ok(Root { key: self.key }.into())
    }
}

impl IRawElementProviderFragmentRoot_Impl for Root_Impl {
    fn ElementProviderFromPoint(&self, x: f64, y: f64) -> Result<IRawElementProviderFragment> {
        let o = origin(self.key);
        let p = pages();
        let ax = p.get(&self.key).ok_or_else(gone)?;
        let Some(root) = ax.root() else { return none() };
        match ax.hit(root, x - o.x as f64, y - o.y as f64) {
            Some(h) => Ok(fragment(self.key, ax, h)),
            None => none(),
        }
    }
    fn GetFocus(&self) -> Result<IRawElementProviderFragment> {
        let p = pages();
        let ax = p.get(&self.key).ok_or_else(gone)?;
        match ax.focus().filter(|&f| Some(f) != ax.root()) {
            Some(f) => Ok(fragment(self.key, ax, f)),
            None => none(),
        }
    }
}

/// A node below the root; also each pattern's provider (the root's too).
#[implement(
    IRawElementProviderSimple,
    IRawElementProviderFragment,
    IInvokeProvider,
    IToggleProvider,
    IExpandCollapseProvider,
    IValueProvider,
    ISelectionItemProvider,
    ISelectionProvider,
    IScrollItemProvider,
    IScrollProvider,
    ITextProvider,
    ILegacyIAccessibleProvider
)]
struct Elem {
    key: isize,
    node: Ref,
}

impl Elem_Impl {
    fn with<T>(&self, f: impl FnOnce(&mut Ax, Ref) -> T) -> Result<T> {
        let mut p = pages();
        let ax = p.get_mut(&self.key).ok_or_else(gone)?;
        if ax.node(self.node).is_none() {
            return Err(uia_err(UIA_E_ELEMENTNOTAVAILABLE));
        }
        Ok(f(ax, self.node))
    }

    fn act(&self, act: Act) -> Result<()> {
        queue(self.key, act)
    }

    fn range(&self, s: Anchor, e: Anchor) -> ITextRangeProvider {
        Range { key: self.key, scope: self.node, ends: Mutex::new((s, e)) }.into()
    }

    fn scroll_info(&self) -> Result<([f64; 4], (f64, f64), [f64; 4])> {
        self.with(|ax, r| {
            let n = ax.node(r).cloned().unwrap_or_default();
            (n.scroll_range, n.scroll, ax.bounds(r))
        })
    }
}

impl IRawElementProviderSimple_Impl for Elem_Impl {
    fn ProviderOptions(&self) -> Result<ProviderOptions> {
        Ok(ProviderOptions_ServerSideProvider)
    }
    fn GetPatternProvider(&self, id: UIA_PATTERN_ID) -> Result<IUnknown> {
        get_pattern(self.key, Some(self.node), id)
    }
    fn GetPropertyValue(&self, id: UIA_PROPERTY_ID) -> Result<VARIANT> {
        get_property(self.key, Some(self.node), id)
    }
    fn HostRawElementProvider(&self) -> Result<IRawElementProviderSimple> {
        none()
    }
}

impl IRawElementProviderFragment_Impl for Elem_Impl {
    fn Navigate(&self, dir: NavigateDirection) -> Result<IRawElementProviderFragment> {
        navigate(self.key, Some(self.node), dir)
    }
    fn GetRuntimeId(&self) -> Result<*mut SAFEARRAY> {
        rid(self.key, Some(self.node))
    }
    fn BoundingRectangle(&self) -> Result<UiaRect> {
        rect(self.key, Some(self.node))
    }
    fn GetEmbeddedFragmentRoots(&self) -> Result<*mut SAFEARRAY> {
        Ok(std::ptr::null_mut())
    }
    fn SetFocus(&self) -> Result<()> {
        self.act(Act::Focus(self.node))
    }
    fn FragmentRoot(&self) -> Result<IRawElementProviderFragmentRoot> {
        Ok(Root { key: self.key }.into())
    }
}

impl IInvokeProvider_Impl for Elem_Impl {
    fn Invoke(&self) -> Result<()> {
        self.act(Act::Activate(self.node))
    }
}

impl IToggleProvider_Impl for Elem_Impl {
    fn Toggle(&self) -> Result<()> {
        self.act(Act::Activate(self.node))
    }
    fn ToggleState(&self) -> Result<ToggleState> {
        self.with(|ax, r| ToggleState(ax.node(r).and_then(|n| n.toggle()).unwrap_or(0)))
    }
}

impl IExpandCollapseProvider_Impl for Elem_Impl {
    fn Expand(&self) -> Result<()> {
        self.act(Act::Activate(self.node))
    }
    fn Collapse(&self) -> Result<()> {
        self.act(Act::Activate(self.node))
    }
    fn ExpandCollapseState(&self) -> Result<ExpandCollapseState> {
        self.with(|ax, r| ExpandCollapseState(ax.node(r).map_or(3, |n| n.expand())))
    }
}

impl IValueProvider_Impl for Elem_Impl {
    fn SetValue(&self, val: &PCWSTR) -> Result<()> {
        if self.IsReadOnly()?.as_bool() {
            return Err(uia_err(UIA_E_ELEMENTNOTENABLED));
        }
        // SAFETY: the caller's string.
        let v = unsafe { val.to_string() }.map_err(|_| Error::from(E_INVALIDARG))?;
        self.act(Act::SetValue(self.node, v))
    }
    fn Value(&self) -> Result<BSTR> {
        self.with(|ax, r| BSTR::from(ax.value(r)))
    }
    fn IsReadOnly(&self) -> Result<BOOL> {
        self.with(|ax, r| {
            let n = ax.node(r).cloned().unwrap_or_default();
            let editable = n.field() || n.has("editable") && n.has("richlyEditable");
            BOOL::from(!editable || n.restriction == "readOnly" || n.restriction == "disabled")
        })
    }
}

impl ISelectionItemProvider_Impl for Elem_Impl {
    fn Select(&self) -> Result<()> {
        self.act(Act::Activate(self.node))
    }
    fn AddToSelection(&self) -> Result<()> {
        self.act(Act::Activate(self.node))
    }
    fn RemoveFromSelection(&self) -> Result<()> {
        if self.IsSelected()?.as_bool() { self.act(Act::Activate(self.node)) } else { Ok(()) }
    }
    fn IsSelected(&self) -> Result<BOOL> {
        self.with(|ax, r| BOOL::from(ax.node(r).is_some_and(|n| n.selected == Some(true) || n.checked == "true")))
    }
    fn SelectionContainer(&self) -> Result<IRawElementProviderSimple> {
        let found = self.with(|ax, r| {
            let mut cur = ax.parent(r);
            while let Some(c) = cur {
                if supports(ax, c, UIA_SelectionPatternId) {
                    return Some(simple(self.key, ax, c));
                }
                cur = ax.parent(c);
            }
            None
        })?;
        found.map_or_else(none, Ok)
    }
}

impl ISelectionProvider_Impl for Elem_Impl {
    fn GetSelection(&self) -> Result<*mut SAFEARRAY> {
        let picked = self.with(|ax, r| {
            let mut out = Vec::new();
            let mut stack = ax.children(r);
            while let Some(c) = stack.pop() {
                if ax.node(c).is_some_and(|n| n.selected == Some(true)) {
                    out.push(simple(self.key, ax, c).cast::<IUnknown>());
                }
                stack.extend(ax.children(c));
            }
            out
        })?;
        unknowns(picked.into_iter().collect::<Result<Vec<_>>>()?)
    }
    fn CanSelectMultiple(&self) -> Result<BOOL> {
        self.with(|ax, r| BOOL::from(ax.node(r).is_some_and(|n| n.has("multiselectable"))))
    }
    fn IsSelectionRequired(&self) -> Result<BOOL> {
        Ok(false.into())
    }
}

impl IScrollItemProvider_Impl for Elem_Impl {
    fn ScrollIntoView(&self) -> Result<()> {
        self.act(Act::ScrollIntoView(self.node))
    }
}

/// UIA's scroll amounts as steps: large back, small back, none, large on,
/// small on.
fn steps(a: ScrollAmount) -> i32 {
    match a {
        ScrollAmount_LargeDecrement => -2,
        ScrollAmount_SmallDecrement => -1,
        ScrollAmount_LargeIncrement => 2,
        ScrollAmount_SmallIncrement => 1,
        _ => 0,
    }
}

/// How far along a scroll range is (percent), and what share of it shows.
fn percent(pos: f64, min: f64, max: f64) -> f64 {
    if max > min { ((pos - min) / (max - min) * 100.0).clamp(0.0, 100.0) } else { UIA_ScrollPatternNoScroll }
}

fn view_size(view: f64, min: f64, max: f64) -> f64 {
    if max > min && view > 0.0 { view / (view + max - min) * 100.0 } else { 100.0 }
}

impl IScrollProvider_Impl for Elem_Impl {
    fn Scroll(&self, h: ScrollAmount, v: ScrollAmount) -> Result<()> {
        self.act(Act::ScrollBy(self.node, steps(h), steps(v)))
    }
    fn SetScrollPercent(&self, h: f64, v: f64) -> Result<()> {
        self.act(Act::ScrollTo(self.node, h, v))
    }
    fn HorizontalScrollPercent(&self) -> Result<f64> {
        let (r, s, _) = self.scroll_info()?;
        Ok(percent(s.0, r[0], r[1]))
    }
    fn VerticalScrollPercent(&self) -> Result<f64> {
        let (r, s, _) = self.scroll_info()?;
        Ok(percent(s.1, r[2], r[3]))
    }
    fn HorizontalViewSize(&self) -> Result<f64> {
        let (r, _, b) = self.scroll_info()?;
        Ok(view_size(b[2], r[0], r[1]))
    }
    fn VerticalViewSize(&self) -> Result<f64> {
        let (r, _, b) = self.scroll_info()?;
        Ok(view_size(b[3], r[2], r[3]))
    }
    fn HorizontallyScrollable(&self) -> Result<BOOL> {
        let (r, ..) = self.scroll_info()?;
        Ok((r[1] > r[0]).into())
    }
    fn VerticallyScrollable(&self) -> Result<BOOL> {
        let (r, ..) = self.scroll_info()?;
        Ok((r[3] > r[2]).into())
    }
}

impl ITextProvider_Impl for Elem_Impl {
    fn GetSelection(&self) -> Result<*mut SAFEARRAY> {
        let ends = self.with(|ax, scope| {
            let t = text_of(ax, scope);
            let n = ax.node(scope)?;
            // A field's own selection, else the tree's.
            if let (true, Some((a, b))) = (n.field(), n.text_sel) {
                let (a, b) = (a.max(0) as usize, b.max(0) as usize);
                return Some((t.anchor(t.pos((scope, a))), t.anchor(t.pos((scope, b)))));
            }
            let tree = ax.focused_tree()?;
            let fix = ax.sel_focus.filter(|_| Some(tree) == ax.root_tree);
            let [an, ao, fnode, fo] = ax.trees.get(&tree)?.selection(fix)?;
            let a = t.locate(ax, (tree, an), ao.max(0) as usize)?;
            let b = t.locate(ax, (tree, fnode), fo.max(0) as usize)?;
            Some((t.anchor(a.min(b)), t.anchor(a.max(b))))
        })?;
        let ranges = ends.map(|(a, b)| self.range(a, b).cast::<IUnknown>()).transpose()?;
        unknowns(ranges.into_iter().collect())
    }
    fn GetVisibleRanges(&self) -> Result<*mut SAFEARRAY> {
        let ends = self.with(|ax, scope| {
            let t = text_of(ax, scope);
            let view = ax.root().map(|r| ax.bounds(r)).unwrap_or_default();
            let shown = |p: &&crate::osr_text::Piece| {
                let b = ax.bounds(p.node);
                b[1] < view[1] + view[3] && b[1] + b[3] > view[1]
            };
            let pieces: Vec<_> = t.segs.iter().flat_map(|s| &s.pieces).collect();
            let first = pieces.iter().copied().find(shown).map(|p| p.start);
            let last = pieces.iter().copied().rev().find(shown).map(|p| p.start + p.len);
            let (a, b) = first.zip(last).unwrap_or((0, t.len()));
            (t.anchor(a), t.anchor(b))
        })?;
        unknowns(vec![self.range(ends.0, ends.1).cast()?])
    }
    fn RangeFromChild(&self, child: ComRef<IRawElementProviderSimple>) -> Result<ITextRangeProvider> {
        let child = child.ok()?.cast::<IRawElementProviderFragment>()?;
        // SAFETY: a UIA call on a provider of ours; the array is ours to free.
        let id = unsafe {
            let a = child.GetRuntimeId()?;
            if a.is_null() {
                None
            } else {
                let v = std::slice::from_raw_parts((*a).pvData as *const i32, (*a).rgsabound[0].cElements as usize).get(1).copied();
                let _ = windows::Win32::System::Ole::SafeArrayDestroy(a);
                v
            }
        };
        let ends = self.with(|ax, scope| {
            let t = text_of(ax, scope);
            let r = id.and_then(|u| ax.refs.get(&u).copied()).unwrap_or(scope);
            let (a, b) = t.span(ax, r).unwrap_or((0, 0));
            (t.anchor(a), t.anchor(b))
        })?;
        Ok(self.range(ends.0, ends.1))
    }
    fn RangeFromPoint(&self, point: &UiaPoint) -> Result<ITextRangeProvider> {
        let o = origin(self.key);
        let a = self.with(|ax, scope| {
            let t = text_of(ax, scope);
            t.anchor(t.at_point(ax, point.x - o.x as f64, point.y - o.y as f64))
        })?;
        Ok(self.range(a, a))
    }
    fn DocumentRange(&self) -> Result<ITextRangeProvider> {
        let ends = self.with(|ax, scope| {
            let t = text_of(ax, scope);
            (t.anchor(0), t.anchor(t.len()))
        })?;
        Ok(self.range(ends.0, ends.1))
    }
    fn SupportedTextSelection(&self) -> Result<SupportedTextSelection> {
        Ok(SupportedTextSelection_Single)
    }
}

impl ILegacyIAccessibleProvider_Impl for Elem_Impl {
    fn Select(&self, flags: i32) -> Result<()> {
        if flags & SELFLAG_TAKEFOCUS as i32 != 0 {
            self.act(Act::Focus(self.node))?;
        }
        if flags & SELFLAG_TAKESELECTION as i32 != 0 {
            self.act(Act::Activate(self.node))?;
        }
        Ok(())
    }
    fn DoDefaultAction(&self) -> Result<()> {
        self.act(Act::Activate(self.node))
    }
    fn SetValue(&self, val: &PCWSTR) -> Result<()> {
        IValueProvider_Impl::SetValue(self, val)
    }
    fn GetIAccessible(&self) -> Result<IAccessible> {
        let root = self.with(|ax, r| ax.root() == Some(r))?;
        Ok(Acc { key: self.key, node: (!root).then_some(self.node) }.into())
    }
    fn ChildId(&self) -> Result<i32> {
        self.with(|ax, r| if ax.root() == Some(r) { CHILDID_SELF as i32 } else { ax.child_id(r) })
    }
    fn Name(&self) -> Result<BSTR> {
        self.with(|ax, r| BSTR::from(ax.node(r).map(|n| n.name.as_str()).unwrap_or_default()))
    }
    fn Value(&self) -> Result<BSTR> {
        self.with(|ax, r| BSTR::from(ax.value(r)))
    }
    fn Description(&self) -> Result<BSTR> {
        self.with(|ax, r| BSTR::from(ax.description(r)))
    }
    fn Role(&self) -> Result<u32> {
        self.with(|ax, r| ax.role(r))
    }
    fn State(&self) -> Result<u32> {
        self.with(|ax, r| ax.state(r))
    }
    fn Help(&self) -> Result<BSTR> {
        Ok(BSTR::new())
    }
    fn KeyboardShortcut(&self) -> Result<BSTR> {
        Ok(BSTR::new())
    }
    fn GetSelection(&self) -> Result<*mut SAFEARRAY> {
        unknowns(Vec::new())
    }
    fn DefaultAction(&self) -> Result<BSTR> {
        self.with(|ax, r| BSTR::from(ax.action(r)))
    }
}

/// A span of a Text pattern's text (the document's or a field's).
#[implement(ITextRangeProvider)]
struct Range {
    key: isize,
    scope: Ref,
    ends: Mutex<(Anchor, Anchor)>,
}

fn unit(u: TextUnit) -> Unit {
    match u {
        TextUnit_Character => Unit::Char,
        TextUnit_Format | TextUnit_Word => Unit::Word,
        TextUnit_Line => Unit::Line,
        TextUnit_Paragraph => Unit::Para,
        _ => Unit::Doc,
    }
}

impl Range_Impl {
    /// Run `f` on the text and this range's ends (start ≤ end); it returns
    /// the new ends, if they change.
    fn with<T>(&self, f: impl FnOnce(&mut Ax, &Text, usize, usize) -> (T, Option<(usize, usize)>)) -> Result<T> {
        let mut p = pages();
        let ax = p.get_mut(&self.key).ok_or_else(gone)?;
        if ax.node(self.scope).is_none() {
            return Err(uia_err(UIA_E_ELEMENTNOTAVAILABLE));
        }
        let t = text_of(ax, self.scope);
        let mut ends = self.ends.lock().unwrap_or_else(|e| e.into_inner());
        let (s, e) = (t.pos(ends.0), t.pos(ends.1));
        let (s, e) = (s.min(e), s.max(e));
        let (out, new) = f(ax, &t, s, e);
        if let Some((s, e)) = new {
            *ends = (t.anchor(s), t.anchor(e.max(s)));
        }
        Ok(out)
    }

    fn other(&self, r: ComRef<ITextRangeProvider>) -> Result<(Anchor, Anchor)> {
        let r = r.ok()?;
        // SAFETY: UIA hands a provider back only ranges it made.
        let other: &Range = unsafe { windows::core::AsImpl::as_impl(r) };
        if other.key != self.key || other.scope != self.scope {
            return Err(E_INVALIDARG.into());
        }
        Ok(*other.ends.lock().unwrap_or_else(|e| e.into_inner()))
    }

    fn twin(&self, s: Anchor, e: Anchor) -> ITextRangeProvider {
        Range { key: self.key, scope: self.scope, ends: Mutex::new((s, e)) }.into()
    }
}

impl ITextRangeProvider_Impl for Range_Impl {
    fn Clone(&self) -> Result<ITextRangeProvider> {
        let (s, e) = *self.ends.lock().unwrap_or_else(|e| e.into_inner());
        Ok(self.twin(s, e))
    }
    fn Compare(&self, range: ComRef<ITextRangeProvider>) -> Result<BOOL> {
        let (a, b) = self.other(range)?;
        self.with(|_, t, s, e| (BOOL::from(t.pos(a).min(t.pos(b)) == s && t.pos(a).max(t.pos(b)) == e), None))
    }
    fn CompareEndpoints(&self, end: TextPatternRangeEndpoint, target: ComRef<ITextRangeProvider>, target_end: TextPatternRangeEndpoint) -> Result<i32> {
        let (a, b) = self.other(target)?;
        self.with(|_, t, s, e| {
            let mine = if end == TextPatternRangeEndpoint_Start { s } else { e };
            let (ta, tb) = (t.pos(a).min(t.pos(b)), t.pos(a).max(t.pos(b)));
            let theirs = if target_end == TextPatternRangeEndpoint_Start { ta } else { tb };
            (mine as i32 - theirs as i32, None)
        })
    }
    fn ExpandToEnclosingUnit(&self, u: TextUnit) -> Result<()> {
        self.with(|_, t, s, _| ((), Some(t.expand(unit(u), s))))
    }
    fn FindAttribute(&self, _: UIA_TEXTATTRIBUTE_ID, _: &VARIANT, _: BOOL) -> Result<ITextRangeProvider> {
        none()
    }
    fn FindText(&self, text: &BSTR, backward: BOOL, ignore_case: BOOL) -> Result<ITextRangeProvider> {
        let hit = self.with(|_, t, s, e| (t.find(s, e, &text.to_string(), backward.as_bool(), ignore_case.as_bool()).map(|(a, b)| (t.anchor(a), t.anchor(b))), None))?;
        hit.map_or_else(none, |(a, b)| Ok(self.twin(a, b)))
    }
    fn GetAttributeValue(&self, _: UIA_TEXTATTRIBUTE_ID) -> Result<VARIANT> {
        // SAFETY: a query with no arguments.
        Ok(VARIANT::from(unsafe { UiaGetReservedNotSupportedValue() }?))
    }
    fn GetBoundingRectangles(&self) -> Result<*mut SAFEARRAY> {
        let o = origin(self.key);
        let rects = self.with(|ax, t, s, e| (t.rects(ax, s, e), None))?;
        let flat: Vec<f64> = rects.iter().flat_map(|r| [o.x as f64 + r[0], o.y as f64 + r[1], r[2], r[3]]).collect();
        array(VT_R8, &flat)
    }
    fn GetEnclosingElement(&self) -> Result<IRawElementProviderSimple> {
        let key = self.key;
        let scope = self.scope;
        self.with(|ax, t, s, e| {
            let a = t.seg_at(s).map(|g| g.node);
            let b = t.seg_at(e.saturating_sub(1).max(s)).map(|g| g.node);
            // The nearest exposed node holding both ends, within the scope.
            let mut cur = a.filter(|&x| !ax.ignored(x)).or_else(|| a.and_then(|x| ax.parent(x)));
            while let Some(c) = cur {
                if !ax.is_within(c, scope) {
                    break;
                }
                if b.is_none_or(|b| ax.raw_within(b, c)) {
                    return (simple(key, ax, c), None);
                }
                cur = ax.parent(c);
            }
            (simple(key, ax, scope), None)
        })
    }
    fn GetText(&self, max: i32) -> Result<BSTR> {
        self.with(|_, t, s, e| {
            let e = if max >= 0 { e.min(s + max as usize) } else { e };
            (BSTR::from(t.string(s, e)), None)
        })
    }
    fn Move(&self, u: TextUnit, count: i32) -> Result<i32> {
        self.with(|_, t, s, e| {
            let (s, e, moved) = t.move_range(unit(u), s, e, count);
            (moved, Some((s, e)))
        })
    }
    fn MoveEndpointByUnit(&self, end: TextPatternRangeEndpoint, u: TextUnit, count: i32) -> Result<i32> {
        self.with(|_, t, s, e| {
            let start = end == TextPatternRangeEndpoint_Start;
            let (p, moved) = t.move_end(unit(u), if start { s } else { e }, count);
            // Crossing the other end collapses the range there.
            let ends = if start { (p, e.max(p)) } else { (s.min(p), p) };
            (moved, Some(ends))
        })
    }
    fn MoveEndpointByRange(&self, end: TextPatternRangeEndpoint, target: ComRef<ITextRangeProvider>, target_end: TextPatternRangeEndpoint) -> Result<()> {
        let (a, b) = self.other(target)?;
        self.with(|_, t, s, e| {
            let (ta, tb) = (t.pos(a).min(t.pos(b)), t.pos(a).max(t.pos(b)));
            let p = if target_end == TextPatternRangeEndpoint_Start { ta } else { tb };
            let ends = if end == TextPatternRangeEndpoint_Start { (p, e.max(p)) } else { (s.min(p), p) };
            ((), Some(ends))
        })
    }
    fn Select(&self) -> Result<()> {
        let act = self.with(|_, t, s, e| {
            let (a, b) = (t.anchor(s), t.anchor(e));
            // A range ending at the start of the next run ends at the end
            // of the one before.
            let b = if b.1 == 0 && e > s { t.seg_at(e.saturating_sub(1)).map_or(b, |g| (g.node, e - g.start)) } else { b };
            (Act::Select(a.0, a.1, b.0, b.1), None)
        })?;
        queue(self.key, act)
    }
    fn AddToSelection(&self) -> Result<()> {
        Err(uia_err(UIA_E_INVALIDOPERATION))
    }
    fn RemoveFromSelection(&self) -> Result<()> {
        Err(uia_err(UIA_E_INVALIDOPERATION))
    }
    fn ScrollIntoView(&self, _: BOOL) -> Result<()> {
        let node = self.with(|_, t, s, _| (t.seg_at(s).map(|g| g.node), None))?;
        queue(self.key, Act::ScrollIntoView(node.unwrap_or(self.scope)))
    }
    fn GetChildren(&self) -> Result<*mut SAFEARRAY> {
        unknowns(Vec::new())
    }
}
