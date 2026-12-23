// emoji PNG → 像素画关卡 的转换核心。生成脚本和以后的 500 关生成器共用。
import fs from 'node:fs';
import { PNG } from 'pngjs';

// ------------------------------------------------------------ 颜色工具（OKLab，感知上更均匀）
export function hexToRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}
export function rgbToHex([r, g, b]) {
  return '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');
}
const toLin = (c) => { c /= 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
const fromLin = (c) => 255 * (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
export function rgbToLab([r, g, b]) {
  r = toLin(r); g = toLin(g); b = toLin(b);
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
}
export function labToRgb([L, a, b]) {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [fromLin(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    fromLin(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    fromLin(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)];
}
export const labDist = (p, q) => Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]);

export function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => { s ^= s << 13; s >>>= 0; s ^= s >> 17; s ^= s << 5; s >>>= 0; return s / 4294967296; };
}
export function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

// ------------------------------------------------------------ 第 1 步：读图 + 面积平均缩小
export function loadPng(file) {
  return PNG.sync.read(fs.readFileSync(file));
}
/** 返回 size×size 的 {lab, rgb, alpha}，alpha 是覆盖率 0..1 */
export function downsample(png, size) {
  const { width: sw, height: sh, data } = png;
  const out = [];
  for (let ty = 0; ty < size; ty++) {
    for (let tx = 0; tx < size; tx++) {
      const x0 = (tx * sw) / size, x1 = ((tx + 1) * sw) / size;
      const y0 = (ty * sh) / size, y1 = ((ty + 1) * sh) / size;
      let wsum = 0, asum = 0, r = 0, g = 0, b = 0;
      for (let sy = Math.floor(y0); sy < Math.ceil(y1); sy++) {
        const wy = Math.min(y1, sy + 1) - Math.max(y0, sy);
        for (let sx = Math.floor(x0); sx < Math.ceil(x1); sx++) {
          const wx = Math.min(x1, sx + 1) - Math.max(x0, sx);
          const w = wx * wy;
          const k = (sy * sw + sx) * 4;
          const a = data[k + 3] / 255;
          wsum += w; asum += a * w;
          r += toLin(data[k]) * a * w; g += toLin(data[k + 1]) * a * w; b += toLin(data[k + 2]) * a * w;
        }
      }
      const alpha = asum / wsum;
      const rgb = asum > 0 ? [fromLin(r / asum), fromLin(g / asum), fromLin(b / asum)] : [0, 0, 0];
      out.push({ alpha, rgb, lab: rgbToLab(rgb) });
    }
  }
  return out;
}

// ------------------------------------------------------------ 第 2 步：压成 K 种颜色（k-means）+ 合并太像/太少的颜色
export function quantize(pixels, { maxColors = 7, mergeDist = 0.075, minShare = 0.015, seed = 1 } = {}) {
  const all = [];
  pixels.forEach((p, i) => { if (p.alpha >= 0.5) all.push(i); });
  // 找颜色时抽样就够准了，最后再给每个像素定颜色
  const every = Math.max(1, Math.floor(all.length / 900));
  const pts = all.filter((_, k) => k % every === 0);
  const labels = new Int16Array(pixels.length).fill(-1);
  if (pts.length === 0) return { labels, centers: [] };
  const rand = rng(seed);
  // k-means++ 初始化
  let centers = [pixels[pts[Math.floor(rand() * pts.length)]].lab.slice()];
  while (centers.length < Math.min(maxColors + 3, pts.length)) {
    const d2 = pts.map((i) => Math.min(...centers.map((c) => labDist(c, pixels[i].lab) ** 2)));
    const total = d2.reduce((a, b) => a + b, 0);
    if (total < 1e-9) break;
    let r = rand() * total, pick = 0;
    for (; pick < d2.length - 1 && r > d2[pick]; pick++) r -= d2[pick];
    centers.push(pixels[pts[pick]].lab.slice());
  }
  const assign = (list = pts) => {
    for (const i of list) {
      let best = 0, bd = Infinity;
      centers.forEach((c, k) => { const d = labDist(c, pixels[i].lab); if (d < bd) { bd = d; best = k; } });
      labels[i] = best;
    }
  };
  const recenter = () => {
    const sums = centers.map(() => [0, 0, 0, 0]);
    for (const i of pts) { const s = sums[labels[i]]; const l = pixels[i].lab; s[0] += l[0]; s[1] += l[1]; s[2] += l[2]; s[3]++; }
    centers = sums.map((s, k) => (s[3] ? [s[0] / s[3], s[1] / s[3], s[2] / s[3]] : centers[k]));
    return sums.map((s) => s[3]);
  };
  for (let it = 0; it < 12; it++) { assign(); recenter(); }

  // 合并：太像的颜色合并；占比太少的颜色并入最近的；超过 maxColors 时合并最近的一对
  for (let guard = 0; guard < 40; guard++) {
    assign();
    const counts = recenter();
    let alive = centers.map((_, k) => k).filter((k) => counts[k] > 0);
    let drop = -1;
    const small = alive.filter((k) => counts[k] < Math.max(3, minShare * pts.length));
    if (small.length) drop = small.sort((a, b) => counts[a] - counts[b])[0];
    if (drop < 0) {
      let bp = null, bd = Infinity;
      for (let a = 0; a < alive.length; a++) for (let b = a + 1; b < alive.length; b++) {
        const d = labDist(centers[alive[a]], centers[alive[b]]);
        if (d < bd) { bd = d; bp = [alive[a], alive[b]]; }
      }
      if (bp && (bd < mergeDist || alive.length > maxColors)) drop = counts[bp[0]] < counts[bp[1]] ? bp[0] : bp[1];
    }
    if (drop < 0) {
      centers = alive.map((k) => centers[k]);
      break;
    }
    centers = alive.filter((k) => k !== drop).map((k) => centers[k]);
  }
  assign();
  recenter();
  assign(all);
  return { labels, centers };
}

// ------------------------------------------------------------ 第 3 步：清理零散杂点
export function cleanup(labels, size) {
  const at = (x, y) => (x < 0 || y < 0 || x >= size || y >= size ? -1 : labels[y * size + x]);
  for (let pass = 0; pass < 2; pass++) {
    const next = labels.slice();
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
      const c = at(x, y);
      const n4 = [at(x - 1, y), at(x + 1, y), at(x, y - 1), at(x, y + 1)];
      const n8 = [...n4, at(x - 1, y - 1), at(x + 1, y - 1), at(x - 1, y + 1), at(x + 1, y + 1)];
      const tally = new Map();
      for (const v of n8) tally.set(v, (tally.get(v) || 0) + 1);
      let maj = -2, mc = 0;
      for (const [v, n] of tally) if (n > mc) { mc = n; maj = v; }
      const same4 = n4.filter((v) => v === c).length;
      // 孤立像素（四邻没有同色）且周围有明显多数 → 换成多数色（包括变透明 / 补洞）
      if (same4 === 0 && mc >= 5 && maj !== c) next[y * size + x] = maj;
    }
    labels.set(next);
  }
  return labels;
}

