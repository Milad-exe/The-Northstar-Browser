# Northstar

A quiet desktop browser. This is the language used for tabs and the places they live.

## Places

**Space**:
A named set of tabs with its own look, bookmarks, history and past searches. A window shows one space at a time.
_Avoid_: Workspace, profile (for the space itself)

**Profile**:
A set of site logins that one or more spaces sign in with.
_Avoid_: Space, container, account

**Private window**:
A window in which every tab is private.
_Avoid_: Incognito window

**Folder**:
A named group of tabs inside one space of one window.
_Avoid_: Tab group

## Tabs

**Tab record**:
Everything that makes a tab that tab: its address, history, reading position, space, logins, privacy, pin, folder, custom name and icon.
_Avoid_: Tab state, tab data, snapshot

**Private tab**:
A tab whose logins and history are never saved. A tab is private or normal for its whole life.
_Avoid_: Incognito tab

## Address bar

**Suggestion**:
One row of the list under the address bar: a page you know, an open tab, or a search.
_Avoid_: Result, match

**Past search**:
Something you searched for in this space, kept on your computer and offered again. It goes when that space's history is cleared.
_Avoid_: Search history, recent query

**Completion**:
The rest of a site's address, painted after what you typed. Enter goes to it.
_Avoid_: Ghost text, autofill

**Typed text**:
What you entered in the address bar and haven't gone to yet. It belongs to the tab you typed it in.

## Panels

**Panel**:
A card that opens over the page from the browser itself: the app menu, downloads, site information, a bookmark folder. You press away from it and it is gone.
_Avoid_: Popup, overlay, dropdown

**Offer**:
A panel that comes by itself with something you may want, such as saving a password. It never takes the keyboard from what you are typing.

**Parked request**:
A site's question you pressed away without answering. It waits behind the address bar until you open it or the page goes.
_Avoid_: Dismissed permission

## Extensions

**Extension**:
A program from someone else that adds to the browser. Every space and profile has the same ones, each keeping its own data there. Private tabs and private windows have none.
_Avoid_: Plugin, add-on

**Active tab**:
The tab a window is showing. It is what an extension's button works on. A tab opened behind it is not active, and over Settings or a private tab there is none.
_Avoid_: Current tab, last tab

## Commands

**Command**:
Something you can ask the browser to do, by a key, a menu or the command bar. It has one name, and does the same thing wherever you pick it.
_Avoid_: Action, menu item (for what it does)

**Close other tabs**:
Closing the rest of the space's tabs. Pinned tabs, Essentials and other spaces stay.

## What happens to a tab

**Move**:
Taking an open tab from one window to another. It is the same tab afterwards and was never closed.
_Avoid_: Transfer, detach and recreate

**Tear off**:
A move into a new window made for that tab.
_Avoid_: Detach, pop out

**Duplicate**:
Making a second tab from an open one. The copy shares its history and place, not its pin, custom name or icon.
_Avoid_: Clone

**Reopen**:
Bringing back a tab the user closed, in its own space.
_Avoid_: Restore, undo close

**Restore**:
Bringing back the tabs that were open when the browser last stopped.
_Avoid_: Reopen
