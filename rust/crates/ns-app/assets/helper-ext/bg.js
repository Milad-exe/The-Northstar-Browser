// Northstar's own helper extension (features/extensions/helper.rs). The
// browser drives it from a hidden page of its own; this worker only brings
// the installed extensions in line with the browser's list when the engine
// starts (state.json, written by the browser on every change), before the
// browser's first page can.
const sync = () =>
  fetch('state.json')
    .then((r) => r.json())
    .then(async (s) => {
      for (const [id, on] of Object.entries(s.enabled || {})) {
        try {
          const e = await chrome.management.get(id);
          if (e.enabled !== on) await chrome.management.setEnabled(id, on);
        } catch (err) {
          console.warn('[northstar helper] ' + id + ': ' + (err && err.message));
        }
      }
    })
    .catch((err) => console.warn('[northstar helper] state: ' + err));
chrome.runtime.onStartup.addListener(sync);
chrome.runtime.onInstalled.addListener(sync);
