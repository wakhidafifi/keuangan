// Makes the app icons from icons/source.png (a square RGBA PNG), with Node.js only:
// icon-512.png and icon-192.png as they are, and icon-maskable-512.png on an
// opaque background with the picture inside the safe zone Android's launcher keeps.
// node tools/make-icons.mjs
import { inflateSync, deflateSync, crc32 } from 'node:zlib';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const dir = join(dirname(fileURLToPath(import.meta.url)), '..', 'icons');
const MASKABLE_BG = [255, 255, 255];
const SAFE_DIAMETER = 0.60; // of the size; the safe zone is a circle of 0.80

function decode(buf) {
  if (buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let p = 8; let w; let h; let type; let depth; let interlace;
  const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p);
    const t = buf.toString('latin1', p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (t === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); depth = data[8]; type = data[9]; interlace = data[12]; }
    if (t === 'IDAT') idat.push(data);
    p += 12 + len;
  }
  if (depth !== 8 || (type !== 6 && type !== 2) || interlace) throw new Error('need an 8-bit RGB/RGBA PNG without interlacing');
  const bpp = type === 6 ? 4 : 3;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const px = new Uint8Array(w * h * bpp);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const q = a + b - c; const pa = Math.abs(q - a); const pb = Math.abs(q - b); const pc = Math.abs(q - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      px[y * stride + x] = v & 0xff;
    }
  }
  // Always RGBA from here.
  if (bpp === 4) return { w, h, px };
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i++) { rgba.set(px.subarray(i * 3, i * 3 + 3), i * 4); rgba[i * 4 + 3] = 255; }
  return { w, h, px: rgba };
}

function encode({ w, h, px }) {
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) Buffer.from(px.buffer, px.byteOffset + y * w * 4, w * 4).copy(raw, y * (w * 4 + 1) + 1);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// Area-averaged resampling with premultiplied alpha: src region (sx, sy, sw, sh) into an n×n
// square placed at (dx, dy) of a size×size canvas filled with bg (or transparent).
function compose(src, region, size, place, bg) {
  const out = new Uint8Array(size * size * 4);
  if (bg) for (let i = 0; i < size * size; i++) out.set([...bg, 255], i * 4);
  const { sx, sy, sw, sh } = region;
  const { dx, dy, n } = place;
  const fx = sw / n; const fy = sh / n;
  for (let oy = 0; oy < n; oy++) {
    for (let ox = 0; ox < n; ox++) {
      const x0 = sx + ox * fx; const x1 = x0 + fx; const y0 = sy + oy * fy; const y1 = y0 + fy;
      let r = 0; let g = 0; let b = 0; let a = 0; let area = 0;
      for (let y = Math.floor(y0); y < Math.ceil(y1); y++) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        for (let x = Math.floor(x0); x < Math.ceil(x1); x++) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          const wgt = wx * wy;
          area += wgt;
          if (x < 0 || y < 0 || x >= src.w || y >= src.h) continue;
          const i = (y * src.w + x) * 4;
          const al = src.px[i + 3] / 255;
          r += src.px[i] * al * wgt; g += src.px[i + 1] * al * wgt; b += src.px[i + 2] * al * wgt; a += al * wgt;
        }
      }
      const tx = dx + ox; const ty = dy + oy;
      if (tx < 0 || ty < 0 || tx >= size || ty >= size) continue;
      const o = (ty * size + tx) * 4;
      const alpha = a / area;
      const base = bg ? [...bg] : [0, 0, 0];
      const baseA = bg ? 1 : 0;
      const outA = alpha + baseA * (1 - alpha);
      for (let k = 0; k < 3; k++) {
        const c = [r, g, b][k] / area;
        out[o + k] = outA ? Math.round((c + base[k] * baseA * (1 - alpha)) / outA) : 0;
      }
      out[o + 3] = Math.round(outA * 255);
    }
  }
  return { w: size, h: size, px: out };
}

// The smallest square around the visible pixels, centred on them.
function contentSquare(src) {
  let minX = src.w; let minY = src.h; let maxX = -1; let maxY = -1;
  for (let y = 0; y < src.h; y++) {
    for (let x = 0; x < src.w; x++) {
      if (src.px[(y * src.w + x) * 4 + 3] > 8) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    }
  }
  const side = Math.max(maxX - minX + 1, maxY - minY + 1);
  return { sx: (minX + maxX + 1) / 2 - side / 2, sy: (minY + maxY + 1) / 2 - side / 2, sw: side, sh: side };
}

const src = decode(readFileSync(join(dir, 'source.png')));
if (src.w !== src.h) throw new Error('source.png must be square');
const whole = { sx: 0, sy: 0, sw: src.w, sh: src.h };
writeFileSync(join(dir, 'icon-512.png'), encode(compose(src, whole, 512, { dx: 0, dy: 0, n: 512 }, null)));
writeFileSync(join(dir, 'icon-192.png'), encode(compose(src, whole, 192, { dx: 0, dy: 0, n: 192 }, null)));
const n = Math.round(512 * SAFE_DIAMETER);
const off = Math.round((512 - n) / 2);
writeFileSync(join(dir, 'icon-maskable-512.png'), encode(compose(src, contentSquare(src), 512, { dx: off, dy: off, n }, MASKABLE_BG)));
console.log('icons written to', dir);
