# Hands-on test pass — 2026-12-03

The browser was used the way a person uses it: real mouse movement, clicks,
drags, wheel and key presses sent through Windows (`SendInput`, the cursor
really moves), on the release build and then on the fixed dev build, each on a
throwaway profile. Every step was checked against a capture of the real
screen pixels. Windows 11, 150% display scaling, off-screen pages (the
default) unless noted.

## What was found and fixed

| # | What a person saw | Cause | Fix |
|---|---|---|---|
| 1 | On first launch, a few seconds in, a Settings › Import tab jumped in front and took the keyboard from whatever was being typed. | Detecting other browsers takes seconds; the tab then opened active regardless. | It opens in front only while the window still holds its single untouched tab; otherwise in the background (`features/looks.rs`). |
| 2 | Ctrl+W (or ✕) on a window's only tab left an empty window: no tab, a blank card. | Closing a tab never closed its emptied window. | A user's close of the last tab closes the window, as in the Electron build and Chrome (`App::close_tab_by_user`, `ops.rs`). |
| 3 | `localhost:3000` (any host:port without a dot) was searched for instead of opened. | The address test needed a dot. | `localhost[:port]` and bare IPv4 addresses open over `http://`, in both copies of the rule (`renderer/lib/util.js`, `ns-core/src/omnibox.rs`, with tests). |
| 4 | A right-click menu opened two-thirds of the way toward the page's corner, the cursor landing mid-menu. | The engine reports the point in layout pixels; it was divided by the display scale again. | No division, both page modes (`features/panels/ctx.rs`). |
| 5 | After saving a bookmark (★, Enter), the address field kept the keyboard: Page Down did nothing. | Closing the prompt gave the keyboard to the chrome. | Closing the bookmark prompt, a bookmark-bar folder or the theme editor hands the keyboard back to the page (`App::refocus_page`). |
| 6 | After a right-click menu or the main menu closed with Escape, every key went nowhere. | Menus take the keyboard when they open (so arrows/Escape work); nothing gave it back. | When a menu closes itself and still held the keyboard, it goes back to the page — unless the picked item took it (Find in page keeps its bar) (`App::menu_closed`). |
| 7 | Find in page showed "0 of 139" while typing, no match current, until Enter. | The engine names no current match for a new search. | A new search steps onto the first match after the view, as other browsers do while you type (`features/panels/find.rs`). |
| 8 | F11 grew the window but kept the sidebar and toolbar. | F11 only made the window full screen. | F11 gives the page the whole screen, as other browsers do; F11 again restores (`handlers/actions.rs`). |
| 9 | Escape did not leave a video's full screen (YouTube keeps the key). | The key went to the page. | Escape on a page in its own full screen leaves it, whatever the page does (`view.rs`, `ns-engine exit_page_fullscreen`). |
| 10 | A new space showed an empty card with nothing to type into. | Switching to a space with no tab left no tab active. | An empty space opens on a new-tab page, as a new window does (`App::switch_workspace`). |
| 11 | After typing an address and pressing Enter, Space and Page Down did nothing until the page was clicked. | The Ctrl+L fix made every "focus the chrome" take the OS keyboard, and nothing gave it to the page. | Only an explicit ask (Ctrl+L/K, Alt+D, F6, a chrome action from a menu) takes the keyboard (`take_keyboard`); entering an address hands it to the page (`handlers/tabs.rs`). Found by the smoke run's screen-reader focus check. |

Fixed in the same week and re-checked in this pass: Alt+Tab no longer leaves
the chrome over the page; hover labels wait a second, never stick, and the
sidebar handle has none; menus take the keyboard; live search suggestions;
tooltips go away; the profile is kept.

## What was checked and works

- **First launch**: window and new-tab page in about 0.15–0.3 s warm; the
  default-browser banner; typing an address straight away.
- **Tabs**: "+ New tab", Ctrl+T, Ctrl+W, ✕, middle-click to close,
  Ctrl+Shift+T, Ctrl+Tab, Ctrl+1/Ctrl+9 (drawn order), drag to reorder, the
  hover card, the tab menu (pin, mute, duplicate, …), pinning.
- **Address bar**: typing, Enter, Ctrl+L, search for plain words, spaces-only
  does nothing, Escape restores the address, Ctrl+V paste, Alt+Enter to a new
  tab, live suggestions with arrow keys, an expired certificate's warning page.
- **Pages**: links (click, middle-click → background tab next to its opener,
  Ctrl+click, Shift+click → new window), back/forward/reload buttons,
  Alt+Left/Right, F5, wheel, Page Down/End/Home, typing into a page's fields,
  double-click word + Ctrl+C, right-click link and page menus, zoom
  Ctrl+plus/minus/0.
- **Find**: Ctrl+F, typing, Enter / Shift+Enter, from the main menu, Escape.
- **Library**: ★ bookmark + Enter, bookmark bar (Ctrl+Shift+B), History
  (Ctrl+H), Bookmarks (Ctrl+Shift+O).