/** 一张 emoji → { size, palette: hex[], grid: Int16Array(-1 = 透明) } */
export function pixelizeEmoji(file, size, opts = {}) {
  const png = loadPng(file);
  // 先在大一倍的图上分好颜色，再让每一格里占得最多的颜色当这一格的颜色。
  // 直接缩小会把相邻两种颜色搅成灰扑扑的中间色，边缘发脏。
  const fine = size * 2;
  const px = downsample(png, fine);
  const { labels: small, centers } = quantize(px, opts);
  const labels = new Int16Array(size * size).fill(-1);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const votes = new Array(centers.length).fill(0);
    let solid = 0;
    for (let dy = 0; dy < 2; dy++) for (let dx = 0; dx < 2; dx++) {
      const v = small[(y * 2 + dy) * fine + x * 2 + dx];
      if (v < 0) continue;
      solid++;
      votes[v] += centers[v][0] < 0.45 ? 1.4 : 1; // 深色细线（眼睛、轮廓）多算一点，免得被吃掉
    }
    if (solid >= 2) labels[y * size + x] = votes.indexOf(Math.max(...votes));
  }
  cleanup(labels, size);
  // 去掉清理后已经没有像素的颜色，重新编号
  const used = [...new Set(labels)].filter((v) => v >= 0).sort((a, b) => a - b);
  const remap = new Map(used.map((v, k) => [v, k]));
  const grid = Int16Array.from(labels, (v) => (v < 0 ? -1 : remap.get(v)));
  const palette = used.map((k) => rgbToHex(labToRgb(centers[k])));
  return { size, palette, grid };
}

