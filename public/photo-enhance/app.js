'use strict';
/* Photo Enhance + Photo Studio — 100% client-side. No API key, no upload:
   the photo never leaves the phone. Enhance, passport crop, dress recolor
   and print sheets run in <canvas> offline. Background removal uses the
   free ISNet AI model (@imgly/background-removal) running in the browser —
   remove.bg-style hair edges, HD output. First use downloads the model
   (~80 MB) once, then it is cached and works offline; if the model cannot
   load, a plain-background flood-fill fallback is used and labelled. */

const PRESETS = [
  { id: 'auto',         bn: '✨ অটো',        en: 'Auto',
    s: { brightness: 6,  contrast: 16, saturation: 18, sharpness: 45, clarity: 25, autoLevels: true } },
  { id: 'professional', bn: '💼 প্রফেশনাল',  en: 'Professional / Product',
    s: { brightness: 9,  contrast: 26, saturation: 10, sharpness: 72, clarity: 45, autoLevels: true } },
  { id: 'portrait',     bn: '🧑 পোর্ট্রেট',  en: 'Portrait',
    s: { brightness: 11, contrast: 6,  saturation: 9,  sharpness: 28, clarity: 8,  autoLevels: true } },
  { id: 'vivid',        bn: '🌈 রঙিন',       en: 'Vivid',
    s: { brightness: 5,  contrast: 20, saturation: 48, sharpness: 52, clarity: 32, autoLevels: true } },
  { id: 'soft',         bn: '🌸 সফট',        en: 'Soft',
    s: { brightness: 13, contrast: -10, saturation: -8, sharpness: 10, clarity: 0, autoLevels: false } },
  { id: 'original',     bn: '🖼️ আসল',        en: 'Original',
    s: { brightness: 0,  contrast: 0,  saturation: 0,  sharpness: 0,  clarity: 0,  autoLevels: false } }
];

/* ================= PURE-START (no DOM; unit-testable in Node) ================= */
/* Print sizes at 300 dpi. */
const SIZE_PRESETS = [
  { id: 'passport', bn: 'পাসপোর্ট', en: 'Passport 35×45mm', w: 413,  h: 531 },
  { id: 'stamp',    bn: 'স্ট্যাম্প', en: 'Stamp 20×25mm',    w: 236,  h: 295 },
  { id: 'visa',     bn: 'ভিসা',     en: 'Visa 51×51mm (2×2in)', w: 600, h: 600 },
  { id: '4r',       bn: '4R',       en: '4R 4×6in',         w: 1200, h: 1800 },
  { id: '5r',       bn: '5R',       en: '5R 5×7in',         w: 1500, h: 2100 }
];
const SHEETS = {
  a4:   { bn: 'A4',  w: 2480, h: 3508 },
  '4x6': { bn: '4×6', w: 1800, h: 1200 } /* landscape: 8 passport copies fit */
};

function clamp255(v) { return v < 0 ? 0 : v > 255 ? 255 : v; }
function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