- **Window**: sidebar toggle, sidebar edge drag, window edge drag resize,
  maximize/restore, Win+Down, F11, Alt (menu bar), Ctrl+N, Ctrl+Shift+N
  (private window), Ctrl+Shift+W, Alt+Tab away and back.
- **Spaces**: new space from the "+" by the space switcher, naming it.
- **Media**: playing a video, K to pause, F to full screen, Escape out, Space.

## Not covered here

- File downloads (they would write into the user's Downloads folder; the
  smoke run covers the download flow).
- Minimizing with the title-bar button and restoring from the taskbar.
- Extensions installed from the store, sign-in to sites, printing.
- Other display scales than 150%, and a second monitor.

## Automated checks

Unit tests pass. The smoke run passes in full with windowed pages (382) and
432 of 434 with off-screen pages: the two that fail are the screen-reader
focus-event checks (`smoke/osr_a11y.rs` 853–855), which fail the same way on
the previous commit on this machine today — the client resolves the event to
the page, not the field — so they are not from these changes.

## Seen, not changed

- After saving a bookmark the address field keeps a focus ring although the
  page has the keyboard (cosmetic).
- The new-tab page can list two tiles for one site (a page and its subpage).

# Follow-up pass (2026-12-04): the items not covered, then the cosmetic ones

Same method: a throwaway profile per run, real OS cursor and keys
(SendInput), a local test site on 127.0.0.1 for downloads, a sign-in form and
a print page. Made-up test credentials only.

## Tested

- **Downloads**: a link download lands in Downloads, the downloads panel
  opens, a second copy of the same name becomes "name (1)".
- **Printing**: Ctrl+P opens the Windows print dialog; Cancel returns to the
  page.
- **Minimize and restore**: the title-bar minimize, then a click on the
  taskbar button; the window comes back and takes clicks and navigation.
- **Sign-in**: a site's sign-in form offers to save the password; Save, then
  on a return visit the fields are filled.
- **Extension from the store** (Dark Reader): "Add to Northstar", the
  confirm, the panel, and after a restart the extension runs.
- **New-tab tiles, toolbar hover, bookmark save** (after the fixes below).

## Found and fixed

- **Print showed "isn't responding"**: the print dialog holds the page, so
  the watchdog saw unanswered input for 15 s and offered to stop the page.
  The watchdog now exempts a page from the moment it prints until it answers
  again (`ns-engine/src/watchdog.rs`).
- **The chrome went stale after minimize and restore**: the address and tab
  rows kept showing the old page. Chromium's native window occlusion check
  marked the chrome hidden; it is disabled (`CalculateNativeWinOcclusion`),
  as the Electron build had it.
- **Keys went nowhere after saving a password**: the prompt kept the
  keyboard after it hid. Any panel that hides while it holds the keyboard now
  hands it back to the page (`hide_overlay` → `hand_back_keyboard`).
- **An extension just added from the store showed in the toolbar, and its
  popup failed** ("blocked by client"), because it only loads at the next
  start. The toolbar now lists only extensions that are loaded; the panel
  row says "Runs after a restart" until then.
- **Edit menu aimed at the page after the chrome took the keyboard back**
  (found by the smoke run once panels hand the keyboard back): the chrome's
  browser never sees the focus leave for a page, so taking it back fired no
  focus event. The chrome taking the keyboard now counts as its focus, and
  a closing panel hands the keyboard back to whichever surface had it before
  (the chrome, the page, or a panel under it), so Edit > Select All from
  the menu bar selects the address field's text, not the page.

## Cosmetic, fixed

- **Address-field ring after saving a bookmark**: the ring now shows only
  while the field itself is focused, or for keyboard focus inside the bar.
- **Two tiles for one site** on the new-tab page: tiles are one per site
  (host without `www.`), showing the site's most-visited page and ranked by
  all its visits (`renderer/lib/util.js` and `ns-core` `most_visited`, with a
  unit test).
- **Toolbar buttons kept their hover look** when the pointer moved straight
  from them onto the page (the chrome never hears the pointer leave a child
  window). The chrome is now told the pointer left when it enters a page.
- **Panel windows carried Chromium's icon**: a page dialog's window, seen
  in a taskbar preview, showed Chromium's logo. Every panel's window now
  gets Northstar's icon.

## Seen, not changed

- The store's "Add to Northstar" button only shows when the window is wide;
  that is the store's layout.
- The extension confirm is a Windows message box, not a Northstar dialog.
- A plain-http loopback site (127.0.0.1) is marked "Not secure", as it is
  in other browsers; its favicon doesn't load in the chrome (the request is
  refused as a private-network fetch).
- The debug build's taskbar button reads "northstar.exe"; the installed
  build shows "Northstar".
- After a menu-bar command, typing doesn't reach the address field until
  it is clicked (the keyboard focus is not restored into the chrome when the
  menu's window closes). The previous build behaved the same.

## Still not covered

- Other display scales than 150% and a second monitor (would need system
  setting changes).
