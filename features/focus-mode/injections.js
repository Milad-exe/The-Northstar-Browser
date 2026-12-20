// Focus mode injections (grayscale + recommendations + shortform blocking)
//
// The six short-form scripts share one core (saveStyles / restoreStyles /
// lockScroll / refreshActive, the scroll and key blocking, autoplay blocking
// and the next/previous button guard). shortformScript() builds each one from
// that core plus a per-site config, so a fix to the core lands on every site.
// Each script keeps its own guard globals, so two of them on one page (focus
// mode and shortform blocking) never install twice.
const YT_BLOCK_JS = `
(function northstarFocus() {
  if (window.__northstarFocusYT) return;
  window.__northstarFocusYT = true;

  const SELECTORS = [
    '#related',
    '#secondary',
    'ytd-endscreen-element-renderer',
    'ytd-compact-video-renderer',
    '#chips-wrapper',
    'ytd-rich-grid-renderer',
    'ytd-browse[page-subtype="home"]',
  ];

  function hide() {
    SELECTORS.forEach(sel => {
      document.querySelectorAll(sel).forEach(el => {
        el.style.setProperty('display', 'none', 'important');
        el.style.setProperty('visibility', 'hidden', 'important');
      });
    });
  }

  hide();

  const obs = new MutationObserver(hide);
  obs.observe(document.documentElement, { childList: true, subtree: true });
})();
`;

// ── Per-site pieces ──────────────────────────────────────────────────────────
// Bodies of isActivePath() and shouldBlockNav(target), as page-script source.
const YOUTUBE_SHORTS = {
    isActivePath: `
    return location.pathname.startsWith('/shorts');`,
    // YouTube's own up/down buttons, or a next/previous control inside the
    // Shorts player.
    shouldBlockNav: `
    if (!target) return false;
    const id = target.id || '';
    if (id === 'navigation-button-down' || id === 'navigation-button-up') return true;
    if (!target.closest || !target.closest('ytd-shorts')) return false;
    const label = (target.getAttribute('aria-label') || '').toLowerCase();
    return label.includes('next') || label.includes('previous') || label.includes('up') || label.includes('down');`,
    navTargets: 'button,yt-icon-button,a,[role="button"]',
};
const LABELLED_NAV = `
    if (!target) return false;
    const label = (target.getAttribute('aria-label') || '').toLowerCase();
    return label.includes('next') || label.includes('previous') || label.includes('up') || label.includes('down');`;
const TIKTOK = {
    // TikTok's feed is most of the site: any page that plays a video.
    isActivePath: `
    const path = location.pathname || '';
    if (path === '/' || path.startsWith('/@')) return true;
    if (path.startsWith('/foryou') || path.startsWith('/following')) return true;
    if (path.startsWith('/t/') || path.startsWith('/discover')) return true;
    if (path.startsWith('/search') || path.startsWith('/tag') || path.startsWith('/music')) return true;
    return !!document.querySelector('video');`,
    shouldBlockNav: LABELLED_NAV,
    navTargets: 'button,a,[role="button"]',
};
const INSTAGRAM = {
    isActivePath: `
    const path = location.pathname || '';
    return path.startsWith('/reel') || path.startsWith('/reels') || path.startsWith('/explore');`,
    shouldBlockNav: LABELLED_NAV,
    navTargets: 'button,a,[role="button"]',
};

/**
 * A short-form blocking script: while the page is on a short-form feed
 * (isActivePath), scrolling is locked and the keys, wheel, middle-button
 * autoscroll and next/previous buttons that advance the feed are swallowed.
 * Videos never autoplay without a user gesture.
 * @param {{ name: string, guard: string, scrollLockGuard: string, navBlockGuard: string,
 *           isActivePath: string, shouldBlockNav: string, navTargets: string }} site
 */