function hexToRgb(hex) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  if (!m) return { r: 255, g: 255, b: 255 };
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}
function rgbToHex(c) {
  const p = (v) => Math.round(clamp255(v)).toString(16).padStart(2, '0');
  return '#' + p(c.r) + p(c.g) + p(c.b);
}
function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return { h: 0, s: 0, l };
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = ((g - b) / d + (g < b ? 6 : 0));
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return { h: h * 60, s, l };
}
function hslToRgb(h, s, l) {
  h = ((h % 360) + 360) % 360 / 360;
  s = clamp01(s); l = clamp01(l);
  if (s === 0) { const v = Math.round(l * 255); return { r: v, g: v, b: v }; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    if (t < 0) t += 1; if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return { r: Math.round(f(h + 1 / 3) * 255), g: Math.round(f(h) * 255), b: Math.round(f(h - 1 / 3) * 255) };
}
function hueDiff(a, b) {
  let d = Math.abs(((a - b) % 360 + 360) % 360);
  return d > 180 ? 360 - d : d;
}
function colorDist(r1, g1, b1, r2, g2, b2) {
  /* Weighted RGB distance (green counts most, like human vision). */
  const dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  return Math.sqrt(0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db);
}

/* Background color = per-channel median of the 4 corner patches, so one
   corner covered by hair/shoulder does not poison the sample. */
function sampleCornerColor(data, w, h) {
  const p = Math.max(1, Math.min(14, Math.floor(Math.min(w, h) / 12)));
  const corners = [[0, 0], [w - p, 0], [0, h - p], [w - p, h - p]];
  const avgs = corners.map(([cx, cy]) => {
    let r = 0, g = 0, b = 0, n = 0;
    for (let y = cy; y < cy + p; y++) for (let x = cx; x < cx + p; x++) {
      const i = (y * w + x) * 4; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
    }
    return [r / n, g / n, b / n];
  });
  const med = (ch) => {
    const v = avgs.map((a) => a[ch]).sort((a, b) => a - b);
    return (v[1] + v[2]) / 2;
  };
  return { r: med(0), g: med(1), b: med(2) };
}

function blurAlpha(alpha, w, h, radius) {
  if (!radius || radius < 1) return alpha;
  const r = Math.round(radius);
  const tmp = new Float32Array(w * h);
  const out = new Uint8ClampedArray(w * h);
  for (let y = 0; y < h; y++) {
    let acc = 0;
    for (let x = -r; x <= r; x++) acc += alpha[y * w + Math.min(w - 1, Math.max(0, x))];
    for (let x = 0; x < w; x++) {
      tmp[y * w + x] = acc / (2 * r + 1);
      acc -= alpha[y * w + Math.max(0, x - r)];
      acc += alpha[y * w + Math.min(w - 1, x + r + 1)];
    }
  }
  for (let x = 0; x < w; x++) {
    let acc = 0;
    for (let y = -r; y <= r; y++) acc += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
    for (let y = 0; y < h; y++) {
      out[y * w + x] = acc / (2 * r + 1);
      acc -= tmp[Math.max(0, y - r) * w + x];
      acc += tmp[Math.min(h - 1, y + r + 1) * w + x];
    }
  }
  return out;
}

/* Edge flood-fill background removal: only background-colored pixels that are
   CONNECTED to the image edge become transparent, so a white shirt in the
   middle survives a white-wall removal. tolerance 0..100, feather px. */
function computeBgAlpha(data, w, h, sample, tolerance, feather) {
  const thresh = 8 + tolerance * 1.55; /* 30 -> ~55 weighted distance */
  const isBgColor = (idx) => {
    const i = idx * 4;
    return colorDist(data[i], data[i + 1], data[i + 2], sample.r, sample.g, sample.b) <= thresh;
  };
  const visited = new Uint8Array(w * h);
  const stack = new Int32Array(w * h);
  let sp = 0;
  const seed = (idx) => { if (!visited[idx] && isBgColor(idx)) { visited[idx] = 1; stack[sp++] = idx; } };
  for (let x = 0; x < w; x++) { seed(x); seed((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { seed(y * w); seed(y * w + w - 1); }
  while (sp > 0) {
    const idx = stack[--sp];
    const x = idx % w, y = (idx / w) | 0;
    if (x > 0) seed(idx - 1);
    if (x < w - 1) seed(idx + 1);
    if (y > 0) seed(idx - w);
    if (y < h - 1) seed(idx + w);
  }
  let alpha = new Uint8ClampedArray(w * h);
  for (let i = 0; i < w * h; i++) alpha[i] = visited[i] ? 0 : 255;
  alpha = blurAlpha(alpha, w, h, feather);
  return alpha;
}

/* Mutates RGBA data: transparent background + despill (un-mix the sampled
   background color out of semi-transparent edge pixels). */
function applyBgRemoveToData(data, w, h, sample, tolerance, feather) {
  const alpha = computeBgAlpha(data, w, h, sample, tolerance, feather);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4, a = alpha[p] / 255;
    if (a > 0 && a < 1) {
      data[i]     = clamp255((data[i]     - (1 - a) * sample.r) / a);
      data[i + 1] = clamp255((data[i + 1] - (1 - a) * sample.g) / a);
      data[i + 2] = clamp255((data[i + 2] - (1 - a) * sample.b) / a);
    }
    data[i + 3] = alpha[p];
  }
  return alpha;
}

/* Approximate skin-tone test, used only to protect skin during dress recolor. */
function isSkinTone(r, g, b) {
  if (r < 80 || g < 35 || b < 18) return false;
  if (!(r > g && r > b)) return false;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  if (max - min < 14 || Math.abs(r - g) < 12) return false;
  const hsl = rgbToHsl(r, g, b);
  return hsl.h >= 4 && hsl.h <= 48 && hsl.s >= 0.12 && hsl.s <= 0.62 &&
         hsl.l >= 0.22 && hsl.l <= 0.88;
}

/* Hue-shift pixels whose color is similar to `picked` toward `target`,
   preserving each pixel's shading (lightness + hue variation). tolerance is
   in hue degrees (5..90). Mutates RGBA data; transparent pixels untouched. */
function recolorDressData(data, w, h, picked, target, tolerance) {
  const pHsl = rgbToHsl(picked.r, picked.g, picked.b);
  const tHsl = rgbToHsl(target.r, target.g, target.b);
  const satRatio = Math.min(1.8, Math.max(0.12, tHsl.s / Math.max(pHsl.s, 0.2)));
  const lightShift = (tHsl.l - pHsl.l) * 0.55;
  const greyPicked = pHsl.s < 0.12;
  const distTol = 18 + tolerance * 2.1;
  let changed = 0;
  for (let p = 0; p < w * h; p++) {
    const i = p * 4;
    if (data[i + 3] === 0) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const hsl = rgbToHsl(r, g, b);
    let weight = 0;
    if (greyPicked) {
      const d = colorDist(r, g, b, picked.r, picked.g, picked.b);
      if (d <= distTol) weight = Math.min(1, (1 - d / distTol) * 1.7);
    } else {
      if (hsl.s < 0.07) continue; /* leave greys/whites alone */
      const d = hueDiff(hsl.h, pHsl.h);
      if (d <= tolerance) weight = Math.min(1, (1 - d / tolerance) * 1.7);
    }
    if (weight <= 0) continue;
    if (isSkinTone(r, g, b)) weight *= 0.12; /* skin protection (approx.) */
    let nh, ns, nl;
    if (greyPicked) {
      nh = tHsl.h; ns = tHsl.s;
      nl = clamp01(tHsl.l * (hsl.l / Math.max(pHsl.l, 0.06)));
      if (tHsl.s < 0.12) nl = clamp01(hsl.l + lightShift);
    } else {
      let delta = hsl.h - pHsl.h;
      if (delta > 180) delta -= 360; if (delta < -180) delta += 360;
      nh = tHsl.h + delta;
      ns = tHsl.s < 0.12 ? hsl.s * 0.25 : hsl.s * satRatio;
      nl = clamp01(hsl.l + lightShift);
    }
    const nc = hslToRgb(nh, ns, nl);
    data[i]     = clamp255(r + (nc.r - r) * weight);
    data[i + 1] = clamp255(g + (nc.g - g) * weight);
    data[i + 2] = clamp255(b + (nc.b - b) * weight);
    if (weight > 0.05) changed++;
  }
  return changed;
}

/* Crop rectangle for an aspect ratio, zoom >= 1, offsets -50..50 (% of slack). */
function cropRect(srcW, srcH, aspect, zoom, offX, offY) {
  let cw = srcW, ch = srcW / aspect;
  if (ch > srcH) { ch = srcH; cw = srcH * aspect; }
  cw /= Math.max(1, zoom); ch /= Math.max(1, zoom);
  const x = (offX + 50) / 100 * (srcW - cw);
  const y = (offY + 50) / 100 * (srcH - ch);
  return { x, y, w: cw, h: ch };
}

/* Grid of photo copies on a print sheet at true size; caps copies at what
   fits, tries the photo rotated 90 degrees too (e.g. 4R on A4), and scales
   a single oversize photo down to fit the sheet. */
function sheetLayout(sheetW, sheetH, photoW, photoH, copies, margin, gap) {
  margin = margin == null ? 36 : margin;
  gap = gap == null ? 18 : gap;
  const availW = sheetW - 2 * margin, availH = sheetH - 2 * margin;
  function layoutFor(pw0, ph0, rotated) {
    let pw = pw0, ph = ph0, scaled = false;
    if (pw > availW || ph > availH) {
      const s = Math.min(availW / pw, availH / ph);
      pw = Math.floor(pw * s); ph = Math.floor(ph * s); scaled = true;
    }
    const colsMax = scaled ? 1 : Math.max(1, Math.floor((availW + gap) / (pw + gap)));
    const rowsMax = scaled ? 1 : Math.max(1, Math.floor((availH + gap) / (ph + gap)));
    const maxCopies = colsMax * rowsMax;
    const count = Math.max(1, Math.min(copies, maxCopies));
    const idealCols = Math.sqrt(count * (sheetW / sheetH) * (ph / pw));
    let best = null;
    for (let cols = 1; cols <= Math.min(colsMax, count); cols++) {
      const rows = Math.ceil(count / cols);
      if (rows > rowsMax) continue;
      const empty = cols * rows - count;
      const score = empty * 2 + Math.abs(cols - idealCols);
      if (!best || score < best.score) best = { cols, rows, score };
    }
    const blockW = best.cols * pw + (best.cols - 1) * gap;
    const blockH = best.rows * ph + (best.rows - 1) * gap;
    const startX = (sheetW - blockW) / 2;
    const startY = (sheetH - blockH) / 2;
    const positions = [];
    for (let n = 0; n < count; n++) {
      const col = n % best.cols, row = Math.floor(n / best.cols);
      positions.push({ x: Math.round(startX + col * (pw + gap)),
                       y: Math.round(startY + row * (ph + gap)) });
    }
    return { count, maxCopies, cols: best.cols, rows: best.rows, photoW: pw,
             photoH: ph, scaled, rotated, positions, score: best.score };
  }
  const normal = layoutFor(photoW, photoH, false);
  if (photoW === photoH) return normal;
  const turned = layoutFor(photoH, photoW, true);
  /* Rotate only when it genuinely fits more copies (never sideways for looks). */
  return turned.count > normal.count ? turned : normal;
}
/* ================= PURE-END ================= */

const BG_PRESETS = [
  { id: 'white',     bn: 'সাদা',        en: 'White',          css: '#ffffff' },
  { id: 'lightblue', bn: 'হালকা নীল',   en: 'Light blue',     css: '#bcd6f5' },
  { id: 'blue',      bn: 'নীল',         en: 'Blue',           css: '#1d4ed8' },
  { id: 'red',       bn: 'লাল',         en: 'Red',            css: '#dc2626' },
  { id: 'grey',      bn: 'ধূসর',        en: 'Grey',           css: '#c3c9d1' },
  { id: 'gradient',  bn: 'স্টুডিও গ্রেডিয়েন্ট', en: 'Gradient studio',
    css: 'radial-gradient(circle at 50% 38%,#eef3fa,#5b7aa6 78%)' },
  { id: 'office',    bn: 'অফিস',        en: 'Office backdrop',
    css: 'linear-gradient(180deg,#d7e0ea 0%,#93a7bc 72%,#6e8199 100%)' },
  { id: 'nature',    bn: 'প্রকৃতি',     en: 'Nature backdrop',
    css: 'linear-gradient(180deg,#8ec9ee 0%,#cdeffd 45%,#7cb56b 78%,#4e7d43 100%)' }
];
const DRESS_COLORS = [
  { bn: 'লাল', en: 'Red', css: '#dc2626' },   { bn: 'নীল', en: 'Blue', css: '#2563eb' },
  { bn: 'সবুজ', en: 'Green', css: '#16a34a' }, { bn: 'বেগুনি', en: 'Purple', css: '#7c3aed' },
  { bn: 'গোলাপি', en: 'Pink', css: '#ec4899' },{ bn: 'কমলা', en: 'Orange', css: '#f97316' },
  { bn: 'হলুদ', en: 'Yellow', css: '#eab308' },{ bn: 'কালো', en: 'Black', css: '#171717' },
  { bn: 'সাদা', en: 'White', css: '#f8fafc' }, { bn: 'মেরুন', en: 'Maroon', css: '#7f1d1d' },
  { bn: 'টিল', en: 'Teal', css: '#0d9488' },   { bn: 'বাদামি', en: 'Brown', css: '#92400e' }
];

const $ = (id) => document.getElementById(id);
const els = {
  upload: $('uploadSection'), editor: $('editorSection'), drop: $('dropZone'),
  gallery: $('galleryInput'), camera: $('cameraInput'),
  wrap: $('compareWrap'), before: $('beforeCanvas'), after: $('afterCanvas'),
  compare: $('compareSlider'), compareLine: $('compareLine'),
  presets: $('presetRow'), fileInfo: $('fileInfo'), status: $('status'),
  brightness: $('brightness'), contrast: $('contrast'),
  saturation: $('saturation'), sharpness: $('sharpness'), autoLevels: $('autoLevels'),
  install: $('installBtn'),
  tabEnhance: $('tabEnhance'), tabStudio: $('tabStudio'),
  enhanceControls: $('enhanceControls'), studioControls: $('studioControls'),
  faceGuide: $('faceGuide'), faceGuideToggle: $('faceGuideToggle'),
  sizeRow: $('sizeRow'), sizeInfo: $('sizeInfo'),
  cropZoom: $('cropZoom'), cropX: $('cropX'), cropY: $('cropY'),
  bgSwatches: $('bgSwatches'), bgCustomColor: $('bgCustomColor'),
  bgImageInput: $('bgImageInput'), bgTolerance: $('bgTolerance'), bgFeather: $('bgFeather'),
  bgSampleInfo: $('bgSampleInfo'),
  dressSwatches: $('dressSwatches'), dressCustomColor: $('dressCustomColor'),
  dressTolerance: $('dressTolerance'), dressInfo: $('dressInfo'),
  sheetPreview: $('sheetPreview'), sheetInfo: $('sheetInfo'), copiesRow: $('copiesRow'),
  downloadHint: $('downloadHint'), compareHint: $('compareHint')
};

const state = {
  image: null, width: 0, height: 0, name: 'photo', rotation: 0,
  aiMask: null, /* AI cutout canvas (alpha = subject), rotated-frame coords */
  aiBusy: false,
  settings: { brightness: 0, contrast: 0, saturation: 0, sharpness: 0, clarity: 0, autoLevels: false },
  studio: {
    mode: 'enhance', sizeId: 'passport',
    zoom: 1, offX: 0, offY: 0,
    bgMode: 'none', /* none | transparent | preset | custom | image */
    bgPreset: 'white', bgColor: '#ffffff', bgImage: null,
    bgTolerance: 30, bgFeather: 3, bgSample: null,
    dressPicked: null, dressTarget: '#2563eb', dressTolerance: 35,
    sheet: 'a4', copies: 8, pickMode: null /* null | dress | bg */
  }
};
let renderTimer = null;
let previewBase = null;  /* enhanced, uncropped, before color ops (for picking) */
let previewCrop = null;  /* crop rect inside previewBase, studio mode only */

const sizePreset = () => SIZE_PRESETS.find((s) => s.id === state.studio.sizeId) || SIZE_PRESETS[0];

/* ---------- image loading ---------- */
async function decodeImage(file) {
  if ('createImageBitmap' in window) {
    try { return await createImageBitmap(file, { imageOrientation: 'from-image' }); }
    catch (e) { return createImageBitmap(file); }
  }
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const el = new Image();
    el.onload = () => { URL.revokeObjectURL(url); resolve(el); };
    el.onerror = reject;
    el.src = url;
  });
}

/* Safety caps so a huge file cannot hang/crash a low-RAM phone. */
const MAX_FILE_BYTES = 25 * 1024 * 1024;   /* 25 MB */
const MAX_PIXELS = 50 * 1000 * 1000;       /* 50 megapixels */
const MAX_DIMENSION = 12000;
function tooBigMessage() {
  return '⚠️ ছবিটা অনেক বড় (সর্বোচ্চ 25 MB / 50 মেগাপিক্সেল) — ছোট সাইজের ছবি দিন।' +
    ' · Photo is too large (max 25 MB / 50 MP), please choose a smaller one.';
}

async function loadFile(file) {
  if (!file) return;
  if (!file.type || !file.type.startsWith('image/')) {
    els.status.textContent = '⚠️ শুধু ছবি দিন · Please choose an image file.';
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    els.status.textContent = tooBigMessage();
    return;
  }
  try {
    const img = await decodeImage(file);
    const iw = img.naturalWidth || img.width;
    const ih = img.naturalHeight || img.height;
    if (iw * ih > MAX_PIXELS || iw > MAX_DIMENSION || ih > MAX_DIMENSION) {
      if (img.close) img.close();
      els.status.textContent = tooBigMessage();
      return;
    }
    if (state.image && state.image.close) state.image.close();
    state.image = img;
    state.width = img.naturalWidth || img.width;
    state.height = img.naturalHeight || img.height;
    state.name = (file.name || 'photo').replace(/\.[^.]+$/, '') || 'photo';
    state.rotation = 0;
    state.aiMask = null;
    state.studio.dressPicked = null;
    state.studio.bgSample = null;
    state.studio.pickMode = null;
    state.studio.offX = 0; state.studio.offY = 0; state.studio.zoom = 1;
    els.cropZoom.value = 100; els.cropX.value = 0; els.cropY.value = 0;
    syncCropOutputs(); syncStudioUI();
    els.fileInfo.textContent =
      file.name + ' · ' + state.width + '×' + state.height + ' px · ' +
      Math.max(1, Math.round(file.size / 1024)) + ' KB';
    els.upload.hidden = true;
    els.editor.hidden = false;
    els.compare.value = 50;
    updateCompare();
    applyPreset(PRESETS[0]); /* one-tap Auto enhance right away */
    els.status.textContent = '✅ অটো এনহ্যান্স হয়ে গেছে — স্টাইল বদলাতে, বা ফটো স্টুডিও ট্যাবে পাসপোর্ট ছবি বানাতে পারেন।';
    els.editor.scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (err) {
    els.status.textContent = '⚠️ ছবিটা খোলা যায়নি · Could not open that image.';
  }
}

/* ---------- enhance pipeline (unchanged behavior) ---------- */
function rotatedSize(w, h, rotation) {
  return (rotation % 180 === 0) ? { w, h } : { w: h, h: w };
}
function drawRotated(maxDim) {
  const scale = maxDim ? Math.min(1, maxDim / Math.max(state.width, state.height)) : 1;
  const sw = Math.max(1, Math.round(state.width * scale));
  const sh = Math.max(1, Math.round(state.height * scale));
  const { w, h } = rotatedSize(sw, sh, state.rotation);
  const canvas = document.createElement('canvas');
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.translate(w / 2, h / 2);
  ctx.rotate(state.rotation * Math.PI / 180);
  ctx.drawImage(state.image, -sw / 2, -sh / 2, sw, sh);
  return canvas;
}

/* Histogram stretch: per-channel 0.5% / 99.5% percentile auto levels. */
function autoLevelsLuts(data) {
  const hist = [new Uint32Array(256), new Uint32Array(256), new Uint32Array(256)];
  for (let i = 0; i < data.length; i += 4) {
    hist[0][data[i]]++; hist[1][data[i + 1]]++; hist[2][data[i + 2]]++;
  }
  const total = data.length / 4;
  const loCount = total * 0.005, hiCount = total * 0.995;
  return hist.map((h) => {
    let acc = 0, lo = 0, hi = 255;
    for (let v = 0; v < 256; v++) { acc += h[v]; if (acc >= loCount) { lo = v; break; } }
    acc = 0;
    for (let v = 0; v < 256; v++) { acc += h[v]; if (acc >= hiCount) { hi = v; break; } }
    const lut = new Uint8ClampedArray(256);
    if (hi - lo < 16) { for (let v = 0; v < 256; v++) lut[v] = v; return lut; }
    const scale = 255 / (hi - lo);
    for (let v = 0; v < 256; v++) lut[v] = clamp255((v - lo) * scale);
    return lut;
  });
}
function adjustPixels(imageData, s) {
  const d = imageData.data;
  const luts = s.autoLevels ? autoLevelsLuts(d) : null;
  const brightAdd = s.brightness * 1.2;
  const contrastF = 1 + s.contrast / 100;
  const satF = 1 + s.saturation / 100;
  const clarityAmt = (s.clarity || 0) / 100 * 0.38;
  for (let i = 0; i < d.length; i += 4) {
    let r = d[i], g = d[i + 1], b = d[i + 2];
    if (luts) { r = luts[0][r]; g = luts[1][g]; b = luts[2][b]; }
    r = (r - 128) * contrastF + 128 + brightAdd;
    g = (g - 128) * contrastF + 128 + brightAdd;
    b = (b - 128) * contrastF + 128 + brightAdd;
    if (clarityAmt > 0) {
      r += (r - 128) * clarityAmt * (1 - Math.abs(r - 128) / 128);
      g += (g - 128) * clarityAmt * (1 - Math.abs(g - 128) / 128);
      b += (b - 128) * clarityAmt * (1 - Math.abs(b - 128) / 128);
    }
    if (satF !== 1) {
      const gray = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      r = gray + (r - gray) * satF;
      g = gray + (g - gray) * satF;
      b = gray + (b - gray) * satF;
    }
    d[i] = clamp255(r); d[i + 1] = clamp255(g); d[i + 2] = clamp255(b);
  }
}
/* Sharpen convolution: kernel [0,-a,0; -a,1+4a,-a; 0,-a,0], edge-clamped. */
function sharpen(imageData, amount) {
  const { width: w, height: h, data: d } = imageData;
  const src = new Uint8ClampedArray(d);
  const a = amount / 100 * 0.55;
  const center = 1 + 4 * a;
  for (let y = 0; y < h; y++) {
    const yUp = (y > 0 ? y - 1 : y) * w, yMid = y * w, yDn = (y < h - 1 ? y + 1 : y) * w;
    for (let x = 0; x < w; x++) {
      const xL = x > 0 ? x - 1 : x, xR = x < w - 1 ? x + 1 : x;
      const i = (yMid + x) * 4;
      const iU = (yUp + x) * 4, iD = (yDn + x) * 4, iL = (yMid + xL) * 4, iR = (yMid + xR) * 4;
      for (let c = 0; c < 3; c++) {
        d[i + c] = clamp255(src[i + c] * center - a * (src[iU + c] + src[iD + c] + src[iL + c] + src[iR + c]));
      }
    }
  }
}
function processCanvas(source, s) {
  const out = document.createElement('canvas');
  out.width = source.width; out.height = source.height;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(source, 0, 0);
  const needsPixels = s.autoLevels || s.brightness || s.contrast || s.saturation || s.clarity;
  if (needsPixels || s.sharpness > 0) {
    const imageData = ctx.getImageData(0, 0, out.width, out.height);
    if (needsPixels) adjustPixels(imageData, s);
    if (s.sharpness > 0) sharpen(imageData, s.sharpness);
    ctx.putImageData(imageData, 0, 0);
  }
  return out;
}

/* ---------- studio: backdrops (drawn locally, no external images) ---------- */
function drawBackdrop(ctx, w, h) {
  const st = state.studio;
  if (st.bgMode === 'custom') { ctx.fillStyle = st.bgColor; ctx.fillRect(0, 0, w, h); return; }
  if (st.bgMode === 'image' && st.bgImage) {
    const iw = st.bgImage.naturalWidth || st.bgImage.width;
    const ih = st.bgImage.naturalHeight || st.bgImage.height;
    const s = Math.max(w / iw, h / ih);
    ctx.drawImage(st.bgImage, (w - iw * s) / 2, (h - ih * s) / 2, iw * s, ih * s);
    return;
  }
  const id = st.bgPreset;
  if (id === 'gradient') {
    const g = ctx.createRadialGradient(w / 2, h * 0.38, Math.min(w, h) * 0.1,
                                       w / 2, h * 0.5, Math.max(w, h) * 0.85);
    g.addColorStop(0, '#eef3fa'); g.addColorStop(0.55, '#9db4d0'); g.addColorStop(1, '#4d6a92');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h); return;
  }
  if (id === 'office') {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#d7e0ea'); g.addColorStop(0.72, '#93a7bc'); g.addColorStop(1, '#6e8199');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    /* soft window light panels */
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.fillRect(w * 0.06, h * 0.08, w * 0.20, h * 0.52);
    ctx.fillRect(w * 0.74, h * 0.08, w * 0.20, h * 0.52);
    ctx.fillStyle = 'rgba(255,255,255,0.18)';
    ctx.fillRect(w * 0.30, h * 0.08, w * 0.40, h * 0.52);
    ctx.fillStyle = 'rgba(60,75,95,0.35)';
    ctx.fillRect(0, h * 0.78, w, h * 0.22); /* floor */
    ctx.fillStyle = 'rgba(255,255,255,0.25)';
    ctx.fillRect(0, h * 0.78, w, Math.max(2, h * 0.006));
    return;
  }
  if (id === 'nature') {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, '#8ec9ee'); g.addColorStop(0.45, '#cdeffd');
    g.addColorStop(0.78, '#7cb56b'); g.addColorStop(1, '#4e7d43');
    ctx.fillStyle = g; ctx.fillRect(0, 0, w, h);
    const sun = ctx.createRadialGradient(w * 0.78, h * 0.16, 4, w * 0.78, h * 0.16, Math.max(w, h) * 0.42);
    sun.addColorStop(0, 'rgba(255,246,200,0.95)'); sun.addColorStop(1, 'rgba(255,246,200,0)');
    ctx.fillStyle = sun; ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = 'rgba(90,140,80,0.55)';
    ctx.beginPath(); ctx.ellipse(w * 0.18, h * 0.92, w * 0.62, h * 0.30, 0, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = 'rgba(62,110,58,0.65)';
    ctx.beginPath(); ctx.ellipse(w * 0.88, h * 0.98, w * 0.66, h * 0.32, 0, 0, Math.PI * 2); ctx.fill();
    /* bokeh */
    ctx.fillStyle = 'rgba(255,255,255,0.16)';
    [[0.14, 0.22, 0.05], [0.30, 0.12, 0.035], [0.88, 0.42, 0.045], [0.08, 0.55, 0.03]]
      .forEach(([x, y, r]) => {
        ctx.beginPath(); ctx.arc(w * x, h * y, Math.min(w, h) * r, 0, Math.PI * 2); ctx.fill();
      });
    return;
  }
  const preset = BG_PRESETS.find((p) => p.id === id) || BG_PRESETS[0];
  ctx.fillStyle = preset.css; ctx.fillRect(0, 0, w, h);
}

/* Background remove/replace + dress recolor on a canvas; returns new canvas.
   frame = { baseW, baseH, crop } maps the AI mask (full rotated frame) onto
   this canvas, which may be a studio crop of the enhanced base. */
function applyColorOps(canvas, frame) {
  const st = state.studio;
  const needBg = st.bgMode !== 'none';
  if (!needBg && !st.dressPicked) return canvas;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (needBg && state.aiMask) {
    /* AI cutout: keep only subject pixels (hair-level alpha from ISNet). */
    const mask = document.createElement('canvas');
    mask.width = canvas.width; mask.height = canvas.height;
    const mctx = mask.getContext('2d');
    mctx.imageSmoothingEnabled = true;
    mctx.imageSmoothingQuality = 'high';
    if (frame && frame.crop) {
      const sx = state.aiMask.width / frame.baseW;
      const sy = state.aiMask.height / frame.baseH;
      mctx.drawImage(state.aiMask,
        frame.crop.x * sx, frame.crop.y * sy,
        frame.crop.w * sx, frame.crop.h * sy,
        0, 0, canvas.width, canvas.height);
    } else {
      mctx.drawImage(state.aiMask, 0, 0, canvas.width, canvas.height);
    }
    ctx.globalCompositeOperation = 'destination-in';
    ctx.drawImage(mask, 0, 0);
    ctx.globalCompositeOperation = 'source-over';
  }
  if (st.dressPicked || (needBg && !state.aiMask)) {
    const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
    if (needBg && !state.aiMask) {
      /* Fallback only (AI model not loaded yet): plain-background flood fill. */
      const sample = st.bgSample ||
        sampleCornerColor(imageData.data, canvas.width, canvas.height);
      applyBgRemoveToData(imageData.data, canvas.width, canvas.height,
                          sample, st.bgTolerance, st.bgFeather);
    }
    if (st.dressPicked) {
      recolorDressData(imageData.data, canvas.width, canvas.height,
                       st.dressPicked, hexToRgb(st.dressTarget), st.dressTolerance);
    }
    ctx.putImageData(imageData, 0, 0);
  }
  if (needBg && st.bgMode !== 'transparent') {
    const out = document.createElement('canvas');
    out.width = canvas.width; out.height = canvas.height;
    const octx = out.getContext('2d');
    drawBackdrop(octx, out.width, out.height);
    octx.drawImage(canvas, 0, 0);
    return out;
  }
  return canvas;
}

/* Full photo pipeline. exact=true (studio): output is the preset print size.
   Returns { canvas, source, base, crop } — base/crop feed tap-to-pick. */
function buildPhoto(maxDim, exact) {
  const st = state.studio;
  const source = drawRotated(maxDim);
  const base = processCanvas(source, state.settings);
  let canvas = base, crop = null;
  if (st.mode === 'studio') {
    const preset = sizePreset();
    crop = cropRect(base.width, base.height, preset.w / preset.h, st.zoom, st.offX, st.offY);
    canvas = document.createElement('canvas');
    if (exact) { canvas.width = preset.w; canvas.height = preset.h; }
    else {
      canvas.width = Math.max(2, Math.round(crop.w));
      canvas.height = Math.max(2, Math.round(crop.h));
    }
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(base, crop.x, crop.y, crop.w, crop.h, 0, 0, canvas.width, canvas.height);
  }
  return { canvas: applyColorOps(canvas, { baseW: base.width, baseH: base.height, crop }), source, base, crop };
}

/* ---------- preview ---------- */
function renderPreview() {
  if (!state.image) return;
  const studio = state.studio.mode === 'studio';
  const { canvas, source, base, crop } = buildPhoto(studio ? 900 : 1400, false);
  previewBase = base; previewCrop = crop;
  els.after.width = canvas.width; els.after.height = canvas.height;
  els.after.getContext('2d').drawImage(canvas, 0, 0);
  if (!studio) {
    els.before.width = source.width; els.before.height = source.height;
    els.before.getContext('2d').drawImage(source, 0, 0);
  }
  els.wrap.classList.toggle('studio', studio);
  els.wrap.classList.toggle('checker', state.studio.bgMode === 'transparent');
  els.faceGuide.hidden = !(studio && els.faceGuideToggle.checked);
  updateCompare();
  updateStudioInfo();
  if (studio) renderSheetPreview();
}
function scheduleRender() {
  clearTimeout(renderTimer);
  renderTimer = setTimeout(renderPreview, 40);
}
function updateCompare() {
  const v = Number(els.compare.value);
  els.before.style.clipPath = 'inset(0 ' + (100 - v) + '% 0 0)';
  els.compareLine.style.left = v + '%';
}

/* ---------- print sheet ---------- */
function currentLayout() {
  const sheet = SHEETS[state.studio.sheet];
  const preset = sizePreset();
  return { sheet, preset,
           layout: sheetLayout(sheet.w, sheet.h, preset.w, preset.h, state.studio.copies) };
}
function drawSheet(ctx, sheet, layout, photo, scale) {
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, sheet.w * scale, sheet.h * scale);
  layout.positions.forEach(({ x, y }) => {
    if (layout.rotated) {
      ctx.save();
      ctx.translate((x + layout.photoW / 2) * scale, (y + layout.photoH / 2) * scale);
      ctx.rotate(-Math.PI / 2);
      ctx.drawImage(photo, -layout.photoH * scale / 2, -layout.photoW * scale / 2,
                    layout.photoH * scale, layout.photoW * scale);
      ctx.restore();
    } else {
      ctx.drawImage(photo, x * scale, y * scale, layout.photoW * scale, layout.photoH * scale);
    }
  });
  /* cut guides */
  ctx.strokeStyle = 'rgba(100,116,139,0.85)';
  ctx.lineWidth = Math.max(1, 2 * scale);
  ctx.setLineDash([Math.max(3, 14 * scale), Math.max(2, 10 * scale)]);
  layout.positions.forEach(({ x, y }) => {
    ctx.strokeRect(x * scale, y * scale, layout.photoW * scale, layout.photoH * scale);
  });
  ctx.setLineDash([]);
}
function renderSheetPreview() {
  const { sheet, layout } = currentLayout();
  const pw = 360, scale = pw / sheet.w;
  els.sheetPreview.width = pw;
  els.sheetPreview.height = Math.round(sheet.h * scale);
  drawSheet(els.sheetPreview.getContext('2d'), sheet, layout, els.after, scale);
}
function buildSheetCanvas() {
  const { sheet, preset, layout } = currentLayout();
  const maxDim = Math.min(3000, Math.max(1600, preset.h * 3));
  const { canvas: photo } = buildPhoto(maxDim, true);
  const out = document.createElement('canvas');
  out.width = sheet.w; out.height = sheet.h;
  drawSheet(out.getContext('2d'), sheet, layout, photo, 1);
  return out;
}

