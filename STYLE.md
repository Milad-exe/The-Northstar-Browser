# Style

Write it like you'd post a working snippet on Stack Overflow: casual, short, practical.

## Names

- Say what it is or does, in words you'd search for: `retryCount`, `activeTab`, `parseDate`.
- Functions start with a verb. Booleans read as a yes/no question: `isOpen`, `hasAccess`.
- One word per concept. `CONTEXT.md` has the list, so a Space is `space`, never `profile` or `workspace`.
- A container is a login jar. A Profile is a container the user named.
- No vague names (`data`, `temp`, `handleStuff`) and no grand ones (`UserDataProcessingManager`).
- `id`, `url`, `err`, `req`, `res`, `i`, `idx`, `el`, `btn`, `wc` (webContents) are fine. Don't invent new ones.
- Short names are fine when the whole scope fits on screen.
- Ask before renaming anything another process, file or user sees: IPC channels, preload APIs, saved JSON keys, settings, CSS classes, events.

## Comments

- Most code needs none. Fix the name first.
- One line, a fragment, lowercase start, no full stop. Two or three lines if it's a real gotcha.
- Say why: workarounds, magic numbers, units, ordering, timing, side effects.
- Be blunt about hacks.
- Link the issue or docs if there's a real one. Never make up a link or a reason.
- No banners, numbered steps, em dashes, emojis, edit history or marketing words.
- No docblocks that repeat the name or params.
- Don't name other browsers, unless the code is about them (import does).
- Keep licence headers, tool directives and TODOs that still matter.

## Examples

```js
// before
const breathe = () => new Promise(r => setImmediate(r));
// after
const yieldToEventLoop = () => new Promise(r => setImmediate(r));
```

```js
// before
_successorInWorkspace(index)
// after
_lastUsedTabInSpace(index)
```

```js
// before
// Injecting Referrer-Policy here is the correct approach — setting Referer
// directly in onBeforeSendHeaders is silently ignored since Electron 7.
// after
// Referer set in onBeforeSendHeaders is ignored since Electron 7, so send Referrer-Policy
```

```js
// before
/**
 * Adopt an existing cookie jar as a named Profile: a space that kept its own
 * logins before Profiles existed becomes a Profile of the same name over the
 * SAME partition, so nobody is signed out by the change (profiles.js load()).
 */
// after
// keeps the old partition so nobody gets signed out
```

```js
// before
// ── Sessions ──────────────────────────────────────────────────────────────────
/** Get (creating once) the persistent session for an instance id. */
function get(id) {
// after
function getSession(id) {
```
