import { inflateSync } from "node:zlib";

interface RGB {
  r: number;
  g: number;
  b: number;
}

interface Series {
  name: string;
  rgb: RGB;
  ys: Array<number | null>;
}

const CATEGORIES: Array<{ name: string; lo: number; hi: number }> = [
  { name: "红线", lo: 345, hi: 15 },
  { name: "橙/黄线", lo: 15, hi: 65 },
  { name: "绿线", lo: 65, hi: 165 },
  { name: "青线", lo: 165, hi: 195 },
  { name: "蓝线", lo: 195, hi: 255 },
  { name: "紫线", lo: 255, hi: 345 },
];

function hueOf(r: number, g: number, b: number): { hue: number; sat: number; val: number } {
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  if (!d) return { hue: 0, sat: 0, val: mx / 255 };
  let h: number;
  if (mx === r) h = ((g - b) / d) % 6;
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h *= 60;
  if (h < 0) h += 360;
  return { hue: h, sat: d / (mx || 1), val: mx / 255 };
}

function categoryOf(hue: number): number {
  for (let i = 0; i < CATEGORIES.length; i++) {
    const c = CATEGORIES[i]!;
    if (c.lo > c.hi ? hue >= c.lo || hue < c.hi : hue >= c.lo && hue < c.hi) return i;
  }
  return -1;
}

function decodePng(buf: Buffer): { w: number; h: number; rgb: Buffer } | null {
  if (buf.length < 33 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  let p = 8;
  let w = 0;
  let h = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat: Buffer[] = [];
  while (p + 8 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString("ascii", p + 4, p + 8);
    const data = buf.subarray(p + 8, p + 8 + len);
    if (type === "IHDR") {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      bitDepth = data[8]!;
      colorType = data[9]!;
      interlace = data[12]!;
    } else if (type === "IDAT") idat.push(data);
    else if (type === "IEND") break;
    p += 12 + len;
  }
  if (!w || !h || bitDepth !== 8 || interlace !== 0 || (colorType !== 2 && colorType !== 6)) return null;
  if (w * h > 12_000_000) return null;
  let raw: Buffer;
  try {
    raw = inflateSync(Buffer.concat(idat));
  } catch {
    return null;
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = w * bpp;
  if (raw.length < h * (stride + 1)) return null;
  const rgb = Buffer.alloc(w * h * 3);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)]!;
    const row = Buffer.from(raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? row[i - bpp]! : 0;
      const up = prev[i]!;
      const c = i >= bpp ? prev[i - bpp]! : 0;
      if (f === 1) row[i] = (row[i]! + a) & 255;
      else if (f === 2) row[i] = (row[i]! + up) & 255;
      else if (f === 3) row[i] = (row[i]! + ((a + up) >> 1)) & 255;
      else if (f === 4) {
        const pp = a + up - c;
        const pa = Math.abs(pp - a);
        const pb = Math.abs(pp - up);
        const pc = Math.abs(pp - c);
        row[i] = (row[i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c)) & 255;
      }
    }
    prev = row;
    for (let x = 0; x < w; x++) {
      const di = (y * w + x) * 3;
      const si = x * bpp;
      rgb[di] = row[si]!;
      rgb[di + 1] = row[si + 1]!;
      rgb[di + 2] = row[si + 2]!;
    }
  }
  return { w, h, rgb };
}

function splitClusters(ys: number[]): number[][] {
  if (!ys.length) return [];
  const groups: number[][] = [];
  let cur = [ys[0]!];
  for (let i = 1; i < ys.length; i++) {
    if (ys[i]! - ys[i - 1]! <= 4) cur.push(ys[i]!);
    else {
      groups.push(cur);
      cur = [ys[i]!];
    }
  }
  groups.push(cur);
  return groups;
}

/**
 * 对「白底 + 两条彩色折线」的 PNG 统计图做像素级曲线比较。
 * 视觉模型读小折线图时容易把接近的点看反；像素坐标不会。返回给模型的附加核对文本；
 * 不是这类图 / 解析不了时返回 null。
 */