// ------------------------------------------------------------ 第 4 步：加背景，拼成画板
const BG_COLORS = ['#5ec8e8', '#8fd3f4', '#a6e3a1', '#7cc66b', '#ffd166', '#f7a8c4', '#c3b1e1', '#ffb38a',
  '#9ad0c2', '#f4e3b2', '#6c8ebf', '#e9edf2', '#8a5a3b', '#b5835a', '#4f9d69', '#ef8a62', '#2f4858', '#ffffff'];
export const BG_STYLES = ['solid', 'ground', 'bands', 'stripes', 'checker', 'clouds', 'patches', 'rings'];

function pickBgColors(emojiPalette, n, rand) {
  const used = emojiPalette.map((h) => rgbToLab(hexToRgb(h)));
  const order = BG_COLORS.slice().sort(() => rand() - 0.5);
  const out = [];
  for (const minD of [0.16, 0.12, 0.09, 0.06]) {
    for (const h of order) {
      if (out.length >= n || out.includes(h)) continue;
      const lab = rgbToLab(hexToRgb(h));
      if ([...used, ...out.map((o) => rgbToLab(hexToRgb(o)))].every((u) => labDist(u, lab) >= minD)) out.push(h);
    }
    if (out.length >= n) break;
  }
  return out;
}

/** 背景要几种颜色：solid 固定 1 种，ground 至少 3 种（两层地面 + 天空），其他按 nBg（默认 2） */
export function bgColorCount(style, nBg = 2) {
  return style === 'solid' ? 1 : style === 'ground' ? Math.max(4, nBg) : Math.max(2, nBg);
}

/**
 * 把像素化的 emoji 放到 W×H 的画板上，背景也是要拆的方块。
 * 背景用 nBg 种颜色拼成图案（solid 除外），避免一种颜色占满外圈。
 * 返回 { w, h, palette, cells(Int16Array，行 0 = 图片最上面一行), bgStyle }
 */
export function composeLevel(art, { w, h, style = 'solid', mirror = false, seed = 1, nBg = 2 }) {
  const rand = rng(seed);
  const n = bgColorCount(style, nBg);
  const bg = pickBgColors(art.palette, n, rand);
  const palette = [...art.palette, ...bg];
  const B = art.palette.length; // 背景色的起始编号
  const N = Math.max(1, bg.length);
  const cells = new Int16Array(w * h);
  const groundRows = style === 'ground' ? Math.max(2, Math.round(h / 8)) : 0;
  // 不规则色块（voronoi）：种子点大约每 30 格一个，相邻种子尽量不同色
  const seeds = [];
  const nSeeds = Math.max(6, Math.round((w * h) / 30));
  for (let k = 0; k < nSeeds; k++) seeds.push([rand() * w, rand() * h, k % N]);
  for (let k = seeds.length - 1; k > 0; k--) { const j = Math.floor(rand() * (k + 1)); const t = seeds[k][2]; seeds[k][2] = seeds[j][2]; seeds[j][2] = t; }
  const patch = (x, y, colors) => {
    let best = 0, bd = Infinity;
    for (let k = 0; k < seeds.length; k++) { const d = (x - seeds[k][0]) ** 2 + (y - seeds[k][1]) ** 2; if (d < bd) { bd = d; best = k; } }
    return seeds[best][2] % colors;
  };
  const cloudSeeds = Array.from({ length: 4 + Math.round((w * h) / 200) }, () => [rand() * w, rand() * (h - groundRows), 1.8 + rand() * 2.5, Math.floor(rand() * 64)]);
  const phase = rand() * 6.28, period = 6 + rand() * 6;
  const band = 2 + Math.floor(rand() * 2);
  const cx = (w - 1) / 2, cy = (h - 1) / 2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let k = 0;
    switch (style) {
      case 'ground': {
        // 草地一行 + 泥土 + 天空（剩下的颜色拼大色块）
        const gTop = h - groundRows;
        // 颜色够多（≥5）时泥土也拆成两种；天空至少两种
        const soil = N >= 5 ? 2 : 1;
        k = y === gTop ? 0 : y > gTop ? 1 + patch(x, y, soil) : 1 + soil + patch(x, y, Math.max(1, N - 1 - soil));
        break;
      }
      case 'bands': k = Math.floor((y + 1.5 * Math.sin(x / period * 6.28 + phase)) / band + 100) % N; break;
      case 'stripes': k = Math.floor((x + y) / band) % N; break;
      case 'checker': k = (Math.floor(x / (band + 1)) + 2 * Math.floor(y / (band + 1))) % N; break;
      case 'clouds': {
        // 天空（前 N-1 种颜色拼大色块）+ 云（最后一种颜色）
        const cloud = cloudSeeds.some(([ex, ey, r]) => ((x - ex) / 1.8) ** 2 + (y - ey) ** 2 < r * r);
        k = cloud ? N - 1 : patch(x, y, Math.max(1, N - 1));
        break;
      }
      case 'patches': k = patch(x, y, N); break;
      case 'rings': {
        // 方环，但每一圈的四条边颜色错开，外圈不会是一整圈同色
        const dx = x - cx, dy = y - cy;
        const side = Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 1 : 3) : dy > 0 ? 2 : 0;
        k = (Math.floor(Math.max(Math.abs(dx), Math.abs(dy)) / band) + side) % N;
        break;
      }
      default: k = 0;
    }
    cells[y * w + x] = Math.min(B + k, palette.length - 1);
  }
  // emoji 横向居中；有地面时站在地面上，否则垂直居中
  const ox = Math.floor((w - art.size) / 2);
  const oy = style === 'ground' ? h - groundRows - art.size + Math.round(art.size * 0.06) : Math.floor((h - art.size) / 2);
  for (let y = 0; y < art.size; y++) for (let x = 0; x < art.size; x++) {
    const v = art.grid[y * art.size + (mirror ? art.size - 1 - x : x)];
    const X = ox + x, Y = oy + y;
    if (v >= 0 && X >= 0 && Y >= 0 && X < w && Y < h) cells[Y * w + X] = v;
  }
  // 去掉没用到的颜色
  const used = [...new Set(cells)].sort((a, b) => a - b);
  const remap = new Map(used.map((v, k) => [v, k]));
  return { w, h, palette: used.map((k) => palette[k]), cells: Int16Array.from(cells, (v) => remap.get(v)), bgStyle: style };
}

