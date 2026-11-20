// Frameless-window behaviour for the chrome page.
//
// Electron honours `-webkit-app-region: drag` natively; a WebView2 child view
// does not, so the chrome asks the host to start the OS move/resize loop
// itself: a press on a drag region moves the window, a double-click there
// toggles maximise, and a press within EDGE px of the window border resizes.
(function () {
  if (window !== window.top || window.__nsFrame) return;
  window.__nsFrame = true;
  const EDGE = 5;
  const send = (ch, ...a) => window.__nsBridge && window.__nsBridge.ipcRenderer.send(ch, ...a);

  function regionOf(el) {
    for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
      const cs = getComputedStyle(n);
      const r = cs.getPropertyValue('-webkit-app-region') || cs.getPropertyValue('app-region');
      if (r === 'drag') return 'drag';
      if (r === 'no-drag') return 'no-drag';
    }
    return 'none';
  }
  function edgeAt(x, y) {
    if (document.documentElement.dataset.maximized === 'true') return '';
    const w = window.innerWidth, h = window.innerHeight;
    let d = '';
    if (y < EDGE) d += 'n'; else if (y > h - EDGE) d += 's';
    if (x < EDGE) d += 'w'; else if (x > w - EDGE) d += 'e';
    return d;
  }
  const CURSORS = { n: 'ns-resize', s: 'ns-resize', e: 'ew-resize', w: 'ew-resize', ne: 'nesw-resize', sw: 'nesw-resize', nw: 'nwse-resize', se: 'nwse-resize' };
  let cursorSet = false;
  window.addEventListener('mousemove', (e) => {
    const d = edgeAt(e.clientX, e.clientY);
    if (d) { document.documentElement.style.cursor = CURSORS[d]; cursorSet = true; }
    else if (cursorSet) { document.documentElement.style.cursor = ''; cursorSet = false; }
  }, true);
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0) return;
    const d = edgeAt(e.clientX, e.clientY);
    if (d) { e.preventDefault(); e.stopPropagation(); send('__ns:resize', d); return; }
    if (regionOf(e.target) !== 'drag') return;
    if (e.detail === 2) { send('__ns:toggle-maximize'); return; }
    send('__ns:drag');
  }, true);
})();
