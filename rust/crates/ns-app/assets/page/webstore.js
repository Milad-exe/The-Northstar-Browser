// The extension store's own install button (electron-chrome-web-store's
// chrome-web-store.preload, ported): on the store's pages,
// chrome.webstorePrivate and the parts of chrome.management the store uses
// answer from the browser (features/extensions/store.rs) instead of the
// engine's, whose install prompt needs a window kind this browser does not
// have. Its buttons name this browser, not another.
(function () {
  'use strict';
  if (location.origin !== 'https://chromewebstore.google.com') return;
  const ipc = window.__nsBridge && window.__nsBridge.ipcRenderer;
  if (!ipc) return;
  const report = (e) => console.error('[webstore] ' + e);
  const call = (name, ...args) => ipc.invoke('webstore:' + name, ...args);
  const done = (cb, v) => { if (typeof cb === 'function') try { cb(v); } catch (e) { report(e); } return v; };
  const ask = (name, cb, ...args) => call(name, ...args).then((v) => done(cb, v), (e) => { report(e); return done(cb, undefined); });
  const setError = (message) => { chrome.runtime && (chrome.runtime.lastError = message ? { message } : undefined); };

  const Result = {
    ALREADY_INSTALLED: 'already_installed', BLACKLISTED: 'blacklisted', BLOCKED_BY_POLICY: 'blocked_by_policy',
    BLOCKED_FOR_CHILD_ACCOUNT: 'blocked_for_child_account', FEATURE_DISABLED: 'feature_disabled', ICON_ERROR: 'icon_error',
    INSTALL_ERROR: 'install_error', INSTALL_IN_PROGRESS: 'install_in_progress', INVALID_ICON_URL: 'invalid_icon_url',
    INVALID_ID: 'invalid_id', LAUNCH_IN_PROGRESS: 'launch_in_progress', MANIFEST_ERROR: 'manifest_error',
    MISSING_DEPENDENCIES: 'missing_dependencies', SUCCESS: 'success', UNKNOWN_ERROR: 'unknown_error',
    UNSUPPORTED_EXTENSION_TYPE: 'unsupported_extension_type', USER_CANCELLED: 'user_cancelled', USER_GESTURE_REQUIRED: 'user_gesture_required',
  };
  const ExtensionInstallStatus = {
    BLACKLISTED: 'blacklisted', BLOCKED_BY_POLICY: 'blocked_by_policy', CAN_REQUEST: 'can_request', CORRUPTED: 'corrupted',
    CUSTODIAN_APPROVAL_REQUIRED: 'custodian_approval_required', CUSTODIAN_APPROVAL_REQUIRED_FOR_INSTALLATION: 'custodian_approval_required_for_installation',
    DEPRECATED_MANIFEST_VERSION: 'deprecated_manifest_version', DISABLED: 'disabled', ENABLED: 'enabled', FORCE_INSTALLED: 'force_installed',
    INSTALLABLE: 'installable', REQUEST_PENDING: 'request_pending', TERMINATED: 'terminated',
  };
  const MV2DeprecationStatus = { INACTIVE: 'inactive', SOFT_DISABLE: 'soft_disable', WARNING: 'warning' };
  const WebGlStatus = { WEBGL_ALLOWED: 'webgl_allowed', WEBGL_BLOCKED: 'webgl_blocked' };
  const constant = (v) => (cb) => Promise.resolve(done(cb, v));

  let appName = '';
  let queued = false;
  const brand = () => {
    if (queued || !appName) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      for (const node of document.querySelectorAll('span')) {
        if (node.childElementCount === 0 && node.textContent.includes('Chrome')) node.textContent = node.textContent.replace('Chrome', appName);
      }
    });
  };
  new MutationObserver(brand).observe(document, { childList: true, subtree: true });

  const listeners = { installed: new Set(), uninstalled: new Set() };
  const fire = (kind, v) => { for (const fn of listeners[kind]) try { fn(v); } catch (e) { report(e); } };
  const event = (kind) => ({ addListener: (fn) => listeners[kind].add(fn), removeListener: (fn) => listeners[kind].delete(fn), hasListener: (fn) => listeners[kind].has(fn) });

  const webstore = {
    Result, ExtensionInstallStatus, MV2DeprecationStatus, WebGlStatus,
    PromotionType: {},
    async beginInstallWithManifest3(details, cb) {
      let result = Result.UNKNOWN_ERROR;
      try {
        const r = await call('begin-install', { id: details.id, manifest: details.manifest, localizedName: details.localizedName });
        result = r.ok ? Result.SUCCESS : r.canceled ? Result.USER_CANCELLED : Result.INSTALL_ERROR;
        setError(r.ok ? null : r.error || 'Not added');
        if (r.ok) fire('installed', { id: details.id, name: r.name, enabled: true, type: 'extension' });
      } catch (e) { report(e); setError(String(e)); }
      return done(cb, result);
    },
    completeInstall: (id, cb) => Promise.resolve(done(cb, Result.SUCCESS)),
    enableAppLauncher: (enable, cb) => Promise.resolve(done(cb, true)),
    getBrowserLogin: constant(''),
    getStoreLogin: constant(''),
    setStoreLogin: (login, cb) => Promise.resolve(done(cb, true)),
    getExtensionStatus: (id, manifest, cb) => ask('status', cb, id),
    async getFullChromeVersion(cb) {
      const v = await call('version').catch((e) => { report(e); return { version_number: '' }; });
      appName = v.app_name || '';
      delete v.app_name;
      brand();
      return done(cb, v);
    },
    getIsLauncherEnabled: constant(true),
    getMV2DeprecationStatus: constant(MV2DeprecationStatus.SOFT_DISABLE),
    getReferrerChain: constant('EgIIAA=='),
    getWebGLStatus: constant(WebGlStatus.WEBGL_ALLOWED),
    install: (id, silent, cb) => Promise.resolve(done(cb, Result.FEATURE_DISABLED)),
    isInIncognitoMode: constant(false),
    isPendingCustodianApproval: (id, cb) => Promise.resolve(done(cb, false)),
    shouldShowEnterprisePromotionBanner: constant(false),
    logEnterprisePromoShown: constant(undefined),
    onEnterprisePromoClick: constant(undefined),
  };
  const management = {
    onInstalled: event('installed'),
    onUninstalled: event('uninstalled'),
    getAll: (cb) => ask('get-all', cb),
    setEnabled: (id, enabled, cb) => ask('set-enabled', cb, id, enabled),
    async uninstall(id, options, cb) {
      if (typeof options === 'function') { cb = options; options = {}; }
      const ok = await call('uninstall', id).catch((e) => { report(e); return false; });
      if (ok) fire('uninstalled', id);
      setError(ok ? null : 'Not removed');
      return done(cb, undefined);
    },
  };
  const put = (obj, name, value) => { try { Object.defineProperty(obj, name, { value, configurable: true, writable: true, enumerable: true }); } catch (e) { report(e); } };
  // The engine adds `chrome` just after this runs: take over as soon as it
  // is there, before the store's own scripts ask.
  const install = () => {
    if (typeof chrome !== 'object' || !chrome) return false;
    put(chrome, 'webstorePrivate', webstore);
    put(chrome, 'management', Object.assign(Object.create(null), management));
    webstore.getFullChromeVersion();
    return true;
  };
  if (!install()) {
    let tries = 0;
    const retry = () => { if (!install() && ++tries < 500) setTimeout(retry, 0); };
    queueMicrotask(retry);
  }
})();
