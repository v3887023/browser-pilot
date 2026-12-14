import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ICONS_DIR = path.resolve(__dirname, '../extension/icons');

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  const combined = Buffer.concat([typeBuf, data]);
  crcBuf.writeUInt32BE(crc32(combined), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0;
    rgba.copy(raw, rowStart + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0)),
  ]);
}

function sdRoundedBox(px, py, cx, cy, halfW, halfH, r) {
  const qx = Math.abs(px - cx) - (halfW - r);
  const qy = Math.abs(py - cy) - (halfH - r);
  const ox = Math.max(qx, 0);
  const oy = Math.max(qy, 0);
  return Math.hypot(ox, oy) + Math.min(Math.max(qx, qy), 0) - r;
}

function cubicPoint(p0, p1, p2, p3, t) {
  const u = 1 - t;
  return [
    u * u * u * p0[0] + 3 * u * u * t * p1[0] + 3 * u * t * t * p2[0] + t * t * t * p3[0],
    u * u * u * p0[1] + 3 * u * u * t * p1[1] + 3 * u * t * t * p2[1] + t * t * t * p3[1],
  ];
}

// Exact smooth rounded pointer matching overlay.js SVG path (18x18 viewBox), sampled into a dense polygon
function buildPointerPolygon({ scale = 1 / 18, offsetX = 0, offsetY = 0 } = {}) {
  const pts = [];
  const pushCubic = (p0, p1, p2, p3, steps = 16) => {
    for (let i = 0; i < steps; i++) {
      const [x, y] = cubicPoint(p0, p1, p2, p3, i / steps);
      pts.push([x * scale + offsetX, y * scale + offsetY]);
    }
  };
  const pushLine = (p0, p1, steps = 6) => {
    for (let i = 0; i < steps; i++) {
      const t = i / steps;
      pts.push([(p0[0] + (p1[0] - p0[0]) * t) * scale + offsetX, (p0[1] + (p1[1] - p0[1]) * t) * scale + offsetY]);
    }
  };

  const a = [3.04536, 4.45259];
  const b = [4.45259, 3.04536];
  const c = [14.1828, 6.33403];
  const d = [14.0715, 8.39045];
  const e = [10.2994, 9.54319];
  const f = [9.54319, 10.2994];
  const g = [8.39046, 14.0715];
  const h = [6.33404, 14.1828];

  pushCubic(a, [2.7582, 3.60299], [3.60299, 2.7582], b, 16);
  pushLine(b, c, 8);
  pushCubic(c, [15.1637, 6.66558], [15.0872, 8.08006], d, 16);
  pushLine(d, e, 6);
  pushCubic(e, [9.93919, 9.65327], [9.65327, 9.93919], f, 12);
  pushLine(f, g, 6);
  pushCubic(g, [8.08007, 15.0872], [6.66558, 15.1637], h, 16);
  pushLine(h, a, 8);

  return pts;
}

function pointInPolygon(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0];
    const yi = poly[i][1];
    const xj = poly[j][0];
    const yj = poly[j][1];
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function distToPolygon(px, py, poly) {
  let minSq = Infinity;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const x1 = poly[j][0];
    const y1 = poly[j][1];
    const x2 = poly[i][0];
    const y2 = poly[i][1];
    const dx = x2 - x1;
    const dy = y2 - y1;
    const lenSq = dx * dx + dy * dy;
    const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
    const cx = x1 + t * dx;
    const cy = y1 + t * dy;
    const dSq = (px - cx) * (px - cx) + (py - cy) * (py - cy);
    if (dSq < minSq) minSq = dSq;
  }
  return Math.sqrt(minSq);
}

