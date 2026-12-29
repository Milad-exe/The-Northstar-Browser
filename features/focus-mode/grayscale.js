// sets the filter on documentElement, removeInsertedCSS resolves but leaves the CSS on
// so tabs stayed black and white after focus mode
const log = require('../log');
const APPLY_JS  = "document.documentElement.style.setProperty('filter','grayscale(100%)','important')";
const REMOVE_JS = "document.documentElement.style.removeProperty('filter')";

function applyGrayscale(wc) {
    try { wc.executeJavaScript(APPLY_JS, true).catch(() => {}); } catch (e) { log.debug('grayscale', 'applyGrayscale', e); }
}
function removeGrayscale(wc) {
    try { wc.executeJavaScript(REMOVE_JS, true).catch(() => {}); } catch (e) { log.debug('grayscale', 'removeGrayscale', e); }
}

module.exports = { applyGrayscale, removeGrayscale };
