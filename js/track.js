/*
 * Unsparkle – follows a Gemini sparkle that is not in the same place for the
 * whole video: clips joined together, zoomed, shaken, flashed or faded by an
 * editing app. The star is measured in every frame (position, size and white
 * level) and un-blended there.
 */
(function (root) {
  'use strict';
  const BASE = 96;
  const MIN = 24, MAX = 180;      // star size in pixels
  const SURE = 0.7, KEEP = 0.36;  // match needed to find a star / to keep following it
  const GAP = 8;                  // frames it may be invisible for (flash)
  const NEW = '96-20260520';

  // Star opacity at any size and sub-pixel position. u, v run from 0 to 1.
  function sampler(variant) {
    const m = root.WMCore.getMask(variant, BASE);
    return (u, v) => {
      const x = u * BASE - 0.5, y = v * BASE - 0.5;
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
      const at = (i, j) => (i < 0 || j < 0 || i >= BASE || j >= BASE ? 0 : m[j * BASE + i]);
      return (at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx) * (1 - fy) + (at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx) * fy;
    };
  }

  // Points on the outline of the star with their inward direction (unit size,
  // centre 0,0).
  function outline(sample) {
    const pts = [], e = 1.5 / BASE, all = [];
    for (let j = 0; j < 48; j++) {
      for (let i = 0; i < 48; i++) {
        const u = (i + 0.5) / 48, v = (j + 0.5) / 48;
        const gx = sample(u + e, v) - sample(u - e, v), gy = sample(u, v + e) - sample(u, v - e);
        all.push({ u: u - 0.5, v: v - 0.5, gx, gy, m: Math.hypot(gx, gy) });
      }
    }
    const top = Math.max(...all.map((p) => p.m));
    for (const p of all) if (p.m > top * 0.45) pts.push({ u: p.u, v: p.v, nx: p.gx / p.m, ny: p.gy / p.m });
    return pts;
  }

  // Direction of the brightness change at every pixel, with strong and weak
  // edges counted almost equally: a spark must not outweigh the star.
  function edges(img) {
    const { data, width: w, height: h } = img, L = new Float32Array(w * h), B = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) L[i] = 0.299 * data[i * 4] + 0.587 * data[i * 4 + 1] + 0.114 * data[i * 4 + 2];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        B[i] = (L[i] * 4 + (L[i - 1] + L[i + 1] + L[i - w] + L[i + w]) * 2 + L[i - w - 1] + L[i - w + 1] + L[i + w - 1] + L[i + w + 1]) / 16;
      }
    }
    const gx = new Float32Array(w * h), gy = new Float32Array(w * h);
    for (let y = 2; y < h - 2; y++) {
      for (let x = 2; x < w - 2; x++) {
        const i = y * w + x, dx = B[i + 1] - B[i - 1], dy = B[i + w] - B[i - w], k = 1 / (Math.hypot(dx, dy) + 3);
        gx[i] = dx * k; gy[i] = dy * k;
      }
    }
    return { gx, gy, w, h };
  }

  function scoreAt(E, pts, cx, cy, size, step) {
    let s = 0, n = 0;
    for (let k = 0; k < pts.length; k += step) {
      const p = pts[k], x = Math.round(cx + p.u * size - 0.5), y = Math.round(cy + p.v * size - 0.5);
      n++;
      if (x < 0 || y < 0 || x >= E.w || y >= E.h) continue;
      const i = y * E.w + x;
      s += E.gx[i] * p.nx + E.gy[i] * p.ny;
    }
    return s / n;
  }

  // Same, between pixels: for the final fine position.
  function scoreFine(E, pts, cx, cy, size) {
    let s = 0;
    for (const p of pts) {
      const x = cx + p.u * size - 0.5, y = cy + p.v * size - 0.5, x0 = Math.floor(x), y0 = Math.floor(y);
      if (x0 < 0 || y0 < 0 || x0 + 1 >= E.w || y0 + 1 >= E.h) continue;
      const fx = x - x0, fy = y - y0, i = y0 * E.w + x0;
      const a = (1 - fx) * (1 - fy), b = fx * (1 - fy), c = (1 - fx) * fy, d = fx * fy;
      s += (E.gx[i] * a + E.gx[i + 1] * b + E.gx[i + E.w] * c + E.gx[i + E.w + 1] * d) * p.nx
        + (E.gy[i] * a + E.gy[i + 1] * b + E.gy[i + E.w] * c + E.gy[i + E.w + 1] * d) * p.ny;
    }
    return s / pts.length;
  }

  function refine(E, pts, at) {
    let best = { ...at, score: scoreFine(E, pts, at.cx, at.cy, at.size) };
    for (let d = 1.5; d > 0.08; d *= 0.6) {
      for (let again = true, n = 0; again && n < 12; n++) {
        again = false;
        for (const [a, b, c] of [[d, 0, 0], [-d, 0, 0], [0, d, 0], [0, -d, 0], [0, 0, d * 1.4], [0, 0, -d * 1.4]]) {
          const t = { cx: best.cx + a, cy: best.cy + b, size: best.size + c };
          t.score = scoreFine(E, pts, t.cx, t.cy, t.size);
          if (t.score > best.score + 1e-5) { best = t; again = true; }
        }
      }
    }
    return best;
  }

  // Look for the star around a position (or everywhere when near is null).
  function search(E, pts, near, reach, sizes) {
    let best = null;
    const step = Math.max(1, Math.floor(pts.length / 120));
    for (const size of sizes) {
      const move = near ? 2 : Math.max(2, Math.round(size / 24));
      const x0 = near ? near.cx - reach : size / 2, x1 = near ? near.cx + reach : E.w - size / 2;
      const y0 = near ? near.cy - reach : size / 2, y1 = near ? near.cy + reach : E.h - size / 2;
      for (let y = y0; y <= y1; y += move) {
        for (let x = x0; x <= x1; x += move) {
          // a quick look at a few points rules out most places
          if (!near && scoreAt(E, pts, x, y, size, step * 5) < 0.4) continue;
          const s = scoreAt(E, pts, x, y, size, step);
          if (!best || s > best.score) best = { cx: x, cy: y, size, score: s };
        }
      }
    }
    return best && refine(E, pts, best);
  }

  const around = (s) => [0.94, 0.97, 1, 1.03, 1.06].map((k) => s * k);

  // ---------- white level + removal ----------

  // How bright the star's "white" is in this frame (255 in the original clip,
  // less after a fade, more even after a flash): compare pixels just inside and
  // just outside the outline.
  function level(img, pts, sample, at) {
    const { data, width: w, height: h } = img, est = [[], [], []], reach = Math.max(2.5, at.size * 0.05);
    const px = (p, k) => {
      const x = Math.round(at.cx + p.u * at.size + p.nx * k - 0.5), y = Math.round(at.cy + p.v * at.size + p.ny * k - 0.5);
      if (x < 0 || y < 0 || x >= w || y >= h) return null;
      return { i: (y * w + x) * 4, a: sample((x + 0.5 - at.cx) / at.size + 0.5, (y + 0.5 - at.cy) / at.size + 0.5) };
    };
    for (const p of pts) {
      const q = px(p, reach), o = px(p, -reach);
      if (!q || !o || q.a - o.a < 0.15) continue;
      for (let c = 0; c < 3; c++) est[c].push((data[q.i + c] * (1 - o.a) - data[o.i + c] * (1 - q.a)) / (q.a - o.a));
    }
    if (est[0].length < 12) return null;
    return est.map((e) => e.sort((x, y) => x - y)[e.length >> 1]);
  }

  // The line around the star: 256 points with their inward direction.
  let contour = null;
  function rim() {
    if (contour) return contour;
    const sample = sampler(NEW), half = sample(0.5, 0.5) / 2, e = 1.5 / BASE;
    contour = [];
    for (let k = 0; k < 256; k++) {
      const t = ((k + 0.5) / 256) * Math.PI * 2, c = Math.cos(t), s = Math.sin(t);
      let r = 0.5;
      while (r > 0 && sample(0.5 + c * r, 0.5 + s * r) < half) r -= 0.002;
      const u = 0.5 + c * r, v = 0.5 + s * r;
      const gx = sample(u + e, v) - sample(u - e, v), gy = sample(u, v + e) - sample(u, v - e), m = Math.hypot(gx, gy) || 1;
      contour.push({ u: u - 0.5, v: v - 0.5, nx: gx / m, ny: gy / m, part: k >> 5 });
    }
    return contour;
  }

  // In a shaken frame the star is blurred by the movement, which leaves a thin
  // line where its rim was. Measure that line (in 8 parts, as the blur has a
  // direction) and take it away. Only what clearly stands out from the scene's
  // own detail counts as a line.
  const WIDE = 4;
  function clearRim(img, at) {
    const { data, width: w, height: h } = img, pts = rim(), n = WIDE * 2 + 1;
    const seen = Array.from({ length: 8 * n * 3 }, () => []);
    const read = (x, y, c) => {
      const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, i = (y0 * w + x0) * 4 + c;
      return (data[i] * (1 - fx) + data[i + 4] * fx) * (1 - fy) + (data[i + w * 4] * (1 - fx) + data[i + w * 4 + 4] * fx) * fy;
    };
    for (const p of pts) {
      const x = at.cx + p.u * at.size - 0.5, y = at.cy + p.v * at.size - 0.5, far = WIDE + 1;
      if (x < far + 1 || y < far + 1 || x > w - far - 2 || y > h - far - 2) continue;
      for (let c = 0; c < 3; c++) {
        const out = read(x - p.nx * far, y - p.ny * far, c), inn = read(x + p.nx * far, y + p.ny * far, c);
        for (let k = -WIDE; k <= WIDE; k++) seen[(p.part * n + k + WIDE) * 3 + c].push(read(x + p.nx * k, y + p.ny * k, c) - out - ((inn - out) * (k + far)) / (far * 2));
      }
    }
    const line = seen.map((s) => {
      if (s.length < 12) return 0;
      s.sort((a, b) => a - b);
      const mid = s[s.length >> 1], spread = (s[Math.floor(s.length * 0.75)] - s[s.length >> 2]) / Math.sqrt(s.length) * 1.4;
      return mid ? mid * Math.max(0, 1 - (spread / mid) ** 2) : 0;
    });
    const r = at.size / 2 + WIDE + 1;
    for (let y = Math.max(0, Math.floor(at.cy - r)); y < Math.min(h, at.cy + r); y++) {
      for (let x = Math.max(0, Math.floor(at.cx - r)); x < Math.min(w, at.cx + r); x++) {
        let near = null, low = (WIDE + 1) ** 2;
        for (const p of pts) {
          const d = (x + 0.5 - at.cx - p.u * at.size) ** 2 + (y + 0.5 - at.cy - p.v * at.size) ** 2;
          if (d < low) { low = d; near = p; }
        }
        if (!near) continue;
        const k = (x + 0.5 - at.cx - near.u * at.size) * near.nx + (y + 0.5 - at.cy - near.v * at.size) * near.ny + WIDE;
        const k0 = Math.floor(k), f = k - k0;
        for (let c = 0; c < 3; c++) {
          const get = (j) => (j < 0 || j >= n ? 0 : line[(near.part * n + j) * 3 + c]);
          data[(y * w + x) * 4 + c] -= get(k0) * (1 - f) + get(k0 + 1) * f;
        }
      }
    }
  }

  // Un-blend the star: seen = star * a + scene * (1 - a), solved for the scene.
  // Un-blending also makes compression noise stronger, so the spot is evened
  // out a little afterwards: only between similar pixels, details stay.
  function erase(img, at) {
    const { sample, level: L } = at, { data, width: w, height: h } = img, r = at.size * REACH;
    const x0 = Math.max(0, Math.floor(at.cx - r)), y0 = Math.max(0, Math.floor(at.cy - r));
    const x1 = Math.min(w, Math.ceil(at.cx + r)), y1 = Math.min(h, Math.ceil(at.cy + r));
    const touched = [];
    for (let y = y0; y < y1; y++) {
      for (let x = x0; x < x1; x++) {
        const a = sample((x + 0.5 - at.cx) / at.size + 0.5, (y + 0.5 - at.cy) / at.size + 0.5);
        if (Math.abs(a) < 0.004) continue;
        const i = (y * w + x) * 4;
        for (let c = 0; c < 3; c++) data[i + c] = (data[i + c] - a * L[c]) / (1 - a);
        if (Math.abs(a) > 0.015) touched.push(x, y);
      }
    }
    clearRim(img, at);
    const src = data.slice(), lum = (i) => 0.299 * src[i] + 0.587 * src[i + 1] + 0.114 * src[i + 2];
    for (let k = 0; k < touched.length; k += 2) {
      const x = touched[k], y = touched[k + 1], i = (y * w + x) * 4, l = lum(i);
      const s = [0, 0, 0];
      let t = 0;
      for (let v = Math.max(0, y - 2); v <= Math.min(h - 1, y + 2); v++) {
        for (let u = Math.max(0, x - 2); u <= Math.min(w - 1, x + 2); u++) {
          const j = (v * w + u) * 4, d = lum(j) - l, g = Math.exp(-(d * d) / 200 - ((u - x) ** 2 + (v - y) ** 2) / 5);
          t += g;
          for (let c = 0; c < 3; c++) s[c] += src[j + c] * g;
        }
      }
      for (let c = 0; c < 3; c++) data[i + c] = s[c] / t;
    }
  }

  // Editing apps blur, sharpen and re-compress a clip, which changes the rim of
  // the star. So its real opacity is measured from the clip itself: on every
  // frame, compare what is seen with a smooth fill from around the star. The
  // star has 8 equal parts, so they are averaged, which removes most of the
  // scene that shows through. Returns a sampler like sampler() does.
  const REACH = 0.62; // half the measured square, in star sizes
  function learn(frames, path, sample, from, to) {
    const use = [];
    for (let i = from; i < to; i++) if (path[i] && !path[i].guess && path[i].score > 0.75) use.push(i);
    if (use.length < 8) return null;
    const pick = use.filter((_, k) => k % Math.ceil(use.length / 32) === 0);
    const size = path[pick[pick.length >> 1]].size;
    const n = Math.ceil(size * REACH * 2) + 1, seen = []; // a grid of half pixels, one corner of the star
    for (const i of pick) {
      const img = frames[i], at = path[i], w = img.width, h = img.height, r = at.size * REACH;
      const mask = new Uint8Array(w * h);
      for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) if (sample((x + 0.5 - at.cx) / at.size + 0.5, (y + 0.5 - at.cy) / at.size + 0.5) > 0.004) mask[y * w + x] = 1;
      }
      const bg = root.WMCore.inpaint(img, root.WMCore.dilate(mask, w, h, 4), { grow: 0, grain: false, smooth: 24 }).data;
      for (let y = Math.max(0, Math.floor(at.cy - r)); y < Math.min(h, at.cy + r); y++) {
        for (let x = Math.max(0, Math.floor(at.cx - r)); x < Math.min(w, at.cx + r); x++) {
          const j = (y * w + x) * 4 + 1, room = at.level[1] - bg[j];
          if (room < 40) continue;
          const a = Math.abs(x + 0.5 - at.cx) / at.size, b = Math.abs(y + 0.5 - at.cy) / at.size;
          const p = Math.max(a, b) * size * 2, q = Math.min(a, b) * size * 2;
          if (p < n - 1) seen.push(p, q, (img.data[j] - bg[j]) / room);
        }
      }
    }
    // Start from the known star and correct it a few times by what was seen.
    const grid = new Float32Array(n * n), sum = new Float32Array(n * n), weight = new Float32Array(n * n);
    for (let q = 0; q < n; q++) for (let p = 0; p < n; p++) grid[q * n + p] = sample(p / 2 / size + 0.5, q / 2 / size + 0.5);
    for (let round = 0; round < 6; round++) {
      sum.fill(0); weight.fill(0);
      for (let k = 0; k < seen.length; k += 3) {
        const x = seen[k], y = seen[k + 1], x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0, i = y0 * n + x0;
        const at = [i, i + 1, i + n, i + n + 1], w = [(1 - fx) * (1 - fy), fx * (1 - fy), (1 - fx) * fy, fx * fy];
        const off = seen[k + 2] - w.reduce((t, v, c) => t + v * grid[at[c]], 0);
        const trust = 1 / (1 + (off / 0.04) ** 2); // sparks and other bright spots count little
        for (let c = 0; c < 4; c++) { sum[at[c]] += off * w[c] * trust; weight[at[c]] += w[c] * trust; }
      }
      for (let q = 0; q < n; q++) {
        for (let p = q; p < n; p++) {
          const i = q * n + p, j = p * n + q, t = weight[i] + (i === j ? 0 : weight[j]);
          if (t > 1) grid[i] = grid[j] = grid[i] + (sum[i] + (i === j ? 0 : sum[j])) / (t + 4);
        }
      }
    }
    return (u, v) => {
      const x = Math.abs(u - 0.5) * size * 2, y = Math.abs(v - 0.5) * size * 2, x0 = Math.floor(x), y0 = Math.floor(y);
      if (x0 + 1 >= n || y0 + 1 >= n) return 0;
      const fx = x - x0, fy = y - y0, i = y0 * n + x0;
      return (grid[i] * (1 - fx) + grid[i + 1] * fx) * (1 - fy) + (grid[i + n] * (1 - fx) + grid[i + n + 1] * fx) * fy;
    };
  }

  // How rough the picture is where the star was, if it is removed like this.
  // A wrong position or white level leaves an outline, which is rough.
  function rough(img, at) {
    const { data, width: w, height: h } = img, r = at.size * REACH, sample = at.sample, L = at.level[1];
    const x0 = Math.max(0, Math.floor(at.cx - r)), y0 = Math.max(0, Math.floor(at.cy - r)), x1 = Math.min(w, at.cx + r), y1 = Math.min(h, at.cy + r);
    const row = new Float32Array(w);
    let s = 0;
    for (let y = y0; y < y1; y++) {
      let left = 0;
      for (let x = x0; x < x1; x++) {
        const a = sample((x + 0.5 - at.cx) / at.size + 0.5, (y + 0.5 - at.cy) / at.size + 0.5), v = (data[(y * w + x) * 4 + 1] - a * L) / (1 - a);
        if (x > x0) s += Math.sqrt(Math.abs(v - left) + 1);
        if (y > y0) s += Math.sqrt(Math.abs(v - row[x]) + 1);
        row[x] = left = v;
      }
    }
    return s;
  }

  // Fine-tune position and size so that the least outline is left, and measure
  // the white level again with the real shape.
  function settle(img, pts, at) {
    let best = { ...at, level: level(img, pts, at.sample, at) || at.level }, low = rough(img, best);
    for (const d of [0.3, 0.15, 0.07]) {
      for (const [x, y, z] of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
        for (const sign of [d, -d]) {
          for (let n = 0; n < 3; n++) {
            const t = { ...best, cx: best.cx + x * sign, cy: best.cy + y * sign, size: best.size + z * sign * 1.5 };
            const s = rough(img, t);
            if (s >= low) break;
            low = s; best = t;
          }
        }
      }
    }
    return { ...best, level: level(img, pts, at.sample, best) || best.level };
  }

  // Where one clip ends and the next begins.
  function cuts(frames) {
    const list = [0];
    for (let i = 1; i < frames.length; i++) {
      const a = frames[i - 1].data, b = frames[i].data;
      let d = 0, n = 0;
      for (let j = 1; j < a.length; j += 28) { d += Math.abs(a[j] - b[j]); n++; }
      if (d / n > 14) list.push(i);
    }
    return list.concat(frames.length);
  }

  /**
   * @param {ImageData[]} frames  the marked part of every frame
   * @param {(p: number) => void} [onProgress]
   * @param {AbortSignal} [signal]
   * @returns {Promise<{variant: string, path: Array<object|null>}>}  star per frame
   */
  async function follow(frames, onProgress, signal) {
    const pts = outline(sampler(NEW)), N = frames.length, path = new Array(N).fill(null);
    if (!N) return { variant: NEW, path };
    const sizes = [];
    for (let s = MIN; s <= Math.min(MAX, frames[0].width, frames[0].height); s *= 1.07) sizes.push(s);
    let last = performance.now();
    const breathe = async (i) => {
      if (performance.now() - last < 100) return;
      if (signal && signal.aborted) throw new DOMException('Cancelled', 'AbortError');
      if (onProgress) onProgress(i / N);
      await new Promise((r) => setTimeout(r));
      last = performance.now();
    };
    // Every few frames look everywhere in the box; once found, follow the star
    // frame by frame in both directions.
    for (let i = 0; i < N; i += 6) {
      await breathe(i);
      if (path[i]) continue;
      const hit = search(edges(frames[i]), pts, null, 0, sizes);
      if (!hit || hit.score < SURE) continue;
      const found = [[i, hit]];
      for (const dir of [-1, 1]) {
        let prev = hit;
        for (let k = i + dir, miss = 0; k >= 0 && k < N && !path[k] && miss < GAP; k += dir) {
          const e = edges(frames[k]);
          let t = search(e, pts, prev, 6, around(prev.size));
          if (t.score < SURE) {
            // shaken or after a flash: it may have jumped
            const wide = search(e, pts, prev, Math.max(32, prev.size * 0.7), around(prev.size));
            if (wide.score > t.score + 0.1) t = wide;
          }
          if (t.score >= KEEP && Math.abs(t.size / prev.size - 1) < 0.12) { found.push([k, t]); prev = t; miss = 0; } else miss++;
          await breathe(k);
        }
      }
      // a real logo stays for a while; a glint that looks like a star doesn't
      if (found.length >= 6 || found.length >= N / 2) for (const [k, t] of found) path[k] = t;
    }
    // very faint in between (end of a flash or fade): use the nearest position
    for (let i = 0; i < N; i++) {
      if (path[i]) continue;
      for (let d = 1; d <= GAP && !path[i]; d++) {
        const near = [path[i - d], path[i + d]].find((t) => t && !t.guess);
        if (!near) continue;
        if (scoreFine(edges(frames[i]), pts, near.cx, near.cy, near.size) > 0.1) path[i] = { ...near, guess: true };
        break;
      }
    }
    const measure = (variant) => {
      const sample = sampler(variant);
      return path.map((t, i) => t && level(frames[i], pts, sample, t));
    };
    // Gemini has used two opacities. With the wrong one the star would have to
    // be brighter than white.
    let variant = NEW, levels = measure(NEW);
    const peak = levels.filter(Boolean).map((l) => l[1]).sort((a, b) => a - b);
    if (peak.length && peak[peak.length >> 1] > 275) { variant = 'classic'; levels = measure(variant); }
    const stars = path.map((t, i) => (t && levels[i] ? { ...t, level: levels[i] } : null));
    const list = cuts(frames), base = sampler(variant), shapes = [];
    for (const t of stars) if (t) t.sample = base;
    for (let c = 0; c + 1 < list.length; c++) {
      let shape = learn(frames, stars, base, list[c], list[c + 1]);
      if (!shape) continue;
      const tuned = stars.slice(list[c], list[c + 1]).map((t, k) => t && settle(frames[list[c] + k], pts, { ...t, sample: shape }));
      shape = learn(frames, new Array(list[c]).fill(null).concat(tuned), base, list[c], list[c + 1]);
      shapes.push(shape);
      await breathe(N);
    }
    // every clip gets the shape that leaves the least behind
    for (let c = 0; c + 1 < list.length; c++) {
      const ids = [];
      for (let i = list[c]; i < list[c + 1]; i++) if (stars[i]) ids.push(i);
      let best = base, low = Infinity;
      for (const shape of [base, ...shapes]) {
        let s = 0;
        for (let k = 0; k < ids.length; k += Math.ceil(ids.length / 6)) s += rough(frames[ids[k]], { ...stars[ids[k]], sample: shape });
        if (s < low) { low = s; best = shape; }
      }
      for (const i of ids) { stars[i] = settle(frames[i], pts, { ...stars[i], sample: best }); await breathe(N); }
    }
    return { variant, path: stars, cuts: list, shapes: shapes.length };
  }

  /**
   * Look for a star anywhere in one picture.
   * @param {ImageData} img
   * @returns {{cx: number, cy: number, size: number, score: number}|null}
   */
  function find(img) {
    const sizes = [];
    for (let s = 18; s <= Math.min(110, img.width, img.height); s *= 1.07) sizes.push(s);
    const hit = search(edges(img), outline(sampler(NEW)), null, 0, sizes);
    return hit && hit.score >= 0.78 ? hit : null;
  }

  root.WMTrack = { follow, find, erase };
})(window);