export function analyzeLineChartPng(buf: Buffer): string | null {
  let img: { w: number; h: number; rgb: Buffer } | null = null;
  try {
    img = decodePng(buf);
  } catch {
    return null;
  }
  if (!img) return null;
  const { w, h, rgb } = img;
  if (w < 220 || h < 120) return null;

  // 先按大类统计彩色像素
  const catPixels: Array<{ x: number; y: number; r: number; g: number; b: number }[]> = CATEGORIES.map(() => []);
  let light = 0;
  for (let y = 0; y < h; y += 2) {
    for (let x = 0; x < w; x += 2) {
      const i = (y * w + x) * 3;
      const r = rgb[i]!;
      const g = rgb[i + 1]!;
      const b = rgb[i + 2]!;
      if (Math.min(r, g, b) > 205) {
        light += 1;
        continue;
      }
      const { hue, sat, val } = hueOf(r, g, b);
      if (sat < 0.25 || val < 0.35) continue;
      const ci = categoryOf(hue);
      if (ci >= 0) catPixels[ci]!.push({ x, y, r, g, b });
    }
  }
  const totalSampled = Math.ceil(w / 2) * Math.ceil(h / 2);
  if (light / totalSampled < 0.45) return null; // 不是浅色底的图表
  const qualified = catPixels
    .map((px, idx) => {
      const xs = px.map((p) => p.x);
      const span = xs.length ? (Math.max(...xs) - Math.min(...xs)) / w : 0;
      return { idx, px, span };
    })
    .filter((c) => c.px.length >= 70 && c.span >= 0.45)
    .sort((a, b) => b.px.length - a.px.length);
  if (qualified.length !== 2) return null;
  const [qa, qb] = qualified;
  if (!qa || !qb) return null;

  function buildSeries(c: { idx: number; px: Array<{ x: number; y: number; r: number; g: number; b: number }> }): Series {
    const avg = c.px.reduce(
      (acc, p) => ({ r: acc.r + p.r, g: acc.g + p.g, b: acc.b + p.b }),
      { r: 0, g: 0, b: 0 },
    );
    const n = c.px.length || 1;
    const rgb: RGB = { r: Math.round(avg.r / n), g: Math.round(avg.g / n), b: Math.round(avg.b / n) };
    const byX: number[][] = Array.from({ length: w }, () => []);
    for (const p of c.px) byX[p.x]!.push(p.y);
    const ys: Array<number | null> = new Array(w).fill(null);
    let prevY: number | null = null;
    for (let x = 0; x < w; x++) {
      const arr = byX[x]!.slice().sort((a, b) => a - b);
      const clusters = splitClusters(arr);
      if (!clusters.length) continue;
      let chosen: number[];
      if (prevY == null) {
        // 起始点两条线常常贴合，取最靠上的连续段
        chosen = clusters[0]!;
      } else {
        chosen = clusters.reduce((best, cur) => {
          const bm = (best[0]! + best[best.length - 1]!) / 2;
          const cm = (cur[0]! + cur[cur.length - 1]!) / 2;
          return Math.abs(cm - prevY!) < Math.abs(bm - prevY!) ? cur : best;
        });
      }
      const mid = (chosen[0]! + chosen[chosen.length - 1]!) / 2;
      ys[x] = mid;
      prevY = mid;
    }
    return { name: CATEGORIES[c.idx]!.name, rgb, ys };
  }

  const sa = buildSeries(qa);
  const sb = buildSeries(qb);
  let xmin = -1;
  let xmax = -1;
  for (let x = 0; x < w; x++) {
    if (sa.ys[x] != null || sb.ys[x] != null) {
      if (xmin < 0) xmin = x;
      xmax = x;
    }
  }
  if (xmin < 0 || xmax - xmin < w * 0.4) return null;

  function fill(ys: Array<number | null>): number[] {
    const out = new Array<number>(w).fill(NaN);
    let last = NaN;
    for (let x = 0; x < w; x++) {
      const v = ys[x];
      if (v != null) last = v;
      out[x] = last;
    }
    let next = NaN;
    for (let x = w - 1; x >= 0; x--) {
      const v = ys[x];
      if (v != null) next = v;
      if (Number.isNaN(out[x])) out[x] = next;
    }
    return out;
  }
  const fa = fill(sa.ys);
  const fb = fill(sb.ys);
  const depth = new Array<number>(w).fill(0);
  for (let x = xmin; x <= xmax; x++) {
    if (Number.isNaN(fa[x]) || Number.isNaN(fb[x])) continue;
    // y 越小越靠上 = 数值越大
    depth[x] = (fb[x]! - fa[x]!) / h;
  }
  // 3px 滑动平滑，消掉抗锯齿毛刺
  const smooth = new Array<number>(w).fill(0);
  for (let x = xmin; x <= xmax; x++) {
    let s = 0;
    let n = 0;
    for (let d = -2; d <= 2; d++) {
      const k = x + d;
      if (k >= xmin && k <= xmax) {
        s += depth[k]!;
        n += 1;
      }
    }
    smooth[x] = s / n;
  }
  const threshold = 0.006; // 约 2px（按图高计）
  const runs: Array<{ from: number; to: number; center: number; peak: number }> = [];
  let start = -1;
  let peak = 0;
  let peakX = -1;
  for (let x = xmin; x <= xmax + 1; x++) {
    const v = x <= xmax ? smooth[x]! : 0;
    if (v > threshold) {
      if (start < 0) {
        start = x;
        peak = v;
        peakX = x;
      } else if (v > peak) {
        peak = v;
        peakX = x;
      }
    } else if (start >= 0) {
      if (x - start >= 2) {
        runs.push({ from: start, to: x - 1, center: peakX, peak });
      }
      start = -1;
      peak = 0;
      peakX = -1;
    }
  }
  const fmt = (x: number) => ((x - xmin) / (xmax - xmin)).toFixed(3);
  const span = xmax - xmin;
  if (!runs.length) {
    return (
      `\n\n[自动像素核对] ${sa.name} RGB(${sa.rgb.r},${sa.rgb.g},${sa.rgb.b}) 在整个横轴上都低于 ` +
      `${sb.name} RGB(${sb.rgb.r},${sb.rgb.g},${sb.rgb.b})（按曲线像素位置比较，忽略图例）。`
    );
  }
  const segs = runs.map((r) => `t≈${fmt(r.center)}（区间 ${fmt(r.from)}–${fmt(r.to)}）`).join("、");
  return (
    `\n\n[自动像素核对] 直接按两条曲线的彩色像素坐标比较（y 越靠上数值越高，已忽略图例）：` +
    `${sa.name} RGB(${sa.rgb.r},${sa.rgb.g},${sa.rgb.b}) 高于 ${sb.name} RGB(${sb.rgb.r},${sb.rgb.g},${sb.rgb.b}) 的位置在 ${segs}。` +
    `其中 t 是横向归一化位置：曲线最左端数据点 t=0，最右端数据点 t=1；若横轴是 1..N 的等距刻度，第 k 个点对应 t=(k-1)/(N-1)。` +
    `视觉读数与这段像素核对冲突时，以像素核对为准（尤其数值接近、曲线刚交叉的位置）。`
  );
}