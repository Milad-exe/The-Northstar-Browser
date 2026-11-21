(() => {
  try {
    const els = [...document.querySelectorAll('video,audio')].filter(m => (m.duration || 0) > 0 || !m.paused);
    const playing = els.filter(m => !m.paused);
    if (playing.length) { playing.forEach(m => m.pause()); return 'paused'; }
    if (els[0]) { els[0].play().catch(() => {}); return 'playing'; }
    return 'none';
  } catch { return 'err'; }
})()