function shortformScript(site) {
    return `
(function ${site.name}() {
  if (window.${site.guard}) return;
  window.${site.guard} = true;

  const STYLE_KEYS = ['overflow', 'overscroll-behavior', 'height', 'touch-action'];
  const _savedStyles = { root: null, body: null };

  function saveStyles(el, key) {
    if (_savedStyles[key]) return;
    const store = {};
    STYLE_KEYS.forEach(prop => {
      store[prop] = el.style.getPropertyValue(prop) || '';
    });
    _savedStyles[key] = store;
  }

  function restoreStyles(el, key) {
    const store = _savedStyles[key];
    if (store) {
      STYLE_KEYS.forEach(prop => {
        const value = store[prop];
        if (value) el.style.setProperty(prop, value);
        else el.style.removeProperty(prop);
      });
      _savedStyles[key] = null;
      return;
    }
    STYLE_KEYS.forEach(prop => el.style.removeProperty(prop));
  }

  function lockScroll() {
    const root = document.documentElement;
    const body = document.body;
    [[root, 'root'], [body, 'body']].forEach(([el, key]) => {
      if (!el) return;
      saveStyles(el, key);
      el.style.setProperty('overflow', 'hidden', 'important');
      el.style.setProperty('overscroll-behavior', 'none', 'important');
      el.style.setProperty('height', '100%', 'important');
      el.style.setProperty('touch-action', 'none', 'important');
    });
  }

  function unlockScroll() {
    const root = document.documentElement;
    const body = document.body;
    [[root, 'root'], [body, 'body']].forEach(([el, key]) => {
      if (!el) return;
      restoreStyles(el, key);
    });
  }

  function isActivePath() {${site.isActivePath}
  }

  let _active = isActivePath();

  function refreshActive() {
    const next = isActivePath();
    if (next === _active) return;
    _active = next;
    if (_active) lockScroll();
    else unlockScroll();
  }

  function blockEvent(e) {
    if (!_active) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    return false;
  }

  const blockKeys = new Set(['ArrowDown','ArrowUp','PageDown','PageUp','Home','End']);

  function onKeydown(e) {
    if (!_active) return;
    if (blockKeys.has(e.key)) blockEvent(e);
  }

  if (!window.${site.scrollLockGuard}) {
    window.${site.scrollLockGuard} = true;
    document.addEventListener('wheel', blockEvent, { passive: false, capture: true });
    document.addEventListener('touchmove', blockEvent, { passive: false, capture: true });
    document.addEventListener('keydown', onKeydown, true);
    document.addEventListener('mousedown', (e) => { if (e.button === 1) blockEvent(e); }, true);
    document.addEventListener('pointerdown', (e) => { if (e.button === 1) blockEvent(e); }, true);
    document.addEventListener('auxclick', (e) => { if (e.button === 1) blockEvent(e); }, true);
    document.addEventListener('mousemove', (e) => { if (e.buttons & 4) blockEvent(e); }, { passive: false, capture: true });
    document.addEventListener('pointermove', (e) => { if (e.buttons & 4) blockEvent(e); }, { passive: false, capture: true });
  }

  if (!window.__inkAutoplayBlocked) {
    window.__inkAutoplayBlocked = true;
    // _gesture tracks whether the NEXT play() was directly triggered by a user click.
    // Reset whenever a video element appears (player init), so page-load autoplay is blocked
    // even if a navigation gesture window is still open.
    let _gesture = false;
    const _markGesture = () => {
      _gesture = true;
      requestAnimationFrame(() => { _gesture = false; });
    };
    document.addEventListener('click',    _markGesture, { capture: true, passive: true });
    document.addEventListener('keydown',  _markGesture, { capture: true, passive: true });
    document.addEventListener('pointerup',_markGesture, { capture: true, passive: true });
    try {
      const _origPlay = HTMLVideoElement.prototype.play;
      HTMLVideoElement.prototype.play = function() {
        if (!_gesture) return Promise.resolve();
        return _origPlay.apply(this, arguments);
      };
    } catch (e) { }
    function _pauseVid(v) { try { v.removeAttribute('autoplay'); if (!v.paused) v.pause(); } catch (e) { } }
    document.querySelectorAll('video').forEach(_pauseVid);
    // Watch for new videos — pause them AND reset gesture so player init can't ride a navigation click
    new MutationObserver(muts => muts.forEach(m => m.addedNodes.forEach(n => {
      if (!n || n.nodeType !== 1) return;
      if (n.tagName === 'VIDEO') { _gesture = false; _pauseVid(n); }
      else if (n.querySelectorAll) {
        const vids = n.querySelectorAll('video');
        if (vids.length) { _gesture = false; vids.forEach(_pauseVid); }
      }
    }))).observe(document.documentElement, { childList: true, subtree: true });
  }

  function shouldBlockNav(target) {${site.shouldBlockNav}
  }

  function onNavClick(e) {
    if (!_active) return;
    const target = e.target && e.target.closest ? e.target.closest('${site.navTargets}') : null;
    if (!shouldBlockNav(target)) return;
    blockEvent(e);
  }

  if (!window.${site.navBlockGuard}) {
    window.${site.navBlockGuard} = true;
    document.addEventListener('click', onNavClick, true);
    document.addEventListener('pointerdown', onNavClick, true);
  }

  function block() {
    refreshActive();
    if (_active) lockScroll();
  }
  block();
  setInterval(refreshActive, 500);
  new MutationObserver(block).observe(document.documentElement, { childList: true, subtree: true });
})();
`;
}

