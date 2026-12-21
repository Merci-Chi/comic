/* Shared read-only facing-page viewer and combined PNG export. */
(() => {
  'use strict';
  const PAGE_RATIO = 6.875 / 10.5;
  const MAX_PIXELS = 16000000;
  const MAX_EDGE = 16384;
  const el = (tag, cls, text) => {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  };
  const stylesheet = `
    dialog#comicSpreadDialog{position:fixed;inset:0;margin:0;width:100%;max-width:none;height:100%;height:100dvh;max-height:none;padding:0;border:0;border-radius:0;box-shadow:none;background:#18191b;color:#f5f5f5;overflow:hidden;box-sizing:border-box;font-family:system-ui,-apple-system,sans-serif;font-size:14px}
    .comic-spread-dialog::backdrop{background:#18191b}
    .comic-spread-dialog:not([open]){display:none}
    .comic-spread-dialog[open]{display:flex;flex-direction:column}
    .comic-spread-top,.comic-spread-bottom{display:flex;flex:none;align-items:center;gap:12px;justify-content:space-between;background:#222326;padding:12px max(16px,env(safe-area-inset-right)) 12px max(16px,env(safe-area-inset-left));box-sizing:border-box}
    .comic-spread-top{padding-top:max(12px,env(safe-area-inset-top));border-bottom:1px solid #3b3c3f}
    .comic-spread-bottom{justify-content:center;padding-bottom:max(12px,env(safe-area-inset-bottom));border-top:1px solid #3b3c3f}
    .comic-spread-title{font-size:16px;font-weight:650;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;flex:1}
    .comic-spread-toolbar-button{appearance:none;background:#36373b;color:#fff;border:1px solid #4b4d52;border-radius:8px;padding:10px 14px;min-height:42px;white-space:nowrap;cursor:pointer;font:inherit;font-weight:600;touch-action:manipulation}
    .comic-spread-toolbar-button:disabled{opacity:.4;cursor:default}
    .comic-spread-toolbar-button:focus-visible{outline:2px solid #a0c4ff;outline-offset:2px}
    .comic-spread-count{min-width:100px;text-align:center;color:#d5d6d9;font-variant-numeric:tabular-nums}
    .comic-spread-stage{flex:1;min-height:0;min-width:0;display:grid;place-items:center;padding:16px;box-sizing:border-box;overflow:hidden;position:relative;touch-action:pan-y}
    .comic-spread-book{width:min(100%, var(--spread-width));aspect-ratio:var(--spread-ratio);display:grid;grid-template-columns:1fr 1fr;gap:0;position:relative;perspective:1800px;isolation:isolate;box-shadow:0 12px 42px #0008;flex:none}
    .comic-spread-book::after{content:"";position:absolute;z-index:3;left:50%;inset-block:0;width:1px;background:#141414d0;box-shadow:1px 0 0 #ffffff30;pointer-events:none;transform:translateX(-.5px)}
    .comic-spread-page{min-width:0;min-height:0;position:relative;overflow:hidden;background:#fbfaf7;display:flex;align-items:center;justify-content:center}
    .comic-spread-page canvas{display:block;width:100%;height:100%;object-fit:contain}
    .comic-spread-blank{background:#e7e5df}
    .comic-spread-turn{position:absolute;top:0;bottom:0;width:50%;z-index:4;transform-style:preserve-3d;pointer-events:none;will-change:transform}
    .comic-spread-turn.forward{left:50%;transform-origin:left center}
    .comic-spread-turn.backward{left:0;transform-origin:right center}
    .comic-spread-face{position:absolute;inset:0;backface-visibility:hidden;overflow:hidden;background:#fbfaf7;box-shadow:inset 0 0 15px #0002}
    .comic-spread-face.back{transform:rotateY(180deg)}
    .comic-spread-face canvas{width:100%;height:100%;display:block}
    .comic-spread-message{position:absolute;bottom:8px;left:50%;transform:translateX(-50%);color:#e9e9e9;text-align:center;background:#25262aee;padding:8px 12px;border-radius:8px;max-width:calc(100% - 24px);z-index:6;pointer-events:none}
    .comic-spread-message:empty{display:none}
    .comic-view-button{display:inline-flex;align-items:center;justify-content:center;gap:6px;border:1px solid #101010;border-radius:8px;background:#414141;color:#eee;padding:7px 12px;min-height:36px;font:inherit;font-weight:600;cursor:pointer;white-space:nowrap}
    .comic-view-button:disabled{opacity:.45;cursor:default}.comic-view-button svg{height:17px;width:17px}
    @media(max-width:620px){.comic-spread-stage{padding:6px}.comic-spread-top,.comic-spread-bottom{padding-inline:8px;gap:6px}.comic-spread-top{flex-wrap:wrap}.comic-spread-title{flex:1;min-width:70px}.comic-spread-toolbar-button{font-size:12px;padding:8px;min-height:40px}.comic-spread-count{font-size:12px;min-width:76px}}
    @media(prefers-reduced-motion:reduce){.comic-spread-turn{will-change:auto}}
  `;
  function installStyles() {
    if (document.getElementById('comic-spread-styles')) return;
    const style = el('style'); style.id = 'comic-spread-styles'; style.textContent = stylesheet;
    document.head.append(style);
  }
  function pairPages(pages, cover = false) {
    const rows = [], entries = Array.from(pages);
    if (cover && entries.length) rows.push([null, entries.shift()]);
    for (let i = 0; i < entries.length; i += 2) rows.push([entries[i], entries[i + 1] ?? null]);
    return rows;
  }
  function dimensions(rows, pageWidth = 2063, pageRatio = PAGE_RATIO) {
    if (!rows.length) throw Error('No pages to export');
    const rowCount = rows.length, width = Math.max(1, Math.floor(Math.min(
      pageWidth, MAX_EDGE / 2, MAX_EDGE * pageRatio / rowCount,
      Math.sqrt(MAX_PIXELS * pageRatio / (rowCount * 2))
    )));
    const height = Math.max(1, Math.floor(width / pageRatio));
    return { width: width * 2, height: height * rowCount, pageWidth: width, pageHeight: height, scaled: width < pageWidth };
  }
  function newCanvas(width, height) {
    const canvas = el('canvas'); canvas.width = width; canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) throw Error('Canvas unavailable');
    ctx.fillStyle = '#fbfaf7'; ctx.fillRect(0, 0, width, height);
    return canvas;
  }
  function drawContained(canvas, image, side) {
    const iw = image.naturalWidth || image.width, ih = image.naturalHeight || image.height;
    if (!iw || !ih) throw Error('Page image unavailable');
    const { width, height } = canvas, scale = Math.min(width / iw, height / ih);
    const w = iw * scale, h = ih * scale;
    canvas.getContext('2d').drawImage(image, side === 'left' ? width - w : side === 'right' ? 0 : (width - w) / 2, (height - h) / 2, w, h);
    return canvas;
  }
  async function imageCanvas(blob, width, height, side) {
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      await new Promise((resolve, reject) => { image.onload = resolve; image.onerror = () => reject(Error('Page image could not load')); image.src = url; });
      return drawContained(newCanvas(width, height), image, side);
    } finally { URL.revokeObjectURL(url); }
  }
  function dispose(canvas) { if (canvas) { canvas.width = 1; canvas.height = 1; } }
  async function combinedPNG({ rows, renderPage, pageWidth = 2063, pageRatio = PAGE_RATIO, onProgress }) {
    const size = dimensions(rows, pageWidth, pageRatio);
    const canvas = newCanvas(size.width, size.height), ctx = canvas.getContext('2d');
    let completed = 0; const count = rows.flat().filter(p => p != null).length;
    try {
      for (let row = 0; row < rows.length; row++) {
        for (let col = 0; col < 2; col++) {
          const page = rows[row][col];
          if (page == null) continue;
          const art = await renderPage(page, size.pageWidth, size.pageHeight, col === 0 ? 'left' : 'right');
          try { ctx.drawImage(art, col * size.pageWidth, row * size.pageHeight, size.pageWidth, size.pageHeight); }
          finally { dispose(art); }
          onProgress?.(++completed, count);
        }
        // Keep each spread seamless; the hairline is only part of the reading UI.
        await new Promise(resolve => setTimeout(resolve, 0));
      }
      const blob = await new Promise((resolve, reject) => canvas.toBlob(b => b ? resolve(b) : reject(Error('PNG encoding failed')), 'image/png'));
      return { blob, ...size };
    } finally { dispose(canvas); }
  }
  function download(blob, filename) {
    const url = URL.createObjectURL(blob), a = el('a');
    a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  let active = null;
  function close() { active?.close(); }
  function isOpen() { return !!active; }
  function open({ title, rows, renderPage, initialRow = 0, pageRatio = PAGE_RATIO, onExport }) {
    if (!rows?.length) return;
    close(); installStyles();
    const dialog = el('dialog', 'comic-spread-dialog'); dialog.id = 'comicSpreadDialog';
    const top = el('div', 'comic-spread-top'), heading = el('div', 'comic-spread-title', title || 'Comic viewer');
    const stage = el('div', 'comic-spread-stage'), book = el('div', 'comic-spread-book'), message = el('div', 'comic-spread-message');
    const footer = el('div', 'comic-spread-bottom'), count = el('div', 'comic-spread-count');
    let index = Math.max(0, Math.min(rows.length - 1, initialRow)), rendered = null, busy = false, exporting = false, disposed = false, animation = null;
    const controller = { close: () => dialog.close() }; active = controller;
    function button(label, action) { const b = el('button', 'comic-spread-toolbar-button', label); b.type = 'button'; b.addEventListener('click', action); return b; }
    const prev = button('Previous', () => go(-1)), next = button('Next', () => go(1));
    const exit = button('Close', () => dialog.close());
    const save = button('Download all PNG', async () => {
      if (exporting || !onExport) return;
      exporting = true; save.disabled = true; message.textContent = 'Preparing all pages…';
      try {
        const result = await onExport((done, total) => { if (!disposed) message.textContent = 'Preparing page ' + done + ' of ' + total + '…'; });
        if (!disposed) message.textContent = result?.scaled ? 'PNG saved at an adjusted resolution to fit all pages.' : 'PNG ready.';
      } catch (err) { console.warn(err); if (!disposed) message.textContent = 'Could not download every page. Please try again.'; }
      finally { exporting = false; if (!disposed) save.disabled = false; }
    });
    top.append(heading); if (onExport) top.append(save); top.append(exit);
    message.setAttribute('role', 'status'); message.setAttribute('aria-live', 'polite');
    count.setAttribute('aria-live', 'polite');
    footer.append(prev, count, next); stage.append(book, message); dialog.append(top, stage, footer);
    dialog.setAttribute('aria-label', 'Two-page comic viewer');
    book.style.setProperty('--spread-ratio', String(pageRatio * 2));
    function fit() {
      const rect = stage.getBoundingClientRect(), padding = parseFloat(getComputedStyle(stage).paddingTop) || 0;
      book.style.setProperty('--spread-width', Math.max(1, Math.min(rect.width - padding * 2, (rect.height - padding * 2) * pageRatio * 2)) + 'px');
    }
    function controls() {
      prev.disabled = busy || index === 0; next.disabled = busy || index >= rows.length - 1;
      const labels = rows[index].filter(p => p != null).map(p => p.label ?? String(p.index + 1)).filter(Boolean);
      count.textContent = (labels.length ? (labels[0] === 'Cover' ? 'Cover' : 'Page ' + labels.join(' – ')) + ' · ' : '') + (index + 1) + '/' + rows.length;
    }
    async function loadRow(i) {
      const w = 1050, h = Math.round(w / pageRatio);
      const result = [];
      try {
        for (const [col, page] of rows[i].entries()) result.push(page == null ? null : await renderPage(page, w, h, col === 0 ? 'left' : 'right'));
        return result;
      } catch (error) { result.forEach(dispose); throw error; }
    }
    function pageSlot(canvas) {
      const item = el('div', 'comic-spread-page' + (canvas ? '' : ' comic-spread-blank'));
      if (canvas) item.append(canvas);
      return item;
    }
    function face(canvas, back) {
      const panel = el('div', 'comic-spread-face' + (back ? ' back' : ''));
      if (canvas) {
        const copy = newCanvas(canvas.width, canvas.height);
        copy.getContext('2d').drawImage(canvas, 0, 0); panel.append(copy);
      }
      return panel;
    }
    async function flip(old, incoming, dir) {
      if (matchMedia('(prefers-reduced-motion: reduce)').matches || !Element.prototype.animate) return;
      const leaf = el('div', 'comic-spread-turn ' + (dir > 0 ? 'forward' : 'backward'));
      const front = face(old[dir > 0 ? 1 : 0], false), back = face(incoming[dir > 0 ? 0 : 1], true);
      leaf.append(front, back);
      book.replaceChildren(pageSlot(dir > 0 ? old[0] : incoming[0]), pageSlot(dir > 0 ? incoming[1] : old[1]), leaf);
      animation = leaf.animate([{ transform: 'rotateY(0deg)' }, { transform: 'rotateY(' + (dir > 0 ? '-180' : '180') + 'deg)' }], { duration: 560, easing: 'cubic-bezier(.32,.05,.4,1)', fill: 'forwards' });
      try { await animation.finished; } catch {} finally {
        animation = null; leaf.querySelectorAll('canvas').forEach(dispose); leaf.remove();
      }
    }
    async function show(i, dir = 0) {
      if (busy || disposed || i < 0 || i >= rows.length) return;
      busy = true; controls(); message.textContent = 'Loading pages…';
      let incoming = null;
      try {
        incoming = await loadRow(i);
        if (disposed) { incoming.forEach(dispose); return; }
        if (dir && rendered) await flip(rendered, incoming, dir);
        if (disposed) { incoming.forEach(dispose); return; }
        if (rendered) rendered.forEach(dispose);
        rendered = incoming; incoming = null; index = i;
        book.replaceChildren(...rendered.map(pageSlot));
        if (!exporting) message.textContent = '';
      } catch (err) {
        console.warn(err); incoming?.forEach(dispose);
        index = i; if (rendered) rendered.forEach(dispose); rendered = null;
        book.replaceChildren(pageSlot(null), pageSlot(null));
        if (!disposed) message.textContent = 'A page failed to load. Close and reopen the viewer to retry.';
      } finally { busy = false; if (!disposed) controls(); }
    }
    const go = dir => show(index + dir, dir);
    let start = null;
    stage.addEventListener('pointerdown', event => { if (event.button === 0 || event.pointerType === 'touch') start = [event.clientX, event.clientY]; });
    stage.addEventListener('pointerup', event => { if (!start) return; const dx = event.clientX - start[0], dy = event.clientY - start[1]; start = null; if (Math.abs(dx) > 45 && Math.abs(dx) > Math.abs(dy) * 1.4) go(dx < 0 ? 1 : -1); });
    stage.addEventListener('pointercancel', () => { start = null; });
    dialog.addEventListener('keydown', event => {
      // Do not let navigation keys edit pages underneath this read-only dialog.
      event.stopPropagation();
      if (['ArrowLeft', 'PageUp', 'ArrowRight', 'PageDown'].includes(event.key)) { event.preventDefault(); go(event.key === 'ArrowLeft' || event.key === 'PageUp' ? -1 : 1); }
    });
    let ro;
    dialog.addEventListener('close', () => {
      disposed = true; animation?.cancel(); rendered?.forEach(dispose); ro?.disconnect();
      window.removeEventListener('resize', fit); dialog.remove();
      if (active === controller) active = null;
    }, { once: true });
    document.body.append(dialog); dialog.showModal();
    if (typeof ResizeObserver !== 'undefined') { ro = new ResizeObserver(fit); ro.observe(stage); }
    window.addEventListener('resize', fit); fit(); controls(); show(index);
  }
  window.ComicSpread = { pairPages, dimensions, newCanvas, drawContained, imageCanvas, combinedPNG, download, installStyles, open, close, isOpen, PAGE_RATIO };
})();
