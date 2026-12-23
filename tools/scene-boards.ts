// 画板组装：一张大图案（有明暗、深色描边）+ 多色渐变的场景背景。
// 相邻的颜色之间用棋盘格过渡，一关 11~15 种颜色：看起来像一幅画，同一种颜色也散在好几处、不能一口气拆完。
// 没有外圈花边、没有石墙，画板一律是铺满的正方形。
import { hexToRgb, labDist, labToRgb, rgbToHex, rgbToLab, rng } from './pixelize.mjs';
import type { Art } from './pixelize.mjs';

type Lab = [number, number, number];
const lab = (hex: string) => rgbToLab(hexToRgb(hex)) as Lab;
const hexOf = (p: Lab) => rgbToHex(labToRgb(p));

export function minimumColorDistance(palette: string[]): number {
  const labs = palette.map(lab);
  let closest = Infinity;
  for (let i = 0; i < labs.length; i++) for (let j = i + 1; j < labs.length; j++) closest = Math.min(closest, labDist(labs[i], labs[j]));
  return closest;
}

export const SCENE_STYLES = ['glow', 'sunset', 'meadow', 'waves', 'aurora', 'bokeh'] as const;
export type SceneStyle = (typeof SCENE_STYLES)[number];

export interface Scene { w: number; h: number; palette: string[]; cells: Int16Array }
interface SceneOptions { board: number; style: SceneStyle; mirror: boolean; seed: number; maxColors: number }

/** 背景色组：一串从亮到暗、相邻两种能自然过渡的颜色；ground = 地面的亮、暗两色 */
interface Theme { ramp: string[]; ground: [string, string] }
const THEMES: Theme[] = [
  { ramp: ['#fff0a0', '#ffc53d', '#ff8a3c', '#f2588c', '#a855d8'], ground: ['#7a4fd0', '#4b2f9e'] }, // 日落
  { ramp: ['#e9fbff', '#a5ecf7', '#4cc3f5', '#3f86ec', '#5a55d6'], ground: ['#7fd957', '#3da35a'] }, // 晴空
  { ramp: ['#ffe58a', '#ffc53d', '#9deef0', '#c9b6ff', '#d583f5'], ground: ['#4fa3f7', '#4a55d0'] }, // 糖果
  { ramp: ['#fff6cf', '#ffd0c2', '#ff9ec4', '#d98af0', '#8d7bf0'], ground: ['#5cc8ea', '#3a83d9'] }, // 樱花
  { ramp: ['#f3ffc4', '#c4ef7c', '#66d48a', '#2bb5a8', '#2b7fc0'], ground: ['#ffb648', '#d9722e'] }, // 雨林
  { ramp: ['#d6f6ff', '#c5c8ff', '#a08cf5', '#6f5ce0', '#43389f'], ground: ['#f277c6', '#b23fa0'] }, // 夜空
  { ramp: ['#fffbe0', '#ffe07a', '#b5e86b', '#5fd0b5', '#48a5ec'], ground: ['#f58b4c', '#c4513c'] }, // 春天
  { ramp: ['#ffe3cf', '#ffb38a', '#f77a6b', '#c94f8e', '#6b3fa3'], ground: ['#36b3b8', '#20728f'] }, // 珊瑚
];

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
/** 4×4 有序抖动：t 在 0.5 附近时是规整的棋盘格，和手画的像素画一样 */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16);
const dither = (x: number, y: number, t: number) => t > 0.5 + (BAYER[(y & 3) * 4 + (x & 3)] - 0.5) * 0.8;

/** 平滑噪声：几个随机方向的正弦叠起来 */
function noise(rand: () => number, scale: number): (x: number, y: number) => number {
  const waves = Array.from({ length: 4 }, () => { const a = rand() * 6.28, f = (0.7 + rand() * 0.9) / scale; return [Math.cos(a) * f, Math.sin(a) * f, rand() * 6.28]; });
  return (x, y) => waves.reduce((s, [fx, fy, p]) => s + Math.sin((x * fx + y * fy) * 6.28 + p), 0) / 4;
}

/** 每格到"不属于自己那一片"的最近距离（欧氏，暴力找到 limit 为止） */
function depth(same: (x: number, y: number, X: number, Y: number) => boolean, w: number, limit: number): Float64Array {
  const out = new Float64Array(w * w);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    let best = limit;
    for (let dy = -limit; dy <= limit; dy++) for (let dx = -limit; dx <= limit; dx++) {
      const d = Math.hypot(dx, dy);
      if (d < best && !same(x, y, x + dx, y + dy)) best = d;
    }
    out[y * w + x] = best;
  }
  return out;
}

