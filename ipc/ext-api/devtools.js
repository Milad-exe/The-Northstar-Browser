'use strict';
/**
 * chrome.devtools. The polyfill only installs the namespace on a devtools_page,
 * but the raw bridge reaches every extension page and worker — so the sender
 * itself must be a devtools_page view we loaded (features/devtools-ext.js).
 */
const log = require('../../features/log');
const devtoolsExt = require('../../features/devtools-ext');

module.exports = ({ handle, needId, focusedWindow, windowManager }) => {
    const activeWindow = () => focusedWindow() || windowManager.getAllWindows?.()[0] || null;
    const needDevtoolsPage = (e) => {
        if (!devtoolsExt.isHostSender(e?.sender))
            throw new Error('chrome.devtools is only available to a devtools_page');
    };
    handle('ext:devtools.eval', async (_e, { expression } = {}) => {
        needDevtoolsPage(_e);
        const wc = devtoolsExt.inspectedTab(activeWindow());
        if (!wc)
            return { value: undefined, error: 'no inspected tab' };
        try { return { value: await wc.executeJavaScript(String(expression), true) }; }
        catch (err) { return { value: undefined, error: String(err && err.message || err) }; }
    });
    handle('ext:devtools.reload', (_e, { ignoreCache } = {}) => {
        needDevtoolsPage(_e);
        const wc = devtoolsExt.inspectedTab(activeWindow());
        try { ignoreCache ? wc?.reloadIgnoringCache() : wc?.reload(); }
        catch (e) { log.debug('extensions', 'devtools reload', e); }
        return true;
    });
    handle('ext:devtools.createPanel', (_e, panel = {}) => { needDevtoolsPage(_e); return devtoolsExt.registerPanel(needId(_e), panel); });
};
