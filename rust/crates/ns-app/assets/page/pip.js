(() => {
  try {
    if (document.pictureInPictureElement) { document.exitPictureInPicture(); return 'exit'; }
    const vids = Array.from(document.querySelectorAll('video')).filter(v => v.readyState > 0 || v.currentSrc || v.src);
    if (!vids.length) return 'none';
    const playing = vids.filter(v => !v.paused && !v.ended);
    const pool = playing.length ? playing : vids;
    pool.sort((a,b) => (b.clientWidth*b.clientHeight) - (a.clientWidth*a.clientHeight));
    const v = pool[0];
    if (v.disablePictureInPicture) v.disablePictureInPicture = false;
    if (typeof v.requestPictureInPicture === 'function') { v.requestPictureInPicture().catch(()=>{}); return 'enter'; }
    return 'unsupported';
  } catch (e) { return 'error'; }
})()