// ------------------------------------------------------------ 第 5 步：分析（和游戏规则一致：只从底边进入）
/** 每格的"埋深"：从底边进来，要先挖掉多少块【别的颜色】才能碰到它（同色格子不计数）。每种颜色一次 0-1 BFS。 */
export function burial(level) {
  const { w, h, cells, palette } = level;
  const out = new Int16Array(w * h);
  const dist = new Int32Array(w * h);
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (let c = 0; c < palette.length; c++) {
    dist.fill(1 << 30);
    const dq = new Int32Array(w * h * 4);
    let head = w * h * 2, tail = head;
    for (let x = 0; x < w; x++) {
      const i = (h - 1) * w + x, d = cells[i] === c ? 0 : 1;
      if (d < dist[i]) { dist[i] = d; if (d === 0) dq[--head] = i; else dq[tail++] = i; }
    }
    while (head < tail) {
      const i = dq[head++], x = i % w, y = (i / w) | 0;
      for (const [dx, dy] of dirs) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const j = Y * w + X, step = cells[j] === c ? 0 : 1;
        if (dist[i] + step < dist[j]) { dist[j] = dist[i] + step; if (step === 0) dq[--head] = j; else dq[tail++] = j; }
      }
    }
    for (let i = 0; i < w * h; i++) if (cells[i] === c) out[i] = dist[i];
  }
  return out;
}

/** 每种颜色的数量拆成牌，每张最多 maxTile 块 */
export function splitTiles(count, maxTile) {
  const tiles = [];
  let left = count;
  while (left > 0) { const t = Math.min(maxTile, left); tiles.push(t); left -= t; }
  return tiles;
}

export function analyze(level, maxTile = 40) {
  const { palette, cells } = level;
  const bur = burial(level);
  const colors = palette.map((hex, k) => {
    let count = 0, blockers = Infinity;
    cells.forEach((v, i) => { if (v === k) { count++; blockers = Math.min(blockers, bur[i]); } });
    return { hex, count, blockers, tiles: splitTiles(count, maxTile) };
  });
  return { colors, tileCount: colors.reduce((a, c) => a + c.tiles.length, 0) };
}