// Focus mode (recommendations hidden too) on a short-form page.
const YT_SHORTS_BLOCK_JS = shortformScript({
    ...YOUTUBE_SHORTS,
    name: 'northstarFocusShorts',
    guard: '__northstarFocusShorts',
    scrollLockGuard: '__northstarFocusShortsScrollLock',
    navBlockGuard: '__northstarFocusShortsNavBlock',
});
const TIKTOK_BLOCK_JS = shortformScript({
    ...TIKTOK,
    name: 'northstarFocusTikTok',
    guard: '__northstarFocusTT',
    scrollLockGuard: '__northstarFocusTTScrollLock',
    navBlockGuard: '__northstarFocusTTNavBlock',
});
const INSTAGRAM_BLOCK_JS = shortformScript({
    ...INSTAGRAM,
    name: 'northstarFocusIG',
    guard: '__northstarFocusIG',
    scrollLockGuard: '__northstarFocusIGScrollLock',
    navBlockGuard: '__northstarFocusIGNavBlock',
});
// Shortform-only injections (no recommendations removal)
const YT_SHORTS_ONLY_JS = shortformScript({
    ...YOUTUBE_SHORTS,
    name: 'northstarShortformYT',
    guard: '__northstarShortformYTShorts',
    scrollLockGuard: '__northstarShortformShortsScrollLock',
    navBlockGuard: '__northstarShortformShortsNavBlock',
});
const TIKTOK_SHORTFORM_JS = shortformScript({
    ...TIKTOK,
    name: 'northstarShortformTikTok',
    guard: '__northstarShortformTT',
    scrollLockGuard: '__northstarShortformTTScrollLock',
    navBlockGuard: '__northstarShortformTTNavBlock',
});
const INSTAGRAM_SHORTFORM_JS = shortformScript({
    ...INSTAGRAM,
    name: 'northstarShortformIG',
    guard: '__northstarShortformIG',
    scrollLockGuard: '__northstarShortformIGScrollLock',
    navBlockGuard: '__northstarShortformIGNavBlock',
});

function parseUrl(url) {
    try {
        const u = new URL(url);
        return { host: u.hostname || '', path: u.pathname || '' };
    }
    catch {
        return { host: '', path: '' };
    }
}
function isInstagramShortformPath(path) {
    return path.startsWith('/reel') || path.startsWith('/reels') || path.startsWith('/explore');
}
function getFocusInjectionForUrl(url) {
    const { host, path } = parseUrl(url);
    if (host.includes('youtube.com')) {
        if (path.startsWith('/shorts'))
            return YT_SHORTS_BLOCK_JS;
        return YT_BLOCK_JS;
    }
    if (host.includes('tiktok.com'))
        return TIKTOK_BLOCK_JS;
    if (host.includes('instagram.com'))
        return INSTAGRAM_BLOCK_JS;
    return null;
}
function getShortformInjectionForUrl(url) {
    const { host, path } = parseUrl(url);
    if (host.includes('youtube.com') && path.startsWith('/shorts'))
        return YT_SHORTS_ONLY_JS;
    if (host.includes('tiktok.com'))
        return TIKTOK_SHORTFORM_JS;
    if (host.includes('instagram.com') && isInstagramShortformPath(path))
        return INSTAGRAM_SHORTFORM_JS;
    return null;
}

module.exports = { getFocusInjectionForUrl, getShortformInjectionForUrl };