/* ---------- info / UI sync ---------- */
function updateStudioInfo() {
  const st = state.studio, preset = sizePreset();
  els.sizeInfo.textContent = preset.bn + ' · ' + preset.en + ' · প্রিন্ট সাইজ ' +
    preset.w + '×' + preset.h + ' px (300dpi)';
  const { sheet, layout } = currentLayout();
  els.sheetInfo.textContent =
    sheet.bn + ' শিট ' + sheet.w + '×' + sheet.h + 'px · ' + layout.count + ' কপি' +
    (layout.count < st.copies
      ? ' (এই শিটে সর্বোচ্চ ' + layout.maxCopies + ' কপি ধরে আসল সাইজে)'
      : ' (সর্বোচ্চ ' + layout.maxCopies + ' কপি ধরে)') +
    ' · ড্যাশ লাইন ধরে কাটুন · cut on the dashed guides' +
    (st.bgMode === 'transparent' ? ' · শিটে ব্যাকগ্রাউন্ড সাদা হবে (প্রিন্টের জন্য)' : '');
  els.downloadHint.textContent = st.mode === 'studio'
    ? 'একক ছবি: ' + preset.w + '×' + preset.h + ' px · ' +
      (st.bgMode === 'transparent' ? 'PNG-তে স্বচ্ছ ব্যাকগ্রাউন্ড থাকবে; JPG-তে সাদা হবে' : 'প্রিন্ট-রেডি সাইজ')
    : ((st.bgMode !== 'none' || st.dressPicked)
        ? 'ব্যাকগ্রাউন্ড/রঙের কাজসহ সর্বোচ্চ 4000px · Max 4000px with background/color ops'
        : 'সর্বোচ্চ 4000px সাইজে ডাউনলোড হবে · Max 4000px') +
      (st.bgMode === 'transparent' ? ' · PNG-তে স্বচ্ছ ব্যাকগ্রাউন্ড থাকবে; JPG-তে সাদা হবে' : '');
  els.compareHint.textContent = st.mode === 'studio'
    ? 'ছবি টেনে জায়গা ঠিক করুন, জুম স্লাইডার টানুন · Drag photo to position, use zoom slider'
    : 'মাঝের লাইন টেনে আগে–পরে দেখুন · Drag the line to compare';
}
function syncCropOutputs() {
  $('cropZoomVal').textContent = state.studio.zoom.toFixed(1) + '×';
  $('cropXVal').textContent = Math.round(state.studio.offX);
  $('cropYVal').textContent = Math.round(state.studio.offY);
}
function syncStudioUI() {
  const st = state.studio;
  document.querySelectorAll('#sizeRow .chip').forEach((b) =>
    b.classList.toggle('active', b.dataset.id === st.sizeId));
  document.querySelectorAll('#bgSwatches .swatch').forEach((b) =>
    b.classList.toggle('active', st.bgMode === 'preset' && b.dataset.id === st.bgPreset));
  document.querySelectorAll('#dressSwatches .swatch').forEach((b) =>
    b.classList.toggle('active', b.dataset.color === st.dressTarget));
  document.querySelectorAll('#copiesRow .chip').forEach((b) =>
    b.classList.toggle('active', Number(b.dataset.copies) === st.copies));
  $('sheetA4').classList.toggle('active', st.sheet === 'a4');
  $('sheet4x6').classList.toggle('active', st.sheet === '4x6');
  $('bgRemoveBtn').classList.toggle('btn-active', st.bgMode === 'transparent');
  $('dressPickBtn').classList.toggle('btn-active', st.pickMode === 'dress');
  $('bgPickBtn').classList.toggle('btn-active', st.pickMode === 'bg');
  els.dressInfo.innerHTML = st.dressPicked
    ? 'পোশাকের রঙ: <span class="dot" style="background:' + rgbToHex(st.dressPicked) +
      '"></span> ' + rgbToHex(st.dressPicked) + ' → নতুন রঙ: <span class="dot" style="background:' +
      st.dressTarget + '"></span> ' + st.dressTarget + ' · এনহ্যান্স মোডেও এই রঙ বদল থাকবে'
    : 'এখনো পোশাকের রঙ বাছা হয়নি · No dress color picked yet';
  els.bgSampleInfo.innerHTML = st.bgSample
    ? 'ব্যাকগ্রাউন্ডের রঙ ছবি থেকে নেওয়া: <span class="dot" style="background:' +
      rgbToHex(st.bgSample) + '"></span> ' + rgbToHex(st.bgSample)
    : 'ব্যাকগ্রাউন্ডের রঙ ছবির কোণা থেকে অটো নেওয়া হয় · Background color is auto-sampled from the corners';
  syncCropOutputs();
  updateStudioInfo();
}

