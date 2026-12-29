# renderer/Menu/menu.js

The main menu (the ☰ button's panel), a `WebContentsView` of its own.

Each row in `index.html` names its command with `data-command`. On load the page asks
the command list (`features/commands.js`, over `ipc/commands.js`) for every row's label,
keys, tick and whether it can be used, and fills them in. Picking a row runs the
command by name and closes the menu. To change what a row says or does, change the
command, not this page.

Three things here are the menu's own:

- **Recently closed** hands over to a list menu beside the row (`recently-closed-menu`).
- **Zoom** keeps the menu open and shows the page's level (`menu-zoom`).
- The page reports its card's height, so the view is sized to it and never scrolls.
