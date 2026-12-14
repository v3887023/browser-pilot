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

function pointInTriangle(px, py, ax, ay, bx, by, cx, cy) {
  const d1 = (px - bx) * (ay - by) - (ax - bx) * (py - by);
  const d2 = (px - cx) * (by - cy) - (bx - cx) * (py - cy);
  const d3 = (px - ax) * (cy - ay) - (cx - ax) * (py - ay);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function lerpRgb(c1, c2, t) {
  return [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
}

const VARIANTS = {
  idle: {
    prefix: 'icon',
    bgTopLeft: [51, 65, 85],      // #334155
    bgBotRight: [30, 41, 59],     // #1e293b
    highlight: [148, 163, 184],   // subtle slate sheen
    cursor: [226, 232, 240],      // #e2e8f0
    dot: null,
  },
  on: {
    prefix: 'icon-on',
    bgTopLeft: [37, 99, 235],     // #2563eb
    bgBotRight: [6, 182, 212],    // #06b6d4
    highlight: [125, 211, 252],   // #7dd3fc
    cursor: [255, 255, 255],      // pure white
    dot: [34, 197, 94],           // #22c55e emerald dot
    dotRing: [15, 23, 42],        // crisp dark cutout ring
  },
  active: {
    prefix: 'icon-active',
    bgTopLeft: [14, 165, 233],    // #0ea5e9
    bgBotRight: [16, 185, 129],   // #10b981
    highlight: [167, 243, 208],   // #a7f3d0
    cursor: [255, 255, 255],      // pure white
    dot: [110, 231, 183],         // #6ee7b7 bright mint glow dot
    dotRing: [6, 78, 59],
  },
};

function samplePixel(nx, ny, variant) {
  // Squircle container
  const boxDist = sdRoundedBox(nx, ny, 0.5, 0.5, 0.44, 0.44, 0.13);
  if (boxDist > 0) {
    return [0, 0, 0, 0];
  }

  const gradT = Math.max(0, Math.min(1, nx * 0.55 + ny * 0.45));
  let [r, g, b] = lerpRgb(variant.bgTopLeft, variant.bgBotRight, gradT);

  // Subtle top-edge inner sheen
  if (boxDist > -0.045 && ny < 0.52) {
    const sheenT = (1 - Math.abs(boxDist) / 0.045) * 0.25 * (1 - ny);
    [r, g, b] = lerpRgb([r, g, b], variant.highlight, sheenT);
  }

  // Crisp stylized pointer glyph (slightly offset left-up when status dot is shown)
  const ox = variant.dot ? -0.025 : 0;
  const oy = variant.dot ? -0.02 : 0;
  const tip = [0.32 + ox, 0.23 + oy];
  const left = [0.32 + ox, 0.72 + oy];
  const notch = [0.47 + ox, 0.58 + oy];
  const right = [0.71 + ox, 0.52 + oy];
  const tailStart = [0.46 + ox, 0.57 + oy];
  const tailEnd = [0.60 + ox, 0.77 + oy];

  const inCursor =
    pointInTriangle(nx, ny, tip[0], tip[1], left[0], left[1], notch[0], notch[1]) ||
    pointInTriangle(nx, ny, tip[0], tip[1], notch[0], notch[1], right[0], right[1]) ||
    distToSegment(nx, ny, tailStart[0], tailStart[1], tailEnd[0], tailEnd[1]) <= 0.048;

  if (inCursor) {
    [r, g, b] = variant.cursor;
  }

  // Small, clean bottom-right status dot (no chunky text badge)
  if (variant.dot) {
    const dotCx = 0.78;
    const dotCy = 0.78;
    const d = Math.hypot(nx - dotCx, ny - dotCy);
    if (d <= 0.135) {
      if (d <= 0.095) {
        [r, g, b] = variant.dot;
      } else {
        [r, g, b] = variant.dotRing;
      }
    }
  }

  return [r, g, b, 255];
}

function renderIcon(size, variant) {
  const rgba = Buffer.alloc(size * size * 4);
  const SS = 8; // 8x8 subpixel supersampling for razor-sharp anti-aliasing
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

  return encodePng(size, size, rgba);
}

fs.mkdirSync(ICONS_DIR, { recursive: true });
for (const variant of Object.values(VARIANTS)) {
  for (const size of [16, 32, 48, 128]) {
    const outPath = path.join(ICONS_DIR, `${variant.prefix}-${size}.png`);
    const buf = renderIcon(size, variant);
    fs.writeFileSync(outPath, buf);
    console.log(`Generated ${path.basename(outPath)} (${buf.length} bytes, ${size}x${size})`);
  }
}
