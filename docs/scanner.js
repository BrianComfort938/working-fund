(function () {
  "use strict";

  const MAX_SRC = 2400;
  const MAX_OUT = 1400;
  const DETECT_SIZE = 360;
  const QUALITY = 0.6;
  const PAD = 28;
  const HIT = 48;

  // Pure helpers. Images are plain {width, height, data} objects with RGBA data,
  // so these also run in Node.

  // H maps each `from` point to the matching `to` point (4 points, [x, y]).
  function solveHomography(from, to) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const x = from[i][0], y = from[i][1], u = to[i][0], v = to[i][1];
      A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -v * x, -v * y]); b.push(v);
    }
    for (let c = 0; c < 8; c++) {
      let p = c;
      for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
      if (Math.abs(A[p][c]) < 1e-10) throw new Error("degenerate quad");
      let t = A[c]; A[c] = A[p]; A[p] = t;
      t = b[c]; b[c] = b[p]; b[p] = t;
      for (let r = c + 1; r < 8; r++) {
        const f = A[r][c] / A[c][c];
        if (!f) continue;
        for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k];
        b[r] -= f * b[c];
      }
    }
    const h = new Array(9);
    for (let r = 7; r >= 0; r--) {
      let s = b[r];
      for (let k = r + 1; k < 8; k++) s -= A[r][k] * h[k];
      h[r] = s / A[r][r];
    }
    h[8] = 1;
    return h;
  }

  function mapPoint(H, x, y) {
    const z = H[6] * x + H[7] * y + H[8];
    return [(H[0] * x + H[1] * y + H[2]) / z, (H[3] * x + H[4] * y + H[5]) / z];
  }

  // Top-left, top-right, bottom-right, bottom-left, whatever order they were dragged into.
  function orderCorners(pts) {
    const cx = (pts[0][0] + pts[1][0] + pts[2][0] + pts[3][0]) / 4;
    const cy = (pts[0][1] + pts[1][1] + pts[2][1] + pts[3][1]) / 4;
    const sorted = pts.map((p) => [p[0], p[1]])
      .sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
    let first = 0;
    for (let i = 1; i < 4; i++) {
      if (sorted[i][0] + sorted[i][1] < sorted[first][0] + sorted[first][1]) first = i;
    }
    return sorted.slice(first).concat(sorted.slice(0, first));
  }

  const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);

  function quadSize(q) {
    return {
      width: Math.round(Math.max(dist(q[0], q[1]), dist(q[3], q[2]))),
      height: Math.round(Math.max(dist(q[0], q[3]), dist(q[1], q[2])))
    };
  }

  function polygonArea(q) {
    let a = 0;
    for (let i = 0; i < q.length; i++) {
      const p = q[i], n = q[(i + 1) % q.length];
      a += p[0] * n[1] - n[0] * p[1];
    }
    return Math.abs(a) / 2;
  }

  function insetRect(w, h, f) {
    return [[w * f, h * f], [w * (1 - f), h * f], [w * (1 - f), h * (1 - f)], [w * f, h * (1 - f)]];
  }

  function toGray(img) {
    const d = img.data, n = img.width * img.height, g = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = 0.299 * d[j] + 0.587 * d[j + 1] + 0.114 * d[j + 2];
    return g;
  }

  // Mean over a (2r+1) square, clipped at the edges. Integral image, so the
  // cost does not depend on r.
  function boxBlur(src, w, h, r) {
    const W1 = w + 1;
    const sat = new Float64Array(W1 * (h + 1));
    for (let y = 0; y < h; y++) {
      let row = 0;
      const o = (y + 1) * W1, p = y * W1, s = y * w;
      for (let x = 0; x < w; x++) { row += src[s + x]; sat[o + x + 1] = sat[p + x + 1] + row; }
    }
    const out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
      const a = y0 * W1, b = y1 * W1, dy = y1 - y0, o = y * w;
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
        out[o + x] = (sat[b + x1] - sat[b + x0] - sat[a + x1] + sat[a + x0]) / ((x1 - x0) * dy);
      }
    }
    return out;
  }

  function otsuThreshold(values) {
    const hist = new Float64Array(256), n = values.length;
    for (let i = 0; i < n; i++) hist[Math.max(0, Math.min(255, values[i] | 0))]++;
    let sumAll = 0;
    for (let i = 0; i < 256; i++) sumAll += i * hist[i];
    let wB = 0, sumB = 0, best = 0, t = 127;
    for (let i = 0; i < 256; i++) {
      wB += hist[i];
      if (!wB) continue;
      const wF = n - wB;
      if (!wF) break;
      sumB += i * hist[i];
      const mB = sumB / wB, mF = (sumAll - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > best) { best = between; t = i; }
    }
    return t;
  }

  // Largest 4-connected region on one side of the threshold, with its extreme
  // points along x+y and x-y as corners.
  function largestBlob(gray, w, h, t, bright) {
    const n = w * h, seen = new Uint8Array(n), stack = new Int32Array(n);
    const on = (i) => (gray[i] > t) === bright;
    let best = null;
    for (let s = 0; s < n; s++) {
      if (seen[s] || !on(s)) continue;
      let top = 0, area = 0, tl = s, tr = s, br = s, bl = s;
      let minS = Infinity, maxS = -Infinity, minD = Infinity, maxD = -Infinity;
      seen[s] = 1; stack[top++] = s;
      while (top) {
        const i = stack[--top], x = i % w, y = (i - x) / w;
        area++;
        const sum = x + y, diff = x - y;
        if (sum < minS) { minS = sum; tl = i; }
        if (sum > maxS) { maxS = sum; br = i; }
        if (diff > maxD) { maxD = diff; tr = i; }
        if (diff < minD) { minD = diff; bl = i; }
        if (x > 0 && !seen[i - 1] && on(i - 1)) { seen[i - 1] = 1; stack[top++] = i - 1; }
        if (x < w - 1 && !seen[i + 1] && on(i + 1)) { seen[i + 1] = 1; stack[top++] = i + 1; }
        if (y > 0 && !seen[i - w] && on(i - w)) { seen[i - w] = 1; stack[top++] = i - w; }
        if (y < h - 1 && !seen[i + w] && on(i + w)) { seen[i + w] = 1; stack[top++] = i + w; }
      }
      if (!best || area > best.area) best = { area, tl, tr, br, bl };
    }
    if (!best) return null;
    const xy = (i, dx, dy) => [(i % w) + dx, Math.floor(i / w) + dy];
    return { area: best.area, corners: [xy(best.tl, 0, 0), xy(best.tr, 1, 0), xy(best.br, 1, 1), xy(best.bl, 0, 1)] };
  }

  // Receipt paper is usually lighter than the table; try the other way too and
  // keep whichever region is most like a filled quadrilateral. A region whose
  // corners are the photo's corners is the table around the receipt.
  function detectCorners(img) {
    const w = img.width, h = img.height, n = w * h;
    const gray = boxBlur(toGray(img), w, h, Math.max(1, Math.round(Math.max(w, h) / 360)));
    const t = otsuThreshold(gray);
    let best = null;
    [true, false].forEach((bright) => {
      const blob = largestBlob(gray, w, h, t, bright);
      if (!blob) return;
      const frac = blob.area / n;
      if (frac < 0.15 || frac > 0.97) return;
      const qa = polygonArea(blob.corners);
      if (qa / n > 0.97) return;
      const fill = qa ? blob.area / qa : 0;
      const score = Math.min(fill, 1 / fill);
      if (score < 0.7) return;
      if (!best || score > best.score) best = { corners: blob.corners, score };
    });
    if (!best) return { corners: insetRect(w, h, 0.06), found: false };
    // Pull each corner slightly inside, so no sliver of table ends up on the scan.
    const q = best.corners, cx = (q[0][0] + q[1][0] + q[2][0] + q[3][0]) / 4, cy = (q[0][1] + q[1][1] + q[2][1] + q[3][1]) / 4;
    const inset = 1.5 * Math.max(1, Math.max(w, h) / 360);
    return {
      corners: q.map((p) => {
        const dx = cx - p[0], dy = cy - p[1], len = Math.hypot(dx, dy) || 1;
        return [p[0] + (dx / len) * inset, p[1] + (dy / len) * inset];
      }),
      found: true
    };
  }

  // Inverse mapping: every output pixel is looked up in the source quad with
  // bilinear sampling.
  function warpPerspective(src, quad, outW, outH) {
    const H = solveHomography([[0, 0], [outW, 0], [outW, outH], [0, outH]], quad);
    const sw = src.width, sh = src.height, sd = src.data;
    const out = new Uint8ClampedArray(outW * outH * 4);
    const maxX = sw - 1, maxY = sh - 1;
    let j = 0;
    for (let y = 0; y < outH; y++) {
      const yc = y + 0.5;
      let X = H[0] * 0.5 + H[1] * yc + H[2];
      let Y = H[3] * 0.5 + H[4] * yc + H[5];
      let Z = H[6] * 0.5 + H[7] * yc + H[8];
      for (let x = 0; x < outW; x++) {
        let u = X / Z - 0.5, v = Y / Z - 0.5;
        if (!(u > 0)) u = 0; else if (u > maxX) u = maxX;
        if (!(v > 0)) v = 0; else if (v > maxY) v = maxY;
        const x0 = u | 0, y0 = v | 0;
        const x1 = x0 < maxX ? x0 + 1 : x0, y1 = y0 < maxY ? y0 + 1 : y0;
        const fx = u - x0, fy = v - y0;
        const a = (y0 * sw + x0) * 4, b = (y0 * sw + x1) * 4, c = (y1 * sw + x0) * 4, d = (y1 * sw + x1) * 4;
        for (let k = 0; k < 3; k++) {
          const top = sd[a + k] + (sd[b + k] - sd[a + k]) * fx;
          const bot = sd[c + k] + (sd[d + k] - sd[c + k]) * fx;
          out[j + k] = top + (bot - top) * fy;
        }
        out[j + 3] = 255;
        j += 4;
        X += H[0]; Y += H[3]; Z += H[6];
      }
    }
    return { width: outW, height: outH, data: out };
  }

  // Document look: divide by a blurred estimate of the paper (removes shadows
  // and uneven light), then a curve so paper goes white and ink goes dark.
  function enhanceScan(img) {
    const w = img.width, h = img.height, n = w * h;
    const gray = toGray(img);
    const r = Math.max(8, Math.round(Math.max(w, h) / 24));
    const lifted = boxBlur(gray, w, h, r);
    for (let i = 0; i < n; i++) if (lifted[i] < gray[i]) lifted[i] = gray[i];
    const bg = boxBlur(lifted, w, h, r);
    const STEPS = 1000, TOP = 1300;
    const idx = new Uint16Array(n), hist = new Uint32Array(TOP + 1);
    for (let i = 0; i < n; i++) {
      const k = Math.min(TOP, Math.round((gray[i] / Math.max(bg[i], 1)) * STEPS));
      idx[i] = k; hist[k]++;
    }
    let p1 = 0;
    for (let k = 0, acc = 0; k <= TOP; k++) { acc += hist[k]; if (acc >= n * 0.01) { p1 = k / STEPS; break; } }
    const hi = 0.9;
    const lo = Math.min(hi - 0.15, Math.max(0.2, Math.min(0.7, p1 + 0.08)));
    const lut = new Uint8Array(TOP + 1);
    for (let k = 0; k <= TOP; k++) {
      const t = Math.max(0, Math.min(1, (k / STEPS - lo) / (hi - lo)));
      lut[k] = Math.round(255 * Math.pow(t, 1.6));
    }
    const out = new Uint8ClampedArray(n * 4);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      const v = lut[idx[i]];
      out[j] = v; out[j + 1] = v; out[j + 2] = v; out[j + 3] = 255;
    }
    return { width: w, height: h, data: out };
  }

  // Per-channel stretch between the 0.5% and 99.5% levels, which also takes
  // the yellow cast out of indoor light.
  function autoLevels(img) {
    const d = img.data, n = img.width * img.height;
    const out = new Uint8ClampedArray(d.length);
    const luts = [0, 1, 2].map((c) => {
      const hist = new Uint32Array(256);
      for (let j = c; j < d.length; j += 4) hist[d[j]]++;
      let lo = 0, hi = 255;
      for (let k = 0, acc = 0; k < 256; k++) { acc += hist[k]; if (acc > n * 0.005) { lo = k; break; } }
      for (let k = 255, acc = 0; k >= 0; k--) { acc += hist[k]; if (acc > n * 0.005) { hi = k; break; } }
      const lut = new Uint8Array(256);
      for (let k = 0; k < 256; k++) lut[k] = hi - lo < 40 ? k : Math.max(0, Math.min(255, Math.round(((k - lo) * 255) / (hi - lo))));
      return lut;
    });
    for (let j = 0; j < d.length; j += 4) {
      out[j] = luts[0][d[j]]; out[j + 1] = luts[1][d[j + 1]]; out[j + 2] = luts[2][d[j + 2]]; out[j + 3] = 255;
    }
    return { width: img.width, height: img.height, data: out };
  }

  // Browser side.

  const $ = (id) => document.getElementById(id);
  let ui = null;
  let s = null;

  function loadSource(file) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onerror = () => { URL.revokeObjectURL(url); reject(new Error("decode")); };
      img.onload = () => {
        try {
          let w = img.naturalWidth, h = img.naturalHeight;
          const k = Math.min(1, MAX_SRC / Math.max(w, h));
          w = Math.max(1, Math.round(w * k)); h = Math.max(1, Math.round(h * k));
          const c = document.createElement("canvas");
          c.width = w; c.height = h;
          const ctx = c.getContext("2d");
          ctx.fillStyle = "#fff"; ctx.fillRect(0, 0, w, h);
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, 0, 0, w, h);
          resolve(c);
        } catch (e) { reject(e); }
        finally { URL.revokeObjectURL(url); }
      };
      img.src = url;
    });
  }

  function detect(src) {
    const k = Math.min(1, DETECT_SIZE / Math.max(src.width, src.height));
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(src.width * k)); c.height = Math.max(1, Math.round(src.height * k));
    const ctx = c.getContext("2d");
    ctx.drawImage(src, 0, 0, c.width, c.height);
    const res = detectCorners(ctx.getImageData(0, 0, c.width, c.height));
    const fx = src.width / c.width, fy = src.height / c.height;
    res.corners = res.corners.map((p) => [p[0] * fx, p[1] * fy]);
    return res;
  }

  function toCanvas(img) {
    const c = document.createElement("canvas");
    c.width = img.width; c.height = img.height;
    const ctx = c.getContext("2d");
    const id = ctx.createImageData(img.width, img.height);
    id.data.set(img.data);
    ctx.putImageData(id, 0, 0);
    return c;
  }

  function render(src, quad, size, mode) {
    const full = src.getContext("2d").getImageData(0, 0, src.width, src.height);
    const cap = Math.min(1, MAX_SRC / Math.max(size.width, size.height));
    const w = Math.max(1, Math.round(size.width * cap)), h = Math.max(1, Math.round(size.height * cap));
    let c = toCanvas(warpPerspective(full, quad, w, h));
    const k = Math.min(1, MAX_OUT / Math.max(w, h));
    if (k < 1) {
      const small = document.createElement("canvas");
      small.width = Math.max(1, Math.round(w * k)); small.height = Math.max(1, Math.round(h * k));
      const sctx = small.getContext("2d");
      sctx.imageSmoothingQuality = "high";
      sctx.drawImage(c, 0, 0, small.width, small.height);
      c.width = 0;
      c = small;
    }
    const ctx = c.getContext("2d");
    const id = ctx.getImageData(0, 0, c.width, c.height);
    id.data.set((mode === "color" ? autoLevels(id) : enhanceScan(id)).data);
    ctx.putImageData(id, 0, 0);
    const url = c.toDataURL("image/jpeg", QUALITY);
    c.width = 0;
    return url;
  }

  const toScreen = (p) => [s.ox + p[0] * s.scale, s.oy + p[1] * s.scale];

  function layout() {
    const r = ui.stage.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const W = s.src.width, H = s.src.height;
    s.cw = r.width; s.ch = r.height;
    s.scale = Math.max(0.01, Math.min((r.width - 2 * PAD) / W, (r.height - 2 * PAD) / H));
    s.ox = (r.width - W * s.scale) / 2; s.oy = (r.height - H * s.scale) / 2;
    const v = ui.view;
    v.width = Math.round(r.width * dpr); v.height = Math.round(r.height * dpr);
    const ctx = v.getContext("2d");
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(s.src, s.ox, s.oy, W * s.scale, H * s.scale);
    ui.svg.setAttribute("viewBox", "0 0 " + r.width + " " + r.height);
    drawQuad();
  }

  function drawQuad() {
    const pts = s.corners.map(toScreen);
    const xy = (p) => p[0].toFixed(1) + " " + p[1].toFixed(1);
    ui.quad.setAttribute("points", pts.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" "));
    ui.shade.setAttribute("d", "M0 0H" + s.cw + "V" + s.ch + "H0Z M" + pts.map(xy).join(" L") + "Z");
    pts.forEach((p, i) => { ui.handles[i].style.transform = "translate(" + p[0] + "px," + p[1] + "px)"; });
  }

  function drawLoupe() {
    const d = s.drag, c = ui.loupe;
    c.classList.remove("hidden");
    const p = s.corners[d.i], at = toScreen(p);
    c.classList.toggle("right", at[0] < s.cw / 2);
    const size = c.clientWidth || 112, dpr = window.devicePixelRatio || 1, px = Math.round(size * dpr);
    if (c.width !== px) { c.width = px; c.height = px; }
    const ctx = c.getContext("2d");
    const side = size / (s.scale * 3), k = px / side;
    const sx = p[0] - side / 2, sy = p[1] - side / 2;
    ctx.fillStyle = "#000"; ctx.fillRect(0, 0, px, px);
    const x0 = Math.max(0, sx), y0 = Math.max(0, sy);
    const x1 = Math.min(s.src.width, sx + side), y1 = Math.min(s.src.height, sy + side);
    if (x1 > x0 && y1 > y0) {
      ctx.drawImage(s.src, x0, y0, x1 - x0, y1 - y0, (x0 - sx) * k, (y0 - sy) * k, (x1 - x0) * k, (y1 - y0) * k);
    }
    const L = (q) => [(q[0] - sx) * k, (q[1] - sy) * k];
    const mid = L(p);
    ctx.strokeStyle = "#4ea8d8"; ctx.lineWidth = 2 * dpr;
    ctx.beginPath();
    [s.corners[(d.i + 3) % 4], s.corners[(d.i + 1) % 4]].forEach((q) => {
      const e = L(q); ctx.moveTo(mid[0], mid[1]); ctx.lineTo(e[0], e[1]);
    });
    ctx.stroke();
    const arm = px * 0.12;
    ctx.strokeStyle = "#fff"; ctx.lineWidth = 1.5 * dpr;
    ctx.beginPath();
    ctx.moveTo(px / 2 - arm, px / 2); ctx.lineTo(px / 2 + arm, px / 2);
    ctx.moveTo(px / 2, px / 2 - arm); ctx.lineTo(px / 2, px / 2 + arm);
    ctx.stroke();
  }

  function stagePoint(e) { return [e.clientX - s.rect.left, e.clientY - s.rect.top]; }

  function onDown(e) {
    if (!s || !s.src || s.busy || s.drag) return;
    s.rect = ui.stage.getBoundingClientRect();
    const p = stagePoint(e);
    let best = -1, bestD = HIT * HIT;
    s.corners.forEach((c, i) => {
      const q = toScreen(c), dd = (q[0] - p[0]) * (q[0] - p[0]) + (q[1] - p[1]) * (q[1] - p[1]);
      if (dd < bestD) { bestD = dd; best = i; }
    });
    if (best < 0) return;
    e.preventDefault();
    const q = toScreen(s.corners[best]);
    s.drag = { id: e.pointerId, i: best, dx: q[0] - p[0], dy: q[1] - p[1] };
    try { ui.stage.setPointerCapture(e.pointerId); } catch (_) {}
    ui.handles[best].classList.add("active");
    drawLoupe();
  }
  function onMove(e) {
    if (!s || !s.drag || e.pointerId !== s.drag.id) return;
    e.preventDefault();
    const p = stagePoint(e), d = s.drag;
    const x = (p[0] + d.dx - s.ox) / s.scale, y = (p[1] + d.dy - s.oy) / s.scale;
    s.corners[d.i] = [Math.max(0, Math.min(s.src.width, x)), Math.max(0, Math.min(s.src.height, y))];
    drawQuad();
    drawLoupe();
  }
  function onUp(e) {
    if (!s || !s.drag || e.pointerId !== s.drag.id) return;
    try { ui.stage.releasePointerCapture(e.pointerId); } catch (_) {}
    ui.handles[s.drag.i].classList.remove("active");
    ui.loupe.classList.add("hidden");
    s.drag = null;
  }

  function rotate() {
    if (!s || !s.src || s.busy || s.drag) return;
    const old = s.src, c = document.createElement("canvas");
    c.width = old.height; c.height = old.width;
    const ctx = c.getContext("2d");
    ctx.translate(c.width, 0); ctx.rotate(Math.PI / 2);
    ctx.drawImage(old, 0, 0);
    const H = old.height;
    s.corners = [s.corners[3], s.corners[0], s.corners[1], s.corners[2]].map((p) => [H - p[1], p[0]]);
    old.width = 0;
    s.src = c;
    layout();
  }

  function setMode(m) {
    if (s) s.mode = m;
    document.querySelectorAll("#scanModeRow .seg").forEach((b) =>
      b.setAttribute("aria-pressed", String(b.dataset.mode === m)));
  }

  function setBusy(on) {
    if (s) s.busy = on;
    ui.buttons.forEach((b) => { if (b.id !== "scanCancel") b.disabled = on; });
  }

  function close(done) {
    ui.modal.classList.add("hidden");
    ui.loupe.classList.add("hidden");
    ui.handles.forEach((h) => h.classList.remove("active"));
    $("scanUse").textContent = "Use";
    if (done.src) done.src.width = 0;
    ui.view.width = 0; ui.view.height = 0;
  }
  function finish(result) {
    if (!s) return;
    const done = s; s = null;
    close(done);
    done.resolve(result);
  }
  function fail(err) {
    if (!s) return;
    const done = s; s = null;
    close(done);
    done.reject(err);
  }

  function use() {
    if (!s || !s.src || s.busy) return;
    const quad = orderCorners(s.corners);
    const size = quadSize(quad);
    if (Math.min(size.width, size.height) < 40) { ui.hint.textContent = "Move the corners further apart."; return; }
    setBusy(true);
    $("scanUse").textContent = "Working...";
    const session = s;
    setTimeout(() => {
      if (s !== session) return;
      let url;
      try { url = render(s.src, quad, size, s.mode); }
      catch (err) { fail(err); return; }
      finish(url);
    }, 30);
  }

  function wireUi() {
    if (ui) return;
    ui = {
      modal: $("scanModal"), stage: $("scanStage"), view: $("scanView"), svg: $("scanOverlay"),
      shade: $("scanShade"), quad: $("scanQuad"), loupe: $("scanLoupe"), hint: $("scanHint"),
      handles: Array.prototype.slice.call(document.querySelectorAll("#scanStage .scan-handle")),
      buttons: Array.prototype.slice.call(document.querySelectorAll("#scanModal button"))
    };
    ui.stage.addEventListener("pointerdown", onDown);
    ui.stage.addEventListener("pointermove", onMove);
    ui.stage.addEventListener("pointerup", onUp);
    ui.stage.addEventListener("pointercancel", onUp);
    $("scanRotate").addEventListener("click", rotate);
    $("scanCancel").addEventListener("click", () => finish(null));
    $("scanOriginal").addEventListener("click", () => { if (s && !s.busy) finish("original"); });
    $("scanUse").addEventListener("click", use);
    document.querySelectorAll("#scanModeRow .seg").forEach((b) =>
      b.addEventListener("click", () => setMode(b.dataset.mode)));
    window.addEventListener("resize", () => { if (s && s.src) layout(); });
    document.addEventListener("keydown", (e) => { if (s && e.key === "Escape") finish(null); });
  }

  // Resolves to a JPEG data URL, null when cancelled, or "original" when the
  // photo should be used as it is.
  function scan(file) {
    wireUi();
    finish(null);
    return new Promise((resolve, reject) => {
      const session = s = { resolve, reject, src: null, corners: null, mode: "scan", drag: null, busy: true };
      setMode("scan");
      setBusy(true);
      ui.hint.textContent = "Opening photo...";
      ui.quad.setAttribute("points", "");
      ui.shade.setAttribute("d", "");
      ui.handles.forEach((h) => { h.style.transform = "translate(-99px,-99px)"; });
      ui.modal.classList.remove("hidden");
      loadSource(file).then((src) => {
        if (s !== session) { src.width = 0; return; }
        s.src = src;
        const det = detect(src);
        s.corners = det.corners;
        ui.hint.textContent = det.found
          ? "Drag the corners to the edges of the receipt."
          : "Could not find the edges. Drag the corners to the receipt.";
        setBusy(false);
        layout();
      }).catch((err) => { if (s === session) fail(err); });
    });
  }

  window.ReceiptScanner = {
    scan,
    solveHomography, mapPoint, orderCorners, quadSize, polygonArea, toGray, boxBlur,
    otsuThreshold, detectCorners, warpPerspective, enhanceScan, autoLevels
  };
})();
