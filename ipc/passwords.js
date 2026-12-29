/**
 * IPC handlers — password autofill + save prompt + management.
 *
 * Security: the origin a page can read/save credentials for is derived from the
 * sender's own URL, never trusted from arguments. The plaintext password from a
 * "save?" offer is held only in the main process (per window) and is never sent
 * to the prompt UI — the prompt only shows the origin and username.
 */
const log = require('../features/log');
const store = require('../features/password-store');
const { isTrustedInternalSender } = require('../features/ipc-guard');
const { W_MD } = require('../features/overlay-bounds');
const { definePanel } = require('../features/panel');

const prompt = definePanel({
    name: 'password-prompt',
    field: 'passwordPrompt',
    preload: 'password-prompt-preload.js',
    page: 'renderer/PasswordPrompt/index.html',
    width: W_MD,
    height: 150,
    // It comes while you are signing in, and the page it came from moves on:
    // the offer (the password you just typed) stays until you answer it or
    // press on the page.
    unasked: true,
    stays: true,
    onClose: (wd) => { wd.pendingPassword = null; },
});

function senderOrigin(sender) {
    try {
        const u = new URL(sender.getURL());
        if (u.protocol !== 'http:' && u.protocol !== 'https:')
            return null;
        return u.origin;
    }
    catch {
        return null;
    }
}
function register(ipcMain, { wm }) {
    store.onChanged(() => {
        for (const wd of wm.getAllWindows()) {
            try {
                wd.window.webContents.send('passwords-changed');
            }
            catch (e) { log.debug('passwords', 'register', e); }
        }
    });
    // ── Autofill (called from a tab's content script) ────────────────────────
    ipcMain.handle('passwords-get-for-origin', (_e) => {
        const origin = senderOrigin(_e.sender);
        if (!origin)
            return [];
        return store.getForOrigin(origin);
    });
    // ── Save offer (on login submit) ─────────────────────────────────────────
    ipcMain.handle('passwords-offer', (_e, payload) => {
        const origin = senderOrigin(_e.sender);
        if (!origin)
            return false;
        const username = String(payload?.username || '');
        const password = String(payload?.password || '');
        if (!password)
            return false;
        const state = store.status(origin, username, password);
        if (state === 'exists' || state === 'never')
            return false;
        const wd = wm.getWindowByWebContents(_e.sender);
        if (!wd)
            return false;
        wd.pendingPassword = { origin, username, password };
        prompt.open(wd, { show: (wc) => wc.send('password-prompt-data', { origin, username, mode: state }) });
        return true;
    });
    ipcMain.handle('passwords-save-confirmed', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd?.pendingPassword)
            store.upsert(wd.pendingPassword);
        prompt.close(wd);
        return true;
    });
    ipcMain.handle('passwords-never', (_e) => {
        const wd = wm.getWindowByWebContents(_e.sender);
        if (wd?.pendingPassword)
            store.addNever(wd.pendingPassword.origin);
        prompt.close(wd);
        return true;
    });
    ipcMain.handle('passwords-prompt-close', (_e) => {
        prompt.close(wm.getWindowByWebContents(_e.sender));
        return true;
    });
    // ── Management (settings page) ────────────────────────────────────────────
    // These reveal/mutate stored credentials, so they answer ONLY the app's own
    // trusted internal pages — never web content, never a local file:// page.
    const deny = (channel) => log.warn('passwords', `blocked ${channel} from untrusted sender`);
    ipcMain.handle('passwords-list', (_e) => {
        if (!isTrustedInternalSender(_e.sender)) { deny('passwords-list'); return []; }
        return store.list();
    });
    ipcMain.handle('passwords-reveal', (_e, id) => {
        if (!isTrustedInternalSender(_e.sender)) { deny('passwords-reveal'); return null; }
        return store.getPassword(id);
    });
    ipcMain.handle('passwords-delete', (_e, id) => {
        if (!isTrustedInternalSender(_e.sender)) { deny('passwords-delete'); return false; }
        return store.delete(id);
    });
}

module.exports = { register };