/* ---------- enhance controls ---------- */
function syncControls() {
  const s = state.settings;
  els.brightness.value = s.brightness;
  els.contrast.value = s.contrast;
  els.saturation.value = s.saturation;
  els.sharpness.value = s.sharpness;
  els.autoLevels.checked = !!s.autoLevels;
  $('brightnessVal').textContent = s.brightness;
  $('contrastVal').textContent = s.contrast;
  $('saturationVal').textContent = s.saturation;
  $('sharpnessVal').textContent = s.sharpness;
}
function applyPreset(preset) {
  state.settings = { ...preset.s };
  syncControls();
  document.querySelectorAll('.preset').forEach((btn) =>
    btn.classList.toggle('active', btn.dataset.id === preset.id));
  renderPreview();
}
PRESETS.forEach((preset) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'preset';
  btn.dataset.id = preset.id;
  btn.innerHTML = preset.bn + '<small>' + preset.en + '</small>';
  btn.addEventListener('click', () => applyPreset(preset));
  els.presets.appendChild(btn);
});
[['brightness', els.brightness], ['contrast', els.contrast],
 ['saturation', els.saturation], ['sharpness', els.sharpness]].forEach(([key, input]) => {
  input.addEventListener('input', () => {
    state.settings[key] = Number(input.value);
    $(key + 'Val').textContent = input.value;
    document.querySelectorAll('.preset').forEach((b) => b.classList.remove('active'));
    scheduleRender();
  });
});
els.autoLevels.addEventListener('change', () => {
  state.settings.autoLevels = els.autoLevels.checked;
  document.querySelectorAll('.preset').forEach((b) => b.classList.remove('active'));
  scheduleRender();
});
els.compare.addEventListener('input', updateCompare);
function rotateBy(deg) {
  state.rotation = (state.rotation + deg) % 360;
  if (state.aiMask) { /* mask is in the old rotated frame */
    state.aiMask = null;
    if (state.studio.bgMode !== 'none') {
      els.status.textContent = '🔄 ছবি ঘোরানো হয়েছে — ব্যাকগ্রাউন্ডের জন্য আবার AI বাটনে ট্যাপ করুন।';
    }
  }
  renderPreview();
}
$('rotateLeft').addEventListener('click', () => rotateBy(270));
$('rotateRight').addEventListener('click', () => rotateBy(90));
$('resetBtn').addEventListener('click', () => applyPreset(PRESETS[PRESETS.length - 1]));
$('newPhotoBtn').addEventListener('click', () => {
  els.editor.hidden = true;
  els.upload.hidden = false;
  els.gallery.value = ''; els.camera.value = '';
  window.scrollTo({ top: 0, behavior: 'smooth' });
});

