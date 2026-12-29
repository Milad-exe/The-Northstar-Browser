// a warning page for bad certificates, by default Electron just cancels the load
// accepting is per host + fingerprint, so a different bad cert on the same host warns again
// memory only, gone after a restart
'use strict';
const path = require('path');
const log = require('./log');
const i18n = require('./i18n');
const { resolveAppFile } = require('../app-paths');

// `${host}|${fingerprint}` -> true
const accepted = new Map();

const keyFor = (host, fingerprint) => `${host || ''}|${fingerprint || ''}`;

// i18n keys, not text, so the warning gets translated too
const EXPLANATIONS = {
    'net::ERR_CERT_DATE_INVALID': 'date',
    'net::ERR_CERT_AUTHORITY_INVALID': 'authority',
    'net::ERR_CERT_COMMON_NAME_INVALID': 'name',
    'net::ERR_CERT_REVOKED': 'revoked',
    'net::ERR_CERT_WEAK_SIGNATURE_ALGORITHM': 'weak',
    'net::ERR_CERT_SYMANTEC_LEGACY': 'authority',
};

function explain(error) {
    const kind = EXPLANATIONS[error] || 'generic';
    return [i18n.t(`cert.err.${kind}.title`), i18n.t(`cert.err.${kind}.detail`)];
}

function isAccepted(host, fingerprint) {
    return accepted.get(keyFor(host, fingerprint)) === true;
}

function accept(host, fingerprint) {
    if (!host)
        return;
    accepted.set(keyFor(host, fingerprint), true);
    log.warn('cert', `user accepted an untrusted certificate for ${host}`);
}

function clear() {
    accepted.clear();
}

function showWarning(wc, { url, error, certificate }) {
    if (!wc || wc.isDestroyed())
        return;
    let host = '';
    try { host = new URL(url).host; }
    catch (e) { log.debug('cert-errors', 'showWarning', e); }
    const [title, detail] = explain(error);
    const params = new URLSearchParams({
        url: url || '',
        host,
        error: error || '',
        title,
        detail,
        issuer: certificate?.issuerName || '',
        subject: certificate?.subjectName || '',
        fingerprint: certificate?.fingerprint || '',
        validFrom: certificate?.validStart ? new Date(certificate.validStart * 1000).toISOString() : '',
        validTo: certificate?.validExpiry ? new Date(certificate.validExpiry * 1000).toISOString() : '',
    });
    try {
        wc.loadFile(resolveAppFile('renderer/CertWarning/index.html'), { search: '?' + params.toString() });
    }
    catch (e) {
        log.error('cert', 'could not show the certificate warning', e);
    }
}

// fires for every webContents, so tabs, glances and split panes are covered
function register(app) {
    app.on('certificate-error', (event, wc, url, error, certificate, callback) => {
        let host = '';
        try { host = new URL(url).host; }
        catch (e) { log.debug('cert-errors', 'register', e); }
        event.preventDefault();
        if (isAccepted(host, certificate?.fingerprint)) {
            callback(true);
            return;
        }
        log.warn('cert', `${error} for ${host}`);
        callback(false);
        // only for the page itself, a failed image shouldn't replace what you're reading
        let current = '';
        try { current = wc.getURL(); }
        catch (e) { log.debug('cert-errors', 'register', e); }
        const isMainFrame = !current || current === url || !current.startsWith('http');
        if (isMainFrame)
            showWarning(wc, { url, error, certificate });
    });
}

module.exports = { register, accept, isAccepted, clear, explain };
