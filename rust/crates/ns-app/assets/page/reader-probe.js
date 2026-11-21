(() => {
  try {
    if (!/^https?:/.test(location.href)) return false;
    const ps = Array.from(document.querySelectorAll('p'));
    let long = 0, total = 0;
    for (const p of ps) {
      const len = (p.innerText || '').trim().length;
      total += len;
      if (len > 100) long++;
    }
    return long >= 3 && total > 900;
  } catch (_) { return false; }
})()