/* ---------- studio controls ---------- */
function setMode(mode) {
  state.studio.mode = mode;
  state.studio.pickMode = null;
  els.tabEnhance.classList.toggle('active', mode === 'enhance');
  els.tabStudio.classList.toggle('active', mode === 'studio');
  els.tabEnhance.setAttribute('aria-selected', mode === 'enhance');
  els.tabStudio.setAttribute('aria-selected', mode === 'studio');
  els.enhanceControls.hidden = mode !== 'enhance';
  els.studioControls.hidden = mode !== 'studio';
  syncStudioUI();
  renderPreview();
}
els.tabEnhance.addEventListener('click', () => setMode('enhance'));
els.tabStudio.addEventListener('click', () => setMode('studio'));

SIZE_PRESETS.forEach((preset) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chip';
  btn.dataset.id = preset.id;
  btn.innerHTML = preset.bn + '<small>' + preset.en + '</small>';
  btn.addEventListener('click', () => {
    state.studio.sizeId = preset.id;
    syncStudioUI(); renderPreview();
  });
  els.sizeRow.appendChild(btn);
});
[['cropZoom', (v) => { state.studio.zoom = v / 100; }],
 ['cropX', (v) => { state.studio.offX = v; }],
 ['cropY', (v) => { state.studio.offY = v; }]].forEach(([id, apply]) => {
  $(id).addEventListener('input', (e) => { apply(Number(e.target.value)); syncCropOutputs(); scheduleRender(); });
});
els.faceGuideToggle.addEventListener('change', renderPreview);