const POINTER_CENTERED = buildPointerPolygon({ scale: 0.92 / 18, offsetX: 0.04, offsetY: 0.04 });
const POINTER_WITH_DOT = buildPointerPolygon({ scale: 0.88 / 18, offsetX: 0.02, offsetY: 0.025 });

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpRgb(c1, c2, t) {
  return [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
}

const VARIANTS = {
  idle: {
    prefix: 'icon',
    label: 'Idle (Disconnected)',
    bgTopLeft: [71, 85, 105],      // #475569
    bgBotRight: [51, 65, 85],      // #334155
    highlight: [148, 163, 184],    // #94a3b8
    rimAlpha: 0.22,
    cursor: [226, 232, 240],       // #e2e8f0
    cursorShadow: [15, 23, 42],
    dot: null,
  },
  on: {
    prefix: 'icon-on',
    label: 'Connected (Standby)',
    bgTopLeft: [29, 78, 216],      // #1d4ed8
    bgBotRight: [2, 132, 199],     // #0284c7
    highlight: [125, 211, 252],    // #7dd3fc
    rimAlpha: 0.35,
    cursor: [255, 255, 255],
    cursorShadow: [12, 74, 110],
    dot: [34, 197, 94],            // #22c55e emerald ready dot
    dotRing: [15, 23, 42],
  },
  active: {
    prefix: 'icon-active',
    label: 'Active (Controlling)',
    bgTopLeft: [5, 150, 105],      // #059669 vibrant emerald
    bgBotRight: [6, 182, 212],     // #06b6d4 bright cyan
    highlight: [167, 243, 208],    // #a7f3d0 luminous rim
    rimAlpha: 0.55,
    cursor: [255, 255, 255],
    cursorShadow: [6, 78, 59],
    dot: [250, 204, 21],           // #facc15 crisp amber-gold activity dot
    dotRing: [6, 78, 59],
  },
};

function samplePixel(nx, ny, variant) {
  const boxDist = sdRoundedBox(nx, ny, 0.5, 0.5, 0.44, 0.44, 0.14);
  if (boxDist > 0) {
    return [0, 0, 0, 0];
  }

  const gradT = Math.max(0, Math.min(1, nx * 0.45 + ny * 0.55));
  let [r, g, b] = lerpRgb(variant.bgTopLeft, variant.bgBotRight, gradT);

  // Subtle luminous inner rim
  if (boxDist > -0.048) {
    const rimT = (1 - Math.abs(boxDist) / 0.048) * variant.rimAlpha * (1.15 - ny * 0.4);
    [r, g, b] = lerpRgb([r, g, b], variant.highlight, Math.max(0, Math.min(1, rimT)));
  }

  const poly = variant.dot ? POINTER_WITH_DOT : POINTER_CENTERED;
  const inCursor = pointInPolygon(nx, ny, poly);
  if (inCursor) {
    [r, g, b] = variant.cursor;
  } else {
    const dCursor = distToPolygon(nx, ny, poly);
    if (dCursor < 0.045) {
      const shadowT = (1 - dCursor / 0.045) * 0.42;
      [r, g, b] = lerpRgb([r, g, b], variant.cursorShadow, shadowT);
    }
  }

  if (variant.dot) {
    const dotCx = 0.77;
    const dotCy = 0.77;
    const d = Math.hypot(nx - dotCx, ny - dotCy);
    if (d <= 0.145) {
      if (d <= 0.102) {
        [r, g, b] = variant.dot;
      } else {
        [r, g, b] = variant.dotRing;
      }
    }
  }

  return [r, g, b, 255];
}

function renderIconRgba(size, variant) {
  const rgba = Buffer.alloc(size * size * 4);
  const SS = 8;
  const invSS = 1 / (SS * SS);

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      let sumA = 0;

      for (let sy = 0; sy < SS; sy++) {
        for (let sx = 0; sx < SS; sx++) {
          const nx = (x + (sx + 0.5) / SS) / size;
          const ny = (y + (sy + 0.5) / SS) / size;
          const [sr, sg, sb, sa] = samplePixel(nx, ny, variant);
          const alpha = sa / 255;
          sumR += sr * alpha;
          sumG += sg * alpha;
          sumB += sb * alpha;
          sumA += sa;
        }
      }

      const avgA = sumA * invSS;
      const idx = (y * size + x) * 4;
      if (avgA < 0.5) {
        rgba[idx] = 0;
        rgba[idx + 1] = 0;
        rgba[idx + 2] = 0;
        rgba[idx + 3] = 0;
      } else {
        const norm = 255 / avgA;
        rgba[idx] = Math.min(255, Math.round(sumR * invSS * norm));
        rgba[idx + 1] = Math.min(255, Math.round(sumG * invSS * norm));
        rgba[idx + 2] = Math.min(255, Math.round(sumB * invSS * norm));
        rgba[idx + 3] = Math.min(255, Math.round(avgA));
      }
    }
  }

  return rgba;
}