/** artAt(size) 返回按这个边长像素化的图。 */
export function composeScene(artAt: (size: number) => Art, { board: w, style, mirror, seed, maxColors }: SceneOptions): Scene {
  const rand = rng(seed ^ 0x27d4eb2f);
  const art = artAt(Math.round(w * (0.88 + 0.06 * rand())));
  const span = art.size;
  const base = art.palette.map(lab);

  // ---------------- 图案放在哪
  const src = (x: number, y: number) => (x >= 0 && y >= 0 && x < span && y < span ? art.grid[y * span + (mirror ? span - 1 - x : x)] : -1);
  let top = span, bottom = -1, left = span, right = -1;
  for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) if (src(x, y) >= 0) { top = Math.min(top, y); bottom = Math.max(bottom, y); left = Math.min(left, x); right = Math.max(right, x); }
  const ox = Math.round((w - (right - left + 1)) / 2) - left;
  const oy = style === 'meadow' || style === 'sunset' ? Math.min(w - 3 - bottom, Math.round((w - (bottom - top + 1)) * 0.65) - top) : Math.round((w - (bottom - top + 1)) / 2) - top;
  const at = (x: number, y: number) => (x < 0 || y < 0 || x >= w || y >= w ? -1 : src(x - ox, y - oy));

  // ---------------- 背景色组：和图案主要颜色离得最远的几组里挑一组
  const share = new Array(base.length).fill(0);
  for (const v of art.grid) if (v >= 0) share[v]++;
  const total = share.reduce((a, b) => a + b, 0);
  const theme = THEMES.map((t) => ({ t, clash: base.reduce((s, p, k) => s + (share[k] / total) * t.ramp.reduce((m, h) => m + clamp(0.22 - labDist(p, lab(h)), 0, 0.22), 0), 0) + rand() * 0.07 }))
    .sort((a, b) => a.clash - b.clash)[0].t;
  const ramp = theme.ramp.map(lab), ground = theme.ground.map(lab);
  const n = ramp.length;

  const want: Lab[] = new Array(w * w);
  const mix = (list: Lab[], f: number, x: number, y: number): Lab => {
    const v = clamp(f, 0, list.length - 1 - 1e-6), k = Math.floor(v);
    return dither(x, y, v - k) ? list[k + 1] : list[k];
  };
  const c = (w - 1) / 2;
  const nz = noise(rand, w * 0.9), fine = noise(rand, w * 0.3);
  const gx = w * (0.25 + 0.5 * rand()), gy = w * (0.15 + 0.25 * rand()); // 光源
  const flip = rand() < 0.5 ? 1 : -1;
  const horizon = w * (0.74 + 0.08 * rand());
  const discs = Array.from({ length: 9 }, () => [rand() * w, rand() * w, w * (0.06 + rand() * 0.1), Math.floor(rand() * n)]);
  const puffs = Array.from({ length: 4 }, (_, k) => [(k % 2 ? 0.72 + 0.25 * rand() : 0.28 * rand()) * w, (0.06 + 0.45 * rand()) * w, w * (0.07 + rand() * 0.05)]);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const wob = nz(x, y) * 0.55 + fine(x, y) * 0.3;
    const hill = horizon + Math.sin((x / w) * 5 + gx) * w * 0.035;
    let p: Lab;
    switch (style) {
      case 'sunset': {
        const sun = Math.hypot(x - c, y - horizon * 0.72) / w;
        p = sun < 0.2 ? ramp[0] : mix(ramp, (1 - y / horizon) * 3.2 + sun * 1.6 + wob, x, y);
        break;
      }
      case 'meadow': {
        const cloud = puffs.some(([px, py, r]) => y <= py + r * 0.5 && [[0, 0, 1], [-1.1, 0.25, 0.7], [1.1, 0.2, 0.75]].some(([dx, dy, k]) => (x - px - dx * r) ** 2 + (y - py - dy * r) ** 2 <= (r * k) ** 2));
        p = cloud ? ramp[0] : mix(ramp, (1 - y / horizon) * (n - 1.6) + 0.8 + wob * 0.8, x, y);
        break;
      }
      case 'waves': p = mix(ramp, (Math.sin((y / w) * 9 + Math.sin((x / w) * 6 * flip + gx) * 1.3) * 0.5 + 0.5) * 1.8 + (y / w) * (n - 2.4) + wob * 0.4, x, y); break;
      case 'aurora': p = mix(ramp, ((x * flip + (flip < 0 ? w : 0)) / w * 0.62 + (y / w) * 0.38) * (n - 1) + wob * 1.5, x, y); break;
      case 'bokeh': {
        const hit = discs.find(([dx, dy, r]) => Math.hypot(x - dx, y - dy) < r);
        const f = (Math.hypot(x - gx, y - gy) / w) * (n - 0.4) + wob * 0.8;
        p = hit ? mix(ramp, clamp(f + (hit[3] % 2 ? 1.2 : -1.2), 0, n - 1), x, y) : mix(ramp, f, x, y);
        break;
      }
      default: p = mix(ramp, (Math.hypot(x - gx, y - gy) / w) * (n - 0.2) + wob, x, y); // glow：从光源向外一圈圈变色
    }
    if ((style === 'meadow' || style === 'sunset') && y >= hill) p = mix(ground, (y - hill) / (w - hill) * 1.1 + wob * 0.35, x, y);
    want[y * w + x] = p;
  }

  // ---------------- 图案的明暗：整体鼓起来 + 每片颜色自己也微微鼓起来，光从左上来
  const R = Math.round(w * 0.24);
  const whole = depth((_x, _y, X, Y) => at(X, Y) >= 0, w, R);
  const part = depth((x, y, X, Y) => at(X, Y) === at(x, y), w, 5);
  let H = Float64Array.from(whole, (d, i) => Math.sqrt(1 - (1 - d / R) ** 2) * R * 0.8 + Math.sqrt(1 - (1 - part[i] / 5) ** 2) * 1.5);
  for (let pass = 0; pass < 3; pass++) {
    const next = H.slice();
    for (let y = 1; y < w - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      next[i] = (H[i] * 2 + H[i - 1] + H[i + 1] + H[i - w] + H[i + w]) / 6;
    }
    H = next;
  }
  // 明暗两档颜色：暗部往紫蓝偏，亮部往暖黄偏
  const chromaOf = (p: Lab) => Math.hypot(p[1], p[2]);
  const darker = (p: Lab): Lab => (p[0] > 0.9 && chromaOf(p) < 0.05 ? [0.82, 0.025, -0.065] : [Math.max(0.24, p[0] - 0.15), p[1] * 1.12 + 0.03, p[2] * 1.05 - 0.03]);
  const lighter = (p: Lab): Lab => (p[0] < 0.4 ? [p[0] + 0.15, p[1] + 0.01, p[2] - 0.045] : [Math.min(0.97, p[0] + 0.11), p[1] * 0.85, p[2] + 0.03]);
  const rimOn = rand() < 0.5;
  const rim = [...ramp, ...ground].filter((p) => p[0] > 0.55).map((p) => ({ p, d: Math.min(...base.map((q) => labDist(p, q))) })).sort((a, b) => b.d - a.d)[0].p;
  const tones = base.map((p) => [darker(p), p, lighter(p)] as Lab[]);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const v = at(x, y);
    if (v < 0) continue;
    const i = y * w + x;
    const hx = (H[y * w + Math.min(w - 1, x + 1)] - H[y * w + Math.max(0, x - 1)]) / 2, hy = (H[Math.min(w - 1, y + 1) * w + x] - H[Math.max(0, y - 1) * w + x]) / 2;
    const light = (hx * 0.6 + hy * 0.8) / Math.sqrt(1 + hx * hx + hy * hy); // 朝左上的面 > 0
    want[i] = mix(tones[v], 1 + clamp(light * 2 + 0.04, -1, 0.999), x, y);
    // 背光一侧的边缘映着背景的颜色
    if (rimOn && light < -0.3 && whole[i] < 1.5 && at(x - 3, y - 3) >= 0 && share[v] > total * 0.12) want[i] = rim;
  }

  // ---------------- 描边：图案外面一圈深色
  let main = 0;
  base.forEach((p, k) => { if (share[k] * chromaOf(p) > share[main] * chromaOf(base[main])) main = k; });
  const [, ma, mb] = base[main], mc = Math.hypot(ma, mb) || 1, k0 = Math.min(mc, 0.09) / mc;
  const outline: Lab = [0.32, ma * k0 * 0.8 + 0.01, mb * k0 * 0.8 - 0.03];
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    if (at(x, y) < 0 && [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => at(x + dx, y + dy) >= 0)) want[y * w + x] = outline;
  }

  return reduce(want, w, maxColors);
}

