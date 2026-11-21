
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