function fillRect(canvas, canvasW, x0, y0, w, h, rgb) {
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const idx = (y * canvasW + x) * 4;
      canvas[idx] = rgb[0];
      canvas[idx + 1] = rgb[1];
      canvas[idx + 2] = rgb[2];
      canvas[idx + 3] = 255;
    }
  }
}

function blitRgba(canvas, canvasW, dstX, dstY, srcRgba, srcW, srcH, scale = 1) {
  for (let y = 0; y < srcH; y++) {
    for (let x = 0; x < srcW; x++) {
      const sIdx = (y * srcW + x) * 4;
      const sa = srcRgba[sIdx + 3] / 255;
      if (sa <= 0) continue;
      for (let sy = 0; sy < scale; sy++) {
        for (let sx = 0; sx < scale; sx++) {
          const dx = dstX + x * scale + sx;
          const dy = dstY + y * scale + sy;
          const dIdx = (dy * canvasW + dx) * 4;
          canvas[dIdx] = Math.round(srcRgba[sIdx] * sa + canvas[dIdx] * (1 - sa));
          canvas[dIdx + 1] = Math.round(srcRgba[sIdx + 1] * sa + canvas[dIdx + 1] * (1 - sa));
          canvas[dIdx + 2] = Math.round(srcRgba[sIdx + 2] * sa + canvas[dIdx + 2] * (1 - sa));
          canvas[dIdx + 3] = 255;
        }
      }
    }
  }
}

function writePreviewSheet(outPath) {
  const W = 720;
  const H = 360;
  const canvas = Buffer.alloc(W * H * 4);
  // Top half: Dark Edge toolbar (#2b2b2b), Bottom half: Light Edge toolbar (#f3f3f3)
  fillRect(canvas, W, 0, 0, W, H / 2, [43, 43, 43]);
  fillRect(canvas, W, 0, H / 2, W, H / 2, [243, 243, 243]);

  const variants = [VARIANTS.idle, VARIANTS.on, VARIANTS.active];
  const sizes = [128, 48, 32, 16];
  const rendered = variants.map((v) => sizes.map((s) => renderIconRgba(s, v)));

  for (let vi = 0; vi < variants.length; vi++) {
    const colX = 36 + vi * 232;
    for (let row = 0; row < 2; row++) {
      const baseY = row * (H / 2) + 26;
      // 128px crisp icon
      blitRgba(canvas, W, colX, baseY, rendered[vi][0], 128, 128, 1);
      // 48px, 32px, 16px stacked cleanly on the right
      blitRgba(canvas, W, colX + 144, baseY, rendered[vi][1], 48, 48, 1);
      blitRgba(canvas, W, colX + 144, baseY + 60, rendered[vi][2], 32, 32, 1);
      blitRgba(canvas, W, colX + 144, baseY + 104, rendered[vi][3], 16, 16, 1);
      // 2x zoomed 16px preview for clarity
      blitRgba(canvas, W, colX + 172, baseY + 96, rendered[vi][3], 16, 16, 2);
    }
  }

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, encodePng(W, H, canvas));
  console.log(`Generated preview sheet: ${outPath}`);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const variant of Object.values(VARIANTS)) {
  for (const size of [16, 32, 48, 128]) {
    const outPath = path.join(ICONS_DIR, `${variant.prefix}-${size}.png`);
    const rgba = renderIconRgba(size, variant);
    const buf = encodePng(size, size, rgba);
    fs.writeFileSync(outPath, buf);
    console.log(`Generated ${path.basename(outPath)} (${buf.length} bytes, ${size}x${size})`);
  }
}

const previewIdx = process.argv.indexOf('--preview');
if (previewIdx !== -1 && process.argv[previewIdx + 1]) {
  writePreviewSheet(path.resolve(process.argv[previewIdx + 1]));
}
