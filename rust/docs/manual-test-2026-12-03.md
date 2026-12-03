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
