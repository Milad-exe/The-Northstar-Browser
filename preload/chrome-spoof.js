"use strict";
// runs in every frame before the page's scripts, and patches the main world to match our user agent
// Cloudflare treats a browser that only reports "Chromium" as headless, so
// userAgentData lists "Northstar" too
// window.chrome has to exist, an empty plugins list looks automated, and
// `process` can't leak into the page
// leave navigator.webdriver alone, it's already false and redefining it is detectable
(function () {
    'use strict';
    // web pages only, in extension pages this breaks the real chrome.* bindings ("Failed to
    // create API on Chrome object")
    if (location.protocol !== 'http:' && location.protocol !== 'https:')
        return;
    // the store gets native webstore bindings, replacing window.chrome breaks those too
    if (location.hostname === 'chromewebstore.google.com' ||
        location.hostname === 'chrome.google.com')
        return;
    const CHROME_MAJOR = (process.versions.chrome || '140.0.0.0').split('.')[0];
    const CHROME_FULL = `${CHROME_MAJOR}.0.0.0`;
    const uaPlatform = ({
        darwin: 'macOS',
        win32: 'Windows',
    })[process.platform] || 'Linux';
    const uaArch = process.arch === 'arm64' ? 'arm' : 'x86';
    const mainWorldScript = `(function () {
  'use strict';

  // ── 1. navigator.userAgentData → engine + browser brands ──────────────────
  // Must match the Sec-CH-UA header (features/user-agent.js brands()): the
  // engine and this browser. Never "Google Chrome" — see the note there.
  try {
    const brands = [
      { brand: 'Chromium',    version: '${CHROME_MAJOR}' },
      { brand: 'Northstar',   version: '${CHROME_MAJOR}' },
      { brand: 'Not=A?Brand', version: '24' },
    ];
    const fullVersionList = brands.map(b => ({
      brand: b.brand,
      version: b.brand === 'Not=A?Brand' ? '24.0.0.0' : '${CHROME_FULL}',
    }));
    const uaData = {
      brands,
      mobile: false,
      platform: '${uaPlatform}',
      getHighEntropyValues(hints) {
        const all = {
          architecture:    '${uaArch}',
          bitness:         '64',
          brands,
          fullVersionList,
          mobile:          false,
          model:           '',
          platform:        '${uaPlatform}',
          platformVersion: '${uaPlatform === 'Windows' ? '15.0.0' : '13.0.0'}',
          uaFullVersion:   '${CHROME_FULL}',
          wow64:           false,
        };
        const out = { brands, mobile: false, platform: '${uaPlatform}' };
        (hints || []).forEach(h => { if (h in all) out[h] = all[h]; });
        return Promise.resolve(out);
      },
      toJSON() { return { brands, mobile: false, platform: '${uaPlatform}' }; },
    };
    Object.defineProperty(navigator, 'userAgentData', {
      get: () => uaData,
      configurable: true,
      enumerable: false,
    });
  } catch (_) {}

  // ── 2. window.chrome — must exist like in real Chrome ─────────────────────
  try {
    if (!window.chrome || !window.chrome.runtime) {
      const existing = window.chrome || {};
      const chromeObj = Object.assign({}, existing, {
        app: existing.app || {
          isInstalled: false,
          InstallState: { DISABLED: 'disabled', INSTALLED: 'installed', NOT_INSTALLED: 'not_installed' },
          RunningState: { CANNOT_RUN: 'cannot_run', READY_TO_RUN: 'ready_to_run', RUNNING: 'running' },
        },
        runtime: existing.runtime || {},
      });
      Object.defineProperty(window, 'chrome', {
        get: () => chromeObj,
        configurable: true,
        enumerable: true,
      });
    }
  } catch (_) {}

  // ── 3. navigator.plugins — non-empty list ─────────────────────────────────
  // An empty plugins list is a well-known automation/headless signal.
  // Chrome ships its internal PDF viewer plugins, so we mimic that.
  try {
    if (!navigator.plugins || navigator.plugins.length === 0) {
      const plugins = [
        { name: 'PDF Viewer',        filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1 },
        { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format', length: 1 },
      ];
      Object.defineProperty(navigator, 'plugins', {
        get: () => Object.assign(plugins, {
          item:      (i)    => plugins[i] || null,
          namedItem: (name) => plugins.find(p => p.name === name) || null,
          refresh:   ()     => {},
        }),
        configurable: true,
        enumerable: true,
      });
    }
  } catch (_) {}

  // ── 4. Mask process.versions.electron ─────────────────────────────────────
  try {
    if (typeof process !== 'undefined' && process.versions && process.versions.electron) {
      Object.defineProperty(window, 'process', {
        get: () => undefined,
        configurable: false,
        enumerable: false,
      });
    }
  } catch (_) {}

})();`;
    // not subject to the page's CSP, strict sites block an inline <script>
    let injected = false;
    try {
        const { webFrame } = require('electron');
        if (webFrame && typeof webFrame.executeJavaScript === 'function') {
            webFrame.executeJavaScript(mainWorldScript);
            injected = true;
        }
    }
    catch (_) { }
    if (!injected) {
        try {
            const s = document.createElement('script');
            s.textContent = mainWorldScript;
            (document.head || document.documentElement).appendChild(s);
            s.remove();
        }
        catch (_) { }
    }
})();