/* ---------- AI background removal (remove.bg-style, in-browser) ---------- */
const AI_CDN = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
let aiModulePromise = null;
function canvasToBlob(canvas, type) {
  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), type));
}
/* One click: download model once (~80 MB, cached after), run ISNet on the
   HD (max 3000px) rotated frame, keep the alpha cutout as the mask.
   Returns true on success; on failure the flood-fill fallback stays. */
async function ensureAiMask() {
  if (state.aiMask) return true;
  if (state.aiBusy || !state.image) return false;
  state.aiBusy = true;
  const btn = $('bgRemoveBtn');
  btn.disabled = true;
  const photoAtStart = state.image;
  const rotationAtStart = state.rotation;
  try {
    els.status.textContent = '🤖 AI মডেল লোড হচ্ছে… প্রথমবার ~80 MB ডাউনলোড হবে, পরে ক্যাশ থেকে চলবে। ছবি ফোনের বাইরে যাবে না।';
    if (!aiModulePromise) aiModulePromise = import(AI_CDN);
    const mod = await aiModulePromise;
    const removeBackground = mod.removeBackground || (mod.default && mod.default.removeBackground) || mod.default;
    const srcCanvas = drawRotated(3000); /* HD input (mask upscales to 4000px download); 3000 caps RAM on low-end phones */
    const srcBlob = await canvasToBlob(srcCanvas, 'image/png');
    let lastPct = -1;
    const outBlob = await removeBackground(srcBlob, {
      model: 'isnet_fp16', /* hair-edge quality, ~80 MB (quint8 is rougher) */
      device: 'cpu',
      progress: (key, current, total) => {
        if (!total) return;
        const pct = Math.round((current / total) * 100);
        if (pct === lastPct) return;
        lastPct = pct;
        els.status.textContent = String(key).startsWith('fetch')
          ? '🤖 AI মডেল ডাউনলোড হচ্ছে… ' + pct + '% (প্রথমবারই, পরে ক্যাশ)'
          : '🤖 AI ব্যাকগ্রাউন্ড মুছছে… ' + pct + '%';
      },
      output: { format: 'image/png', quality: 1, type: 'foreground' }
    });
    if (state.image !== photoAtStart || state.rotation !== rotationAtStart) {
      els.status.textContent = '⚠️ ছবি বদলে গেছে — আবার AI বাটনে ট্যাপ করুন।';
      return false;
    }
    const cutout = await decodeImage(outBlob);
    const mask = document.createElement('canvas');
    mask.width = cutout.naturalWidth || cutout.width;
    mask.height = cutout.naturalHeight || cutout.height;
    mask.getContext('2d').drawImage(cutout, 0, 0);
    if (cutout.close) cutout.close();
    state.aiMask = mask;
    els.status.textContent = '✅ AI ব্যাকগ্রাউন্ড মুছে গেছে (HD, চুলের কিনারাসহ) — PNG ডাউনলোডে স্বচ্ছ থাকবে, প্রিসেটে এক ট্যাপে নতুন ব্যাকগ্রাউন্ড।';
    return true;
  } catch (err) {
    aiModulePromise = null; /* allow retry after a network failure */
    els.status.textContent = '⚠️ AI মডেল লোড হয়নি (ইন্টারনেট লাগবে প্রথমবার) — আপাতত plain-background পদ্ধতিতে করা হয়েছে। আবার ট্যাপ করে চেষ্টা করুন।';
    return false;
  } finally {
    state.aiBusy = false;
    btn.disabled = false;
    renderPreview();
  }
}

