/*
 * Unsparkle – video screen: preview, before/after player, brush for fixed
 * objects, processing with progress, and download. The video work itself is in
 * video.js (WMVideo).
 */
(function (root) {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const tr = (k, v) => root.WMI18n.t(k, v);
  const el = {
    view: $('videoView'), name: $('vName'), info: $('vInfo'), status: $('vStatus'),
    stage: $('vStage'), before: $('vBefore'), after: $('vAfter'), still: $('vStill'), paint: $('vPaint'),
    spot: $('vSpot'), divider: $('vDivider'), tagBefore: $('vTagBefore'), tagAfter: $('vTagAfter'), cursor: $('vCursor'),
    play: $('vPlay'), seek: $('vSeek'), time: $('vTime'),
    brushBtn: $('vBrushBtn'), brushBar: $('vBrushBar'), brushSize: $('vBrushSize'), brushClear: $('vBrushClear'),
    runBtn: $('vRun'), runHint: $('vRunHint'),
    overlay: $('vOverlay'), arc: $('vArc'), pct: $('vPct'), wTitle: $('vWorkTitle'), wSub: $('vWorkSub'), cancel: $('vCancel'),
    save: $('vSave'), dlBtn: $('vDownload'), dlInfo: $('vDlInfo'), fileName: $('vFileName'), fileExt: $('vFileExt'),
    again: $('vAgain'), hint: $('vHint'), mark: $('vMark'), markBtn: $('vMarkBtn'),
  };
  const state = { file: null, analysis: null, result: null, brushing: false, painted: false, busy: false, aborter: null, urls: [] };
  // The /remove-logo-from-video/ page: the user puts a box around the logo.
  const MARK = document.body.dataset.focus === 'mark';
  let mark = null, marking = false; // the box in video pixels { x, y, w, h }

  function fmtTime(s) {
    s = Math.max(0, s || 0);
    return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
  }
  function fmtBytes(n) { return n > 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.round(n / 1024) + ' KB'; }
  function url(blob) { const u = URL.createObjectURL(blob); state.urls.push(u); return u; }
  function freeUrls() { state.urls.forEach((u) => URL.revokeObjectURL(u)); state.urls = []; }

  function setStatus(text, kind) { el.status.textContent = text; el.status.className = 'status ' + (kind || 'ok'); }

  // ---------- compare slider over the two videos ----------
  let split = 50, dragging = false;
  function setSplit(v) {
    split = v;
    el.after.style.clipPath = `inset(0 0 0 ${v}%)`;
    el.divider.style.left = v + '%';
  }
  el.stage.addEventListener('pointerdown', (e) => {
    if (state.brushing || marking || !state.result || state.busy) return;
    dragging = true;
    el.stage.setPointerCapture(e.pointerId);
    move(e);
  });
  el.stage.addEventListener('pointermove', (e) => { if (dragging) move(e); });
  ['pointerup', 'pointercancel'].forEach((t) => el.stage.addEventListener(t, () => (dragging = false)));
  function move(e) {
    const r = el.stage.getBoundingClientRect();
    setSplit(Math.max(0, Math.min(100, ((e.clientX - r.left) / r.width) * 100)));
  }

  // ---------- playback (the result plays with sound; the original follows it) ----------
  function master() { return state.result ? el.after : el.before; }
  el.play.addEventListener('click', () => {
    const m = master();
    if (m.paused) m.play(); else m.pause();
  });
  function syncFollower() {
    if (!state.result) return;
    if (Math.abs(el.before.currentTime - el.after.currentTime) > 0.08) el.before.currentTime = el.after.currentTime;
    if (el.after.paused !== el.before.paused) { if (el.after.paused) el.before.pause(); else el.before.play().catch(() => {}); }
  }
  for (const v of [el.before, el.after]) {
    v.addEventListener('timeupdate', () => {
      if (v !== master()) return;
      el.seek.value = v.duration ? (v.currentTime / v.duration) * 1000 : 0;
      el.time.textContent = `${fmtTime(v.currentTime)} / ${fmtTime(v.duration)}`;
      syncFollower();
    });
    v.addEventListener('play', () => { if (v === master()) { el.play.textContent = '❚❚'; syncFollower(); el.still.hidden = true; } });
    v.addEventListener('pause', () => { if (v === master()) { el.play.textContent = '▶'; syncFollower(); } });
  }
  el.seek.addEventListener('input', () => {
    const m = master();
    if (m.duration) m.currentTime = (el.seek.value / 1000) * m.duration;
    if (state.result) el.before.currentTime = m.currentTime;
    el.still.hidden = true;
  });

  // ---------- open a video ----------
  async function open(file) {
    reset();
    state.file = file;
    root.WMApp.show('video');
    el.name.textContent = file.name || 'video';
    el.fileName.value = (file.name || 'video').replace(/\.[^.]+$/, '');
    el.before.src = url(file);
    el.before.muted = false;
    setStatus(tr('video.analyzing'), 'muted');
    showWork(tr('video.analyzing'), tr('video.analyzingSub'), true);
    try {
      if (!root.WMVideo.supported()) throw new Error(tr('video.unsupported'));
      const a = await root.WMVideo.analyze(file, (p) => setProgress(p), MARK);
      state.analysis = a;
      const i = a.info;
      if (i.duration > 600) throw new Error(tr('video.tooLong'));
      el.info.textContent = [
        `${i.width} × ${i.height}`, fmtTime(i.duration), `${Math.round(i.fps)} fps`, i.audio ? tr('video.sound') : tr('video.noSound'),
      ].join(' · ');
      // still frame for painting / seeing the logo
      el.still.width = i.width; el.still.height = i.height;
      el.still.getContext('2d').drawImage(a.preview, 0, 0);
      el.still.hidden = false;
      el.paint.width = i.width; el.paint.height = i.height;
      el.stage.style.setProperty('--ar', i.width / i.height);
      if (MARK) {
        startMark(a);
      } else if (a.logo) {
        Object.assign(el.spot.style, {
          left: ((a.logo.x - 6) / i.width) * 100 + '%', top: ((a.logo.y - 6) / i.height) * 100 + '%',
          width: ((a.logo.size + 12) / i.width) * 100 + '%', height: ((a.logo.size + 12) / i.height) * 100 + '%',
        });
        el.spot.hidden = false;
        setStatus(tr('video.found'), 'ok');
      } else {
        setStatus(tr('video.notFound'), 'warn');
      }
    } catch (e) {
      console.error(e);
      setStatus(e.message || tr('video.readFail'), 'warn');
    } finally {
      hideWork();
      refresh();
    }
  }

  function refresh() {
    const ready = !!state.analysis && !state.busy;
    const something = !!(state.analysis && ((MARK ? mark : state.analysis.logo) || state.painted));
    el.runBtn.disabled = !ready || !something;
    el.runHint.textContent = !state.analysis ? '' : something ? '' : tr(MARK ? 'mark.nothing' : 'video.nothing');
    el.brushBtn.disabled = !ready;
    el.brushBtn.classList.toggle('on', state.brushing);
    el.brushBar.hidden = !state.brushing;
    el.stage.classList.toggle('brush', state.brushing);
    const editing = state.brushing || marking;
    el.markBtn.disabled = !ready;
    el.markBtn.classList.toggle('on', marking);
    el.stage.classList.toggle('mark', marking);
    el.mark.hidden = !mark || !marking;
    el.stage.classList.toggle('compared', !!state.result && !editing);
    el.after.hidden = !state.result;
    el.divider.hidden = el.tagBefore.hidden = el.tagAfter.hidden = !state.result || editing;
    el.save.hidden = !state.result;
    el.again.disabled = state.busy;
    el.hint.textContent = state.brushing ? tr('video.hintBrush') : marking ? tr('mark.hint') : state.result ? tr('video.hintCompare') : tr('video.hintStart');
  }

  // ---------- brush (fixed objects: logos, text, stamps) ----------
  el.brushBtn.addEventListener('click', () => {
    state.brushing = !state.brushing;
    marking = MARK && !state.brushing && !state.result;
    if (state.brushing) {
      if (!master().paused) master().pause();
      el.still.hidden = false;
    }
    refresh();
  });
  el.brushClear.addEventListener('click', () => {
    el.paint.getContext('2d').clearRect(0, 0, el.paint.width, el.paint.height);
    state.painted = false;
    refresh();
  });
  let last = null;
  function brushPt(e) {
    const r = el.stage.getBoundingClientRect(), k = el.paint.width / r.width;
    return { x: (e.clientX - r.left) * k, y: (e.clientY - r.top) * k, rad: (+el.brushSize.value / 2) * k, sx: e.clientX - r.left, sy: e.clientY - r.top };
  }
  function paintTo(p) {
    const ctx = el.paint.getContext('2d');
    ctx.strokeStyle = ctx.fillStyle = '#ff2d55';
    ctx.lineCap = ctx.lineJoin = 'round';
    ctx.lineWidth = p.rad * 2;
    ctx.beginPath();
    if (last) { ctx.moveTo(last.x, last.y); ctx.lineTo(p.x, p.y); ctx.stroke(); } else { ctx.arc(p.x, p.y, p.rad, 0, Math.PI * 2); ctx.fill(); }
    last = p;
    if (!state.painted) { state.painted = true; refresh(); }
  }
  function cursor(p) {
    const s = +el.brushSize.value;
    Object.assign(el.cursor.style, { left: p.sx + 'px', top: p.sy + 'px', width: s + 'px', height: s + 'px' });
    el.cursor.hidden = false;
  }
  el.stage.addEventListener('pointerdown', (e) => {
    if (!state.brushing || state.busy) return;
    el.stage.setPointerCapture(e.pointerId);
    last = null;
    const p = brushPt(e); cursor(p); paintTo(p);
  });
  el.stage.addEventListener('pointermove', (e) => {
    if (!state.brushing) return;
    const p = brushPt(e); cursor(p);
    if (last) paintTo(p);
  });
  ['pointerup', 'pointercancel'].forEach((t) => el.stage.addEventListener(t, () => (last = null)));
  el.stage.addEventListener('pointerleave', () => (el.cursor.hidden = true));

  // ---------- mark: a box around the logo ----------
  const MIN_MARK = 12;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  function drawMark() {
    const W = el.paint.width, H = el.paint.height;
    Object.assign(el.mark.style, {
      left: (mark.x / W) * 100 + '%', top: (mark.y / H) * 100 + '%', width: (mark.w / W) * 100 + '%', height: (mark.h / H) * 100 + '%',
    });
  }

  // Start on the logo if it was found, otherwise in the bottom-right corner,
  // where Gemini puts it.
  function startMark(a) {
    const { width: W, height: H } = a.info;
    const logo = a.logo || a.star;
    if (logo) {
      const p = Math.round(Math.max(logo.size * 0.4, Math.min(W, H) * 0.04));
      mark = { x: logo.x - p, y: logo.y - p, w: logo.size + p * 2, h: logo.size + p * 2 };
    } else {
      const s = Math.round(Math.min(W, H) * 0.16), gap = Math.round(Math.min(W, H) * 0.03);
      mark = { x: W - s - gap, y: H - s - gap, w: s, h: s };
    }
    const x = clamp(mark.x, 0, W), y = clamp(mark.y, 0, H);
    mark = { x, y, w: Math.min(W, mark.x + mark.w) - x, h: Math.min(H, mark.y + mark.h) - y };
    marking = true;
    drawMark();
    setStatus(tr(logo ? 'mark.found' : 'mark.start'), 'ok');
  }

  function markPt(e) {
    const r = el.stage.getBoundingClientRect(), k = el.paint.width / r.width;
    return { x: clamp((e.clientX - r.left) * k, 0, el.paint.width), y: clamp((e.clientY - r.top) * k, 0, el.paint.height) };
  }
  // Drag the box to move it, a corner to resize it, or anywhere else on the
  // video to draw a new one.
  let drag = null;
  el.stage.addEventListener('pointerdown', (e) => {
    if (!marking || state.busy) return;
    const p = markPt(e), h = e.target.dataset.h;
    if (h) drag = { ax: h.includes('w') ? mark.x + mark.w : mark.x, ay: h.includes('n') ? mark.y + mark.h : mark.y };
    else if (e.target === el.mark) drag = { move: true, dx: p.x - mark.x, dy: p.y - mark.y };
    else drag = { ax: p.x, ay: p.y };
    drag.from = p;
    el.stage.setPointerCapture(e.pointerId);
  });
  el.stage.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const p = markPt(e), W = el.paint.width, H = el.paint.height;
    // a plain click must not replace the box with a tiny one
    if (!drag.on && Math.hypot(p.x - drag.from.x, p.y - drag.from.y) < 4) return;
    drag.on = true;
    if (drag.move) {
      mark = { x: clamp(p.x - drag.dx, 0, W - mark.w), y: clamp(p.y - drag.dy, 0, H - mark.h), w: mark.w, h: mark.h };
    } else {
      const w = Math.max(MIN_MARK, Math.abs(p.x - drag.ax)), h = Math.max(MIN_MARK, Math.abs(p.y - drag.ay));
      mark = { x: clamp(p.x < drag.ax ? drag.ax - w : drag.ax, 0, W - w), y: clamp(p.y < drag.ay ? drag.ay - h : drag.ay, 0, H - h), w, h };
    }
    drawMark();
  });
  ['pointerup', 'pointercancel'].forEach((t) => el.stage.addEventListener(t, () => (drag = null)));

  el.markBtn.addEventListener('click', () => {
    marking = !marking;
    if (marking) {
      state.brushing = false;
      if (!master().paused) master().pause();
      el.still.hidden = false;
    } else if (state.result) el.still.hidden = true;
    refresh();
  });

  // What the box and the brush together remove.
  async function markPlan(paint, onProgress, signal) {
    const x = Math.floor(mark.x), y = Math.floor(mark.y);
    const box = { x, y, w: Math.ceil(mark.x + mark.w) - x, h: Math.ceil(mark.y + mark.h) - y };
    const found = await root.WMVideo.fromMark(state.file, state.analysis, box, onProgress, signal);
    if (found.mask && paint) for (let i = 0; i < paint.length; i++) if (paint[i]) found.mask[i] = 1;
    return { logo: found.logo, track: found.track, paint: found.mask || paint };
  }

  function paintMask() {
    if (!state.painted) return null;
    const W = el.paint.width, H = el.paint.height;
    const d = el.paint.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
    const m = new Uint8Array(W * H);
    let any = false;
    for (let i = 0; i < W * H; i++) if (d[i * 4 + 3] > 20) { m[i] = 1; any = true; }
    return any ? m : null;
  }

  // ---------- processing ----------
  function showWork(title, sub, spin) {
    el.overlay.hidden = false;
    el.wTitle.textContent = title; el.wSub.textContent = sub || '';
    el.pct.textContent = '';
    el.arc.style.strokeDashoffset = '';
    el.overlay.querySelector('.ring').classList.toggle('loading', !!spin);
    el.cancel.hidden = !state.aborter;
  }
  function setProgress(p) {
    el.overlay.querySelector('.ring').classList.remove('loading');
    el.pct.textContent = Math.round(p * 100) + '%';
    el.arc.style.strokeDashoffset = String(119.4 * (1 - p));
  }
  function hideWork() { el.overlay.hidden = true; }
  el.cancel.addEventListener('click', () => state.aborter && state.aborter.abort());

  el.runBtn.addEventListener('click', async () => {
    if (state.busy || !state.analysis) return;
    const paint = paintMask();
    state.busy = true;
    state.brushing = marking = false;
    state.aborter = new AbortController();
    master().pause();
    refresh();
    showWork(tr('video.working'), MARK ? tr('mark.working') : paint ? tr('video.workingBrush') : tr('video.workingSub'), true);
    const t0 = performance.now();
    try {
      const plan = MARK ? await markPlan(paint, (p) => setProgress(p * 0.7), state.aborter.signal) : { logo: state.analysis.logo, paint };
      const done = plan.track ? 0.7 : 0; // following the logo was the first part of the work
      const res = await root.WMVideo.process(state.file, { logo: plan.logo, track: plan.track, paint: plan.paint, average: state.analysis.average, bitrate: state.analysis.info.bitrate }, (p) => {
        p = { progress: done + (1 - done) * p.progress };
        setProgress(p.progress);
        const el2 = (performance.now() - t0) / 1000, left = p.progress > 0.03 ? (el2 / p.progress) * (1 - p.progress) : null;
        el.wSub.textContent = left != null && left > 2 ? tr('time.left', { t: left < 60 ? Math.round(left) + 's' : Math.round(left / 60) + ' min' }) : tr('work.working');
      }, state.aborter.signal);
      state.result = res;
      el.after.src = url(res.blob);
      el.after.muted = false;
      el.before.muted = true;
      el.still.hidden = true;
      setSplit(50);
      el.fileExt.textContent = '.' + res.ext;
      el.dlInfo.textContent = `${res.ext.toUpperCase()} · ${fmtBytes(res.blob.size)}`;
      setStatus(tr(MARK ? 'mark.done' : paint && state.analysis.logo ? 'video.doneBoth' : paint ? 'video.doneBrush' : 'video.done'), 'ok');
    } catch (e) {
      if (e && (e.name === 'ConversionCanceledError' || e.name === 'AbortError' || /cancel/i.test(e.message || ''))) setStatus(tr('video.cancelled'), 'warn');
      else { console.error(e); setStatus(tr('video.failed', { e: e.message || e }), 'warn'); }
    } finally {
      state.busy = false;
      state.aborter = null;
      if (MARK && !state.result) marking = true; // failed or cancelled: the box comes back
      hideWork();
      refresh();
    }
  });

  // ---------- save ----------
  el.dlBtn.addEventListener('click', () => {
    if (!state.result) return;
    const n = el.fileName.value.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '').replace(/\.(mp4|webm|mov)$/i, '').trim() || 'video';
    const a = document.createElement('a');
    a.href = url(state.result.blob);
    a.download = `${n}.${state.result.ext}`;
    document.body.appendChild(a); a.click(); a.remove();
  });

  function reset() {
    if (state.aborter) state.aborter.abort();
    for (const v of [el.before, el.after]) { v.pause(); v.removeAttribute('src'); v.load(); }
    freeUrls();
    Object.assign(state, { file: null, analysis: null, result: null, brushing: false, painted: false, busy: false, aborter: null });
    mark = drag = null;
    marking = false;
    el.spot.hidden = true;
    el.paint.getContext('2d').clearRect(0, 0, el.paint.width, el.paint.height);
    el.still.getContext('2d').clearRect(0, 0, el.still.width, el.still.height);
    el.seek.value = 0; el.time.textContent = '0:00'; el.play.textContent = '▶';
    el.info.textContent = '';
    setSplit(50);
    refresh();
  }
  el.again.addEventListener('click', () => { if (state.busy) return; reset(); root.WMApp.resetAll(); });

  if (MARK) {
    document.body.classList.add('mark-page');
    $('fileInput').accept = 'video/mp4,video/webm,video/quicktime';
    $('fileInput').multiple = false;
    const texts = { '.drop-title': 'mark.dropTitle', '#vRemoveText': 'mark.removeText' };
    for (const sel of Object.keys(texts)) document.querySelector(sel).dataset.i18n = texts[sel];
    document.querySelector('.drop-sub').dataset.i18nHtml = 'mark.dropSub';
    el.markBtn.hidden = false;
    $('markLink').hidden = true;
  }

  root.WMVideoUI = { open, reset };
})(window);