export const MIN_DIST = 0.08; // 两种颜色至少差这么多（OKLab），牌上才分得清

/** 合并太像的、太少的颜色，直到都分得清且不超过 maxColors 种 */
function reduce(want: Lab[], w: number, maxColors: number): Scene {
  const index = new Map<string, number>();
  const colors: { p: Lab; n: number }[] = [];
  const cells = Int16Array.from(want, (p) => {
    const hex = hexOf(p);
    let k = index.get(hex);
    if (k === undefined) { k = colors.length; index.set(hex, k); colors.push({ p: lab(hex), n: 0 }); }
    colors[k].n++;
    return k;
  });
  const to = colors.map((_, k) => k);
  let alive = colors.map((_, k) => k);
  const small = w * w * 0.018, tiny = w * w * 0.005;
  for (;;) {
    let bestA = -1, bestB = -1, bestCost = Infinity;
    for (const a of alive) for (const b of alive) {
      if (a === b || colors[a].n > colors[b].n) continue; // a 并进 b
      const d = labDist(colors[a].p, colors[b].p);
      const must = d < MIN_DIST ? 0 : colors[a].n < tiny || (colors[a].n < small && d < 0.16) ? 1 : alive.length > maxColors ? 2 : 9;
      if (must === 9) continue;
      const cost = must * 10 + d * (must === 2 ? Math.sqrt(colors[a].n) : 1);
      if (cost < bestCost) { bestCost = cost; bestA = a; bestB = b; }
    }
    if (bestA < 0) break;
    colors[bestB].n += colors[bestA].n;
    to.forEach((t, k) => { if (t === bestA) to[k] = bestB; });
    alive = alive.filter((k) => k !== bestA);
  }
  const order = new Map(alive.map((k, i) => [k, i]));
  return { w, h: w, palette: alive.map((k) => hexOf(colors[k].p)), cells: cells.map((k) => order.get(to[k])!) };
}