/* background: one-tap presets */
BG_PRESETS.forEach((preset) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'swatch';
  btn.dataset.id = preset.id;
  btn.innerHTML = '<span class="swatch-color" style="background:' + preset.css + '"></span>' +
    preset.bn + '<small>' + preset.en + '</small>';
  btn.addEventListener('click', async () => {
    state.studio.bgMode = 'preset';
    state.studio.bgPreset = preset.id;
    syncStudioUI(); renderPreview();
    if (await ensureAiMask()) {
      els.status.textContent = '✅ ব্যাকগ্রাউন্ড: ' + preset.bn + ' · AI cutout + one-tap background.';
    }
  });
  els.bgSwatches.appendChild(btn);
});
$('bgRemoveBtn').addEventListener('click', async () => {
  state.studio.bgMode = 'transparent';
  syncStudioUI(); renderPreview();
  await ensureAiMask(); /* status + re-render handled inside */
});
$('bgNoneBtn').addEventListener('click', () => {
  state.studio.bgMode = 'none';
  state.studio.bgSample = null;
  syncStudioUI(); renderPreview();
});
els.bgCustomColor.addEventListener('input', () => {
  state.studio.bgMode = 'custom';
  state.studio.bgColor = els.bgCustomColor.value;
  syncStudioUI(); scheduleRender();
  ensureAiMask();
});
els.bgImageInput.addEventListener('change', async () => {
  const file = els.bgImageInput.files[0];
  if (!file) return;
  if (file.size > MAX_FILE_BYTES) {
    els.status.textContent = tooBigMessage();
    return;
  }
  try {
    const bgImg = await decodeImage(file);
    const bw = bgImg.naturalWidth || bgImg.width;
    const bh = bgImg.naturalHeight || bgImg.height;
    if (bw * bh > MAX_PIXELS || bw > MAX_DIMENSION || bh > MAX_DIMENSION) {
      if (bgImg.close) bgImg.close();
      els.status.textContent = tooBigMessage();
      return;
    }
    state.studio.bgImage = bgImg;
    state.studio.bgMode = 'image';
    syncStudioUI(); renderPreview();
    ensureAiMask();
    els.status.textContent = '✅ নিজের ছবি ব্যাকগ্রাউন্ড হয়ে গেছে · Custom image background applied.';
  } catch (e) {
    els.status.textContent = '⚠️ ব্যাকগ্রাউন্ড ছবিটা খোলা যায়নি · Could not open that background image.';
  }
});
[['bgTolerance', 'bgTolerance'], ['bgFeather', 'bgFeather']].forEach(([id, key]) => {
  $(id).addEventListener('input', (e) => {
    state.studio[key] = Number(e.target.value);
    $(id + 'Val').textContent = e.target.value;
    scheduleRender();
  });
});
$('bgPickBtn').addEventListener('click', () => {
  state.studio.pickMode = state.studio.pickMode === 'bg' ? null : 'bg';
  syncStudioUI();
  els.status.textContent = state.studio.pickMode
    ? '🎯 এখন ছবির ব্যাকগ্রাউন্ডের উপর ট্যাপ করুন · Tap the background in the photo.'
    : '';
});

/* dress color */
DRESS_COLORS.forEach((color) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'swatch';
  btn.dataset.color = color.css;
  btn.innerHTML = '<span class="swatch-color" style="background:' + color.css + '"></span>' +
    color.bn + '<small>' + color.en + '</small>';
  btn.addEventListener('click', () => {
    state.studio.dressTarget = color.css;
    els.dressCustomColor.value = color.css;
    syncStudioUI(); renderPreview();
    if (!state.studio.dressPicked) {
      els.status.textContent = '👆 আগে “পোশাকে ট্যাপ করুন” চেপে পোশাকের উপর ট্যাপ করুন, তারপর এই রঙ হবে।';
    }
  });
  els.dressSwatches.appendChild(btn);
});
els.dressCustomColor.addEventListener('input', () => {
  state.studio.dressTarget = els.dressCustomColor.value;
  syncStudioUI(); scheduleRender();
});
els.dressTolerance.addEventListener('input', (e) => {
  state.studio.dressTolerance = Number(e.target.value);
  $('dressToleranceVal').textContent = e.target.value;
  scheduleRender();
});
$('dressPickBtn').addEventListener('click', () => {
  state.studio.pickMode = state.studio.pickMode === 'dress' ? null : 'dress';
  syncStudioUI();
  els.status.textContent = state.studio.pickMode
    ? '👆 এখন ছবিতে পোশাকের উপর ট্যাপ করুন · Tap the dress in the photo.'
    : '';
});
$('dressClearBtn').addEventListener('click', () => {
  state.studio.dressPicked = null;
  syncStudioUI(); renderPreview();
});

/* print sheet controls */
$('sheetA4').addEventListener('click', () => { state.studio.sheet = 'a4'; syncStudioUI(); renderSheetPreview(); });
$('sheet4x6').addEventListener('click', () => { state.studio.sheet = '4x6'; syncStudioUI(); renderSheetPreview(); });
[4, 8, 12, 16, 24, 30].forEach((n) => {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'chip';
  btn.dataset.copies = n;
  btn.innerHTML = n + ' কপি<small>' + n + ' copies</small>';
  btn.addEventListener('click', () => {
    state.studio.copies = n;
    syncStudioUI(); renderSheetPreview();
  });
  els.copiesRow.appendChild(btn);
});

