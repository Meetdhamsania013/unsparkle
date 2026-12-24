/*
 * Unsparkle – video: removes the Gemini/Veo sparkle logo from every frame and
 * erases anything painted with the brush, then writes a new video with the
 * original audio. Everything runs in the browser (WebCodecs via Mediabunny).
 *
 * How the logo is found: the logo stays still while the scene moves, so the
 * average of many frames turns the background into a smooth blur while the
 * logo stays sharp. Detection and opacity are measured once on that average,
 * then the same exact removal is applied to every frame (no flicker).
 */
(function (root) {
  'use strict';
  const M = () => root.Mediabunny;
  const SAMPLE_FRAMES = 24;

  // The video library (~700 KB) is only downloaded when someone opens a video.
  let libPromise = null;
  function loadLibrary() {
    if (root.Mediabunny) return Promise.resolve();
    if (!libPromise) {
      libPromise = new Promise((resolve, reject) => {
        const s = document.createElement('script');
        s.src = 'js/vendor/mediabunny.min.js';
        s.onload = resolve;
        s.onerror = () => { libPromise = null; reject(new Error('Could not load the video tools.')); };
        document.head.appendChild(s);
      });
    }
    return libPromise;
  }

  function supported() {
    return !!(root.VideoEncoder && root.VideoDecoder && root.VideoFrame);
  }

  function canvasOf(w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }

  // ---------- read + analyse ----------

  /**
   * @param {File} file
   * @param {boolean} [findStar]  also look for a sparkle that is only there for a part of the video
   * @returns {Promise<object>} info, detected logo (or null), a preview frame and the average frame
   */
  async function analyze(file, onProgress, findStar) {
    await loadLibrary();
    const mb = M();
    const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
    const vt = await input.getPrimaryVideoTrack();
    if (!vt) throw new Error('No video track found in this file.');
    const at = await input.getPrimaryAudioTrack();
    const duration = await input.computeDuration();
    const stats = await vt.computePacketStats(120);
    const W = vt.displayWidth, H = vt.displayHeight;
    const info = {
      width: W, height: H, duration, fps: stats.averagePacketRate, bitrate: stats.averageBitrate,
      codec: vt.codec, audio: at ? at.codec : null,
    };

    // average of evenly spaced frames
    const sink = new mb.CanvasSink(vt, { poolSize: 1 });
    const sum = new Float32Array(W * H * 3);
    let n = 0, preview = null, i = -1, star = null;
    // one pass over sorted timestamps: the decoder keeps going instead of
    // restarting from a keyframe for every sample (much faster than seeking)
    const times = Array.from({ length: SAMPLE_FRAMES }, (_, k) => (duration * (k + 0.5)) / SAMPLE_FRAMES);
    for await (const wc of sink.canvasesAtTimestamps(times)) {
      i++;
      if (!wc) continue;
      const d = wc.canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
      for (let p = 0, q = 0; p < d.length; p += 4, q += 3) { sum[q] += d[p]; sum[q + 1] += d[p + 1]; sum[q + 2] += d[p + 2]; }
      n++;
      if (i === Math.floor(SAMPLE_FRAMES / 2)) { preview = canvasOf(W, H); preview.getContext('2d').drawImage(wc.canvas, 0, 0); }
      if (findStar && i % 4 === 1) {
        const hit = starIn(wc.canvas, W, H);
        if (hit && (!star || hit.score > star.score)) { star = hit; star.frame = canvasOf(W, H); star.frame.getContext('2d').drawImage(wc.canvas, 0, 0); }
      }
      if (onProgress) onProgress((i + 1) / SAMPLE_FRAMES);
    }
    if (!n) throw new Error('Could not read frames from this video.');
    const avg = new ImageData(W, H);
    for (let p = 0, q = 0; q < sum.length; p += 4, q += 3) {
      avg.data[p] = sum[q] / n; avg.data[p + 1] = sum[q + 1] / n; avg.data[p + 2] = sum[q + 2] / n; avg.data[p + 3] = 255;
    }

    // Video logos come with a wider range of opacity than image logos (encoding
    // shifts it), so on the averaged frame a near-perfect shape match at a known
    // Gemini position is accepted with the opacity measured from the video itself.
    const det = root.WMCore.detect(avg);
    let logo = null;
    if (det.found || (det.known && det.score >= 0.8)) {
      const place = { x: det.x, y: det.y, size: det.size };
      const rg = root.WMCore.robustGain(avg, place, root.WMCore.getMask(det.variant, det.size));
      const gain = rg != null && rg > 0.2 && rg < 2.5 ? rg : det.gain;
      if (gain > 0.2 && gain < 2.5) logo = { x: det.x, y: det.y, size: det.size, variant: det.variant, gain, score: det.score };
    }
    if (!logo && star) preview = star.frame; // show the frame where the logo is easy to see
    return { info, logo, star, preview, average: avg };
  }

  // The lower right part of one frame, made smaller to be quick.
  function starIn(canvas, W, H) {
    const x0 = Math.round(W * 0.5), y0 = Math.round(H * 0.45), k = Math.min(1, 540 / Math.min(W, H));
    const c = canvasOf(Math.round((W - x0) * k), Math.round((H - y0) * k)), ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas, x0, y0, W - x0, H - y0, 0, 0, c.width, c.height);
    const hit = root.WMTrack.find(ctx.getImageData(0, 0, c.width, c.height));
    if (!hit) return null;
    const size = hit.size / k;
    return { x: Math.round(x0 + hit.cx / k - size / 2), y: Math.round(y0 + hit.cy / k - size / 2), size: Math.round(size), score: hit.score };
  }

  // ---------- a box the user drew around a logo ----------

  // Follow a sparkle around the box through the whole video. In joined or
  // edited clips it changes place, shakes and fades, or is missing for a while.
  async function trackIn(file, info, box, onProgress, signal) {
    if (Math.max(box.w, box.h) > 420) return null;
    // room around the box: the logo sits a little elsewhere in every clip
    const pad = Math.round(Math.max(Math.min(info.width, info.height) * 0.07, Math.max(box.w, box.h) * 0.25));
    const x = Math.max(0, box.x - pad), y = Math.max(0, box.y - pad);
    const w = Math.min(info.width, box.x + box.w + pad) - x, h = Math.min(info.height, box.y + box.h + pad) - y;
    const mb = M(), input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
    const ctx = canvasOf(w, h).getContext('2d', { willReadFrequently: true });
    const stars = [];
    let frames = [], times = [];
    const flush = async () => {
      const from = times[0] / info.duration, span = (times[times.length - 1] - times[0]) / info.duration;
      const found = await root.WMTrack.follow(frames, (p) => onProgress(from + span * p), signal);
      found.path.forEach((star, i) => stars.push({ time: times[i], star }));
      frames = []; times = [];
    };
    for await (const sample of new mb.VideoSampleSink(await input.getPrimaryVideoTrack()).samples()) {
      // draw the full frame moved to the left and up: only the box is kept
      sample.draw(ctx, -x, -y, info.width, info.height);
      times.push(sample.timestamp);
      sample.close();
      frames.push(ctx.getImageData(0, 0, w, h));
      if (frames.length >= 360) await flush(); // in parts, to keep memory low
    }
    if (frames.length) await flush();
    return stars.some((s) => s.star) ? { x, y, w, h, stars } : null;
  }

  // The star of the frame shown at this time.
  function starAt(track, time) {
    const list = track.stars;
    let lo = 0, hi = list.length - 1;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid].time < time - 0.002) lo = mid + 1; else hi = mid; }
    return list[lo].star;
  }

  function centerInside(logo, box) {
    const cx = logo.x + logo.size / 2, cy = logo.y + logo.size / 2;
    return cx >= box.x && cy >= box.y && cx <= box.x + box.w && cy <= box.y + box.h;
  }

  // The user says "there is a logo in here". First look for the known sparkle
  // inside the box, anywhere in the frame: if it's there it can be un-blended
  // exactly. detectAnywhere() searches the lower-right part of a picture, so
  // the box is placed there (edge pixels are repeated to fill the rest).
  function sparkleIn(avg, box) {
    const margin = 12, side = Math.max(box.w, box.h) + margin * 2;
    if (side > 400) return null;
    const S = side * 2, crop = new ImageData(S, S), W = avg.width, H = avg.height;
    const ox = Math.min(W, box.x + box.w + margin) - S, oy = Math.min(H, box.y + box.h + margin) - S;
    for (let y = 0; y < S; y++) {
      const sy = Math.max(0, Math.min(H - 1, oy + y));
      for (let x = 0; x < S; x++) {
        const i = (sy * W + Math.max(0, Math.min(W - 1, ox + x))) * 4, j = (y * S + x) * 4;
        crop.data[j] = avg.data[i]; crop.data[j + 1] = avg.data[i + 1]; crop.data[j + 2] = avg.data[i + 2]; crop.data[j + 3] = 255;
      }
    }
    const det = root.WMCore.detectAnywhere(crop);
    if (!det.found) return null;
    const x = det.x + ox, y = det.y + oy;
    if (x < 0 || y < 0 || x + det.size > W || y + det.size > H) return null;
    const gain = root.WMCore.robustGain(avg, { x, y, size: det.size }, root.WMCore.getMask(det.variant, det.size));
    return { x, y, size: det.size, variant: det.variant, gain: gain || det.gain, score: det.score };
  }

  // Any other logo: compare the box on the averaged frame with a smooth fill
  // from its surroundings. What stands out is the logo, so only that part is
  // rebuilt and the clean video around it inside the box is left alone.
  function shapeIn(avg, box) {
    const W = avg.width, H = avg.height, pad = 16;
    const x0 = Math.max(0, box.x - pad), y0 = Math.max(0, box.y - pad);
    const w = Math.min(W, box.x + box.w + pad) - x0, h = Math.min(H, box.y + box.h + pad) - y0;
    const crop = { data: new Uint8ClampedArray(w * h * 4), width: w, height: h };
    const inside = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      crop.data.set(avg.data.subarray(((y0 + y) * W + x0) * 4, ((y0 + y) * W + x0 + w) * 4), y * w * 4);
      for (let x = 0; x < w; x++) {
        const fx = x0 + x, fy = y0 + y;
        if (fx >= box.x && fx < box.x + box.w && fy >= box.y && fy < box.y + box.h) inside[y * w + x] = 1;
      }
    }
    const bg = root.WMCore.inpaint(crop, inside, { grow: 0, grain: false, smooth: 40 });
    const diff = new Uint8Array(w * h);
    let area = 0;
    for (let i = 0; i < w * h; i++) {
      if (!inside[i]) continue;
      area++;
      const j = i * 4;
      diff[i] = Math.max(Math.abs(crop.data[j] - bg.data[j]), Math.abs(crop.data[j + 1] - bg.data[j + 1]), Math.abs(crop.data[j + 2] - bg.data[j + 2]));
    }
    // A still, detailed background stands out too: raise the bar until only a
    // logo-sized part is left. If that never happens, trust the whole box.
    let part = inside;
    for (const limit of [14, 28, 45, 70]) {
      const seen = diff.map((d) => (d > limit ? 1 : 0));
      const count = seen.reduce((n, v) => n + v, 0);
      if (count < area * 0.01) break;
      if (count < area * 0.35) { part = root.WMCore.dilate(seen, w, h, 4); break; }
    }
    const mask = new Uint8Array(W * H);
    for (let i = 0; i < w * h; i++) if (part[i] && inside[i]) mask[(y0 + ((i / w) | 0)) * W + x0 + (i % w)] = 1;
    // Clear: no sharp steps around the box, because the moving scene averaged
    // out. Then the logo's real shape and opacity can be measured well.
    const steps = [];
    for (let y = 1; y < h; y++) {
      for (let x = 1; x < w; x++) {
        const i = y * w + x, j = i * 4;
        if (inside[i] || inside[i - 1] || inside[i - w]) continue;
        let step = 0;
        for (let c = 0; c < 3; c++) step = Math.max(step, Math.abs(crop.data[j + c] - crop.data[j + c - 4]), Math.abs(crop.data[j + c] - crop.data[j + c - w * 4]));
        steps.push(step);
      }
    }
    steps.sort((a, b) => a - b);
    return { mask, clear: steps[Math.floor(steps.length * 0.98)] <= 10 };
  }

  /**
   * What to remove for a box drawn around a logo.
   * @param {File} file
   * @param {object} analysis  from analyze()
   * @param {{x: number, y: number, w: number, h: number}} box  in video pixels
   * @returns {Promise<{track: object|null, logo: object|null, mask: Uint8Array|null}>}  one of them is set
   */
  async function fromMark(file, analysis, box, onProgress, signal) {
    const track = await trackIn(file, analysis.info, box, onProgress, signal);
    if (track) return { track, logo: null, mask: null };
    const near = [sparkleIn(analysis.average, box), analysis.logo].filter((l) => l && centerInside(l, box));
    const exact = near.find((l) => l.score >= 0.85);
    if (exact) return { logo: exact, mask: null };
    // A look-alike icon: removing it as a Gemini sparkle would leave a faint
    // outline, so its real shape is better whenever it can be measured.
    const shape = shapeIn(analysis.average, box);
    return near.length && !shape.clear ? { logo: near[0], mask: null } : { logo: null, mask: shape.mask };
  }

  // ---------- per-frame work ----------

  // Rectangles of the frame we touch: around the logo and around painted areas.
  function workRegions(W, H, logo, paint, track) {
    const regions = [];
    if (track) regions.push({ kind: 'track', x: track.x, y: track.y, x1: track.x + track.w, y1: track.y + track.h });
    if (logo) {
      const pad = 24;
      regions.push({ kind: 'logo', x: Math.max(0, logo.x - pad), y: Math.max(0, logo.y - pad), w: 0, h: 0, x1: Math.min(W, logo.x + logo.size + pad), y1: Math.min(H, logo.y + logo.size + pad) });
    }
    if (paint) {
      for (const b of root.WMFill.blobs(paint, W, H)) {
        const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
        const pad = Math.max(32, Math.round(Math.max(bw, bh) * 0.75));
        regions.push({ kind: 'paint', x: Math.max(0, b.x0 - pad), y: Math.max(0, b.y0 - pad), x1: Math.min(W, b.x1 + pad + 1), y1: Math.min(H, b.y1 + pad + 1) });
      }
    }
    for (const r of regions) { r.w = r.x1 - r.x; r.h = r.y1 - r.y; }
    return regions;
  }

  function cropMask(mask, W, r) {
    const m = new Uint8Array(r.w * r.h);
    let any = false;
    for (let y = 0; y < r.h; y++) {
      for (let x = 0; x < r.w; x++) {
        if (mask[(r.y + y) * W + r.x + x]) { m[y * r.w + x] = 1; any = true; }
      }
    }
    return any ? m : null;
  }

  // For a painted area: measure the fixed overlay on the averaged frame. The
  // moving background averages out to a smooth surface, so filling the painted
  // area of the average from its surroundings gives the background, and the
  // difference is the overlay. A semi-transparent white overlay (text, logos)
  // gets an exact per-pixel opacity and is un-blended in every frame; anything
  // else (solid or dark objects) is filled from the surroundings per frame.
  function overlayModel(avg, mask, r) {
    const W = avg.width, n = r.w * r.h;
    const crop = { data: new Uint8ClampedArray(n * 4), width: r.w, height: r.h };
    for (let y = 0; y < r.h; y++) crop.data.set(avg.data.subarray(((r.y + y) * W + r.x) * 4, ((r.y + y) * W + r.x + r.w) * 4), y * r.w * 4);
    const grown = root.WMCore.dilate(mask, r.w, r.h, 2);
    const bg = root.WMCore.inpaint(crop, grown, { grow: 0, grain: false, smooth: 24 });
    const alpha = new Float32Array(n), fill = new Uint8Array(n);
    const lum = (d, i) => 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
    for (let i = 0; i < n; i++) {
      if (!grown[i]) continue;
      const a = lum(crop.data, i), b = lum(bg.data, i);
      const diff = a - b;
      if (diff < -10) { fill[i] = 1; continue; }            // darker than the background: not a white overlay
      const al = b < 250 ? diff / (255 - b) : 0;
      if (al >= 0.6) fill[i] = 1;                           // nearly solid: recovering would only show noise
      else if (al > 0.015) alpha[i] = al;
    }
    let anyFill = false;
    for (let i = 0; i < n; i++) if (fill[i]) { anyFill = true; break; }
    return { alpha, fill: anyFill ? root.WMCore.dilate(fill, r.w, r.h, 1) : null };
  }

  function applyOverlay(img, model) {
    const d = img.data, a = model.alpha;
    for (let i = 0; i < a.length; i++) {
      const al = a[i];
      if (!al || (model.fill && model.fill[i])) continue;
      const j = i * 4, k = 1 / (1 - al);
      d[j] = (d[j] - al * 255) * k; d[j + 1] = (d[j + 1] - al * 255) * k; d[j + 2] = (d[j + 2] - al * 255) * k;
    }
    if (!model.fill) return img;
    const out = root.WMCore.inpaint(img, model.fill, { grow: 0, grain: false, smooth: 6 });
    return new ImageData(new Uint8ClampedArray(out.data.buffer), img.width, img.height);
  }

  /**
   * Process the whole video.
   * @param {File} file
   * @param {{logo: object|null, track: object|null, paint: Uint8Array|null, average: ImageData, bitrate: number}} plan
   * @param {(p: {progress: number, message?: string}) => void} onProgress
   * @param {AbortSignal} [signal]
   * @returns {Promise<{blob: Blob, mime: string, ext: string}>}
   */
  async function process(file, plan, onProgress, signal) {
    await loadLibrary();
    const mb = M();
    const input = new mb.Input({ source: new mb.BlobSource(file), formats: mb.ALL_FORMATS });
    const vt = await input.getPrimaryVideoTrack();
    const W = vt.displayWidth, H = vt.displayHeight;
    const regions = workRegions(W, H, plan.logo, plan.paint, plan.track);
    const models = regions.map((r) => {
      if (r.kind !== 'paint') return null;
      const m = cropMask(plan.paint, W, r);
      return m ? overlayModel(plan.average, m, r) : null;
    });

    // MP4/H.264 when the browser can encode it, otherwise WebM/VP9
    const bitrate = Math.max(2e6, Math.round((plan.bitrate || 4e6) * 1.25));
    let format = new mb.Mp4OutputFormat({ fastStart: 'in-memory' }), codec = 'avc', mime = 'video/mp4', ext = 'mp4';
    if (!(await mb.canEncodeVideo('avc', { width: W, height: H, bitrate }))) {
      format = new mb.WebMOutputFormat(); codec = 'vp9'; mime = 'video/webm'; ext = 'webm';
    }
    const output = new mb.Output({ format, target: new mb.BufferTarget() });

    // a few canvases in rotation so the encoder can still read the previous frame
    const pool = [canvasOf(W, H), canvasOf(W, H), canvasOf(W, H)];
    let poolIdx = 0;
    // Only the small boxes around the logo / painted areas are read back to the
    // CPU; the full frame stays on the graphics card (reading whole frames was
    // the slow part).
    const boxes = regions.map((r) => {
      const c = canvasOf(r.w, r.h);
      return { c, ctx: c.getContext('2d', { willReadFrequently: true }) };
    });

    const conversion = await mb.Conversion.init({
      input,
      output,
      video: {
        codec,
        bitrate,
        forceTranscode: true,
        keyFrameInterval: 2,
        process: async (sample) => {
          const cv = pool[poolIdx++ % pool.length];
          const ctx = cv.getContext('2d');
          sample.draw(ctx, 0, 0, W, H);
          for (let i = 0; i < regions.length; i++) {
            const r = regions[i], box = boxes[i];
            const star = r.kind === 'track' ? starAt(plan.track, sample.timestamp) : null;
            if (r.kind === 'track' && !star) continue; // no logo in this frame
            box.ctx.clearRect(0, 0, r.w, r.h);
            box.ctx.drawImage(cv, r.x, r.y, r.w, r.h, 0, 0, r.w, r.h);
            let img = box.ctx.getImageData(0, 0, r.w, r.h);
            if (star) {
              root.WMTrack.erase(img, star);
            } else if (r.kind === 'logo') {
              const place = { x: plan.logo.x - r.x, y: plan.logo.y - r.y, size: plan.logo.size };
              const out = root.WMCore.removeAt(img, place, plan.logo.variant, plan.logo.gain, { maxAlpha: 0.6 });
              img = new ImageData(new Uint8ClampedArray(out.data.buffer), r.w, r.h);
            } else if (models[i]) {
              img = applyOverlay(img, models[i]);
            }
            box.ctx.putImageData(img, 0, 0);
            ctx.drawImage(box.c, r.x, r.y);
          }
          return cv;
        },
      },
      // audio is copied as-is when the container allows it (no quality loss)
      // no metadata is carried over: that's where the hidden AI label lives
      tags: {},
    });
    if (!conversion.isValid) throw new Error('This video format is not supported by your browser.');
    conversion.onProgress = (p) => onProgress && onProgress({ progress: p });
    if (signal) signal.addEventListener('abort', () => conversion.cancel(), { once: true });
    await conversion.execute();
    const buf = output.target.buffer;
    let blob = new Blob([buf], { type: mime });
    // and anything else that still marks it as AI-made (C2PA, XMP, udta)
    if (ext === 'mp4' && root.WMMeta) {
      try { blob = (await root.WMMeta.clean(blob)).blob; } catch (e) { console.warn('metadata clean-up skipped', e); }
    }
    return { blob, mime, ext };
  }

  root.WMVideo = { supported, analyze, fromMark, process };
})(window);