/* ---------- tap-to-pick + drag-to-position on the photo ---------- */
function sampleAt(u, v) {
  if (!previewBase) return null;
  let bx, by;
  if (previewCrop) { bx = previewCrop.x + u * previewCrop.w; by = previewCrop.y + v * previewCrop.h; }
  else { bx = u * previewBase.width; by = v * previewBase.height; }
  const x = Math.max(0, Math.min(previewBase.width - 1, Math.round(bx)));
  const y = Math.max(0, Math.min(previewBase.height - 1, Math.round(by)));
  const x0 = Math.max(0, x - 2), y0 = Math.max(0, y - 2);
  const w = Math.min(5, previewBase.width - x0), h = Math.min(5, previewBase.height - y0);
  const data = previewBase.getContext('2d', { willReadFrequently: true })
    .getImageData(x0, y0, w, h).data;
  let r = 0, g = 0, b = 0, n = 0;
  for (let i = 0; i < data.length; i += 4) { r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
  return { r: r / n, g: g / n, b: b / n };
}
let drag = null;
els.wrap.addEventListener('pointerdown', (e) => {
  if (state.studio.mode !== 'studio' || !state.image) return;
  drag = { x: e.clientX, y: e.clientY, offX: state.studio.offX, offY: state.studio.offY, moved: false };
  els.wrap.setPointerCapture(e.pointerId);
});
els.wrap.addEventListener('pointermove', (e) => {
  if (!drag || state.studio.pickMode) return;
  const rect = els.wrap.getBoundingClientRect();
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  if (Math.abs(dx) + Math.abs(dy) > 6) drag.moved = true;
  if (!drag.moved) return;
  /* dragging the photo right moves the crop window left, like a real photo */
  state.studio.offX = Math.max(-50, Math.min(50, drag.offX - dx / rect.width * 100));
  state.studio.offY = Math.max(-50, Math.min(50, drag.offY - dy / rect.height * 100));
  els.cropX.value = state.studio.offX;
  els.cropY.value = state.studio.offY;
  syncCropOutputs();
  scheduleRender();
});
els.wrap.addEventListener('pointerup', (e) => {
  if (!drag) return;
  const wasDrag = drag.moved;
  drag = null;
  if (wasDrag || !state.studio.pickMode) return;
  const rect = els.wrap.getBoundingClientRect();
  const u = (e.clientX - rect.left) / rect.width;
  const v = (e.clientY - rect.top) / rect.height;
  const color = sampleAt(u, v);
  if (!color) return;
  if (state.studio.pickMode === 'dress') {
    state.studio.dressPicked = color;
    els.status.textContent = '✅ পোশাকের রঙ নেওয়া হয়েছে (' + rgbToHex(color) +
      ') — এখন নিচ থেকে নতুন রঙ বাছুন, টলারেন্স টেনে ঠিক করুন।';
  } else {
    state.studio.bgSample = color;
    if (state.studio.bgMode === 'none') state.studio.bgMode = 'transparent';
    els.status.textContent = '✅ ব্যাকগ্রাউন্ডের রঙ নেওয়া হয়েছে (' + rgbToHex(color) + ')।';
  }
  state.studio.pickMode = null;
  syncStudioUI();
  renderPreview();
});
els.wrap.addEventListener('pointercancel', () => { drag = null; });

/* ---------- downloads ---------- */
function saveCanvas(canvas, filename, format) {
  let out = canvas;
  if (format === 'jpg') { /* JPEG has no transparency: flatten on white */
    out = document.createElement('canvas');
    out.width = canvas.width; out.height = canvas.height;
    const ctx = out.getContext('2d');
    ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(canvas, 0, 0);
  }
  const type = format === 'png' ? 'image/png' : 'image/jpeg';
  out.toBlob((blob) => {
    if (!blob) { els.status.textContent = '⚠️ ডাউনলোড ব্যর্থ · Download failed.'; return; }
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
    els.status.textContent = '✅ ডাউনলোড হয়ে গেছে · Downloaded ' + filename + ' (' +
      out.width + '×' + out.height + ' px, ' + Math.max(1, Math.round(blob.size / 1024)) + ' KB)';
  }, type, 0.92);
}
function withBusy(btnIds, build) {
  const btns = btnIds.map($);
  btns.forEach((b) => { b.disabled = true; });
  els.status.textContent = '⏳ তৈরি হচ্ছে… · Preparing…';
  setTimeout(() => {
    try { build(); }
    catch (err) { els.status.textContent = '⚠️ তৈরি করা যায়নি · Could not prepare that image.'; }
    btns.forEach((b) => { b.disabled = false; });
  }, 30);
}
function downloadSingle(format) {
  if (!state.image) return;
  withBusy(['downloadJpg', 'downloadPng'], () => {
    const st = state.studio;
    let canvas, suffix;
    if (st.mode === 'studio') {
      const preset = sizePreset();
      canvas = buildPhoto(Math.min(3000, Math.max(1600, preset.h * 3)), true).canvas;
      suffix = '-' + preset.id;
    } else if (st.bgMode !== 'none' || st.dressPicked) {
      /* Pixel ops (flood-fill/recolor) capped at 4000px so low-RAM phones
         do not run out of memory on a huge photo. */
      canvas = buildPhoto(4000, false).canvas;
      suffix = '-enhanced';
    } else {
      canvas = buildPhoto(4000, false).canvas; /* capped 4000px: 50MP full-res OOMs 4GB phones */
      suffix = '-enhanced';
    }
    if (st.bgMode === 'transparent') suffix += '-transparent';
    saveCanvas(canvas, state.name + suffix + '.' + format, format);
  });
}
$('downloadJpg').addEventListener('click', () => downloadSingle('jpg'));
$('downloadPng').addEventListener('click', () => downloadSingle('png'));
function downloadSheet(format) {
  if (!state.image) return;
  withBusy(['downloadSheetJpg', 'downloadSheetPng'], () => {
    const canvas = buildSheetCanvas();
    const { layout } = currentLayout();
    saveCanvas(canvas,
      state.name + '-' + sizePreset().id + '-sheet-' + state.studio.sheet +
      '-' + layout.count + 'copies.' + format, format);
  });
}
$('downloadSheetJpg').addEventListener('click', () => downloadSheet('jpg'));
$('downloadSheetPng').addEventListener('click', () => downloadSheet('png'));

/* ---------- upload wiring ---------- */
els.gallery.addEventListener('change', () => loadFile(els.gallery.files[0]));
els.camera.addEventListener('change', () => loadFile(els.camera.files[0]));
els.drop.addEventListener('click', () => els.gallery.click());
els.drop.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.gallery.click(); }
});
['dragenter', 'dragover'].forEach((ev) =>
  els.drop.addEventListener(ev, (e) => { e.preventDefault(); els.drop.classList.add('drag'); }));
['dragleave', 'drop'].forEach((ev) =>
  els.drop.addEventListener(ev, (e) => { e.preventDefault(); els.drop.classList.remove('drag'); }));
els.drop.addEventListener('drop', (e) => {
  const file = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
  loadFile(file);
});
document.addEventListener('paste', (e) => {
  const item = e.clipboardData && [...e.clipboardData.items].find((i) => i.type.startsWith('image/'));
  if (item) loadFile(item.getAsFile());
});

/* ---------- install prompt + service worker ---------- */
let deferredPrompt = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredPrompt = e;
  els.install.hidden = false;
});
els.install.addEventListener('click', async () => {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  await deferredPrompt.userChoice;
  deferredPrompt = null;
  els.install.hidden = true;
});
window.addEventListener('appinstalled', () => { els.install.hidden = true; });

syncStudioUI();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').catch(() => { /* offline cache is best-effort */ });
  });
}
