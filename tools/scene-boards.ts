import { composeLevel, hexToRgb, labDist, labToRgb, rgbToHex, rgbToLab, rng } from './pixelize.mjs';
import type { Art, BgStyle, Composed } from './pixelize.mjs';

const SWATCHES = ['#284961', '#76c9bc', '#f7ead2', '#e8ab28', '#8d4e27', '#c43656', '#f696a9', '#65406c', '#30714f', '#a6c957'];
const PALETTES = [0, 15, 30, 60, 270, 300, 315].map((angle) => {
  const radians = angle * Math.PI / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  return SWATCHES.map((hex) => {
    const [l, a, b] = rgbToLab(hexToRgb(hex));
    return rgbToHex(labToRgb([l, a * cos - b * sin, a * sin + b * cos]));
  });
});

const STRAWBERRY = [
  '22222222222222222222222222',
  '22222222222222222222222222',
  '22222222222222222222222222',
  '22222222222222222222622222',
  '22222322222222222226362222',
  '22223332222222222222622222',
  '22222322282222222222222222',
  '22222229889292222222222222',
  '22222299989982222289222222',
  '22222227888777229889292222',
  '22222275555555722888777111',
  '11111756555565577555555711',
  '11111755565555575655565711',
  '11111756555565575556555711',
  '11111175556555717555567111',
  '11114447555557444755571111',
  '11114333755573333377741911',
  '11193333377733333333339981',
  '11983333333333333333338811',
  '18881433443344334433411811',
  '00881433443344334433411811',
  '00081444444444444444410000',
  '00001133443344334433110000',
  '00000033333333333333000000',
  '00000004444444444440000000',
  '00000000000000000000000000',
];

export function minimumColorDistance(palette: string[]): number {
  const coordinates = palette.map((hex) => rgbToLab(hexToRgb(hex)));
  let closest = Infinity;
  for (let i = 0; i < coordinates.length; i++) {
    for (let j = i + 1; j < coordinates.length; j++) closest = Math.min(closest, labDist(coordinates[i], coordinates[j]));
  }
  return closest;
}

const WALL = -2;
export type WallLayout = 'fortress' | 'double' | 'rooms' | 'comb' | 'pillars';
export const WALL_LAYOUTS: WallLayout[] = ['fortress', 'double', 'rooms', 'comb', 'pillars'];

/**
 * 把内图放进 w×w 的画板，再加墙：
 * - 外圈（内图四周 margin 宽）：用内图里也有的 3 种颜色拼图案。同一种颜色既在最外层、又在墙里面，
 *   一张牌拆完外面那部分，剩下的要等门打开才能拆，于是一直占着槽位。
 * - 墙（拆不掉、挡路）：几种布局轮换。墙上的缺口是"门"，填一种主要在墙里面的颜色。
 * 所有不是墙的格子都保证最终能从画板边缘走到（关不死）。
 */
function wallScene(inner: Composed, w: number, margin: number, layout: WallLayout, seed: number): Composed {
  const rand = rng(seed);
  const P = inner.palette.length;
  const cells = new Int16Array(w * w);
  const counts = inner.palette.map(() => 0);
  for (const color of inner.cells) counts[color]++;
  // 每种颜色离内图中心的平均距离：越小越"深"
  const depthSum = inner.palette.map(() => 0);
  const icx = (inner.w - 1) / 2;
  inner.cells.forEach((color, i) => { depthSum[color] += Math.max(Math.abs(i % inner.w - icx), Math.abs(Math.floor(i / inner.w) - icx)); });
  const used = counts.map((count, color) => ({ color, count, depth: count ? depthSum[color] / count : 0 })).filter((c) => c.count > 0);
  const deepFirst = used.slice().sort((a, b) => a.depth - b.depth);
  // 外圈三种颜色：取内图里块数适中、偏深的颜色（不是最外面的底色）
  const rim = used.filter((c) => c.count >= 20).sort((a, b) => a.depth - b.depth + (rand() - 0.5) * 3).slice(0, 3).map((c) => c.color);
  while (rim.length < 3) rim.push(deepFirst[rim.length % deepFirst.length].color);
  const rimStyle = Math.floor(rand() * 4);
  const band = 2 + Math.floor(rand() * 2);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const ix = x - margin, iy = y - margin;
    if (ix >= 0 && iy >= 0 && ix < inner.w && iy < inner.h) { cells[y * w + x] = inner.cells[iy * inner.w + ix]; continue; }
    const d = Math.min(x, y, w - 1 - x, w - 1 - y);
    const along = d === y || d === w - 1 - y ? x : y;
    let k: number;
    if (rimStyle === 0) k = Math.floor((x + y) / band) % 3; // 斜条纹
    else if (rimStyle === 1) k = (Math.floor(along / (band + 1)) + d) % 3; // 砖块
    else if (rimStyle === 2) k = (Math.floor(along / band) + Math.floor(d / 2)) % 3; // 错位格
    else k = Math.floor((along + 2 * Math.sin(d * 1.7)) / (band + 1) + 30) % 3; // 波浪
    cells[y * w + x] = rim[k];
  }

  // ---------------- 墙
  const wall = new Uint8Array(w * w);
  const gates: number[] = [];
  const lo = margin - 1, hi = w - margin; // 第一圈墙：在外圈和内图之间
  const ring = (a: number, b: number) => {
    const out: number[] = [];
    for (let x = a; x <= b; x++) out.push(a * w + x, b * w + x);
    for (let y = a + 1; y < b; y++) out.push(y * w + a, y * w + b);
    for (const i of out) wall[i] = 1;
    return out;
  };
  /** 在 a..b 这一圈的某条边上开门（宽 width），避开拐角 */
  const gateOn = (a: number, b: number, side: number, width: number) => {
    const span = b - a - 3 - width;
    const t = a + 2 + Math.floor(rand() * Math.max(1, span));
    for (let k = 0; k < width; k++) {
      const p = t + k;
      const i = side === 0 ? a * w + p : side === 1 ? p * w + b : side === 2 ? b * w + p : p * w + a;
      wall[i] = 0;
      gates.push(i);
    }
  };
  const sides = [0, 1, 2, 3].sort(() => rand() - 0.5);
  const gateWidth = () => (rand() < 0.6 ? 1 : 2);
  if (layout === 'fortress') {
    ring(lo, hi);
    const n = 2 + Math.floor(rand() * 2);
    for (let k = 0; k < n; k++) gateOn(lo, hi, sides[k], gateWidth());
  } else if (layout === 'double') {
    ring(lo, hi);
    const q = lo + Math.max(4, Math.round((hi - lo) / 4));
    ring(q, w - 1 - q);
    gateOn(lo, hi, sides[0], gateWidth());
    gateOn(lo, hi, sides[1], gateWidth());
    // 里圈的门和外圈的门错开：进了外圈还得绕半圈
    gateOn(q, w - 1 - q, sides[2], 1);
    if (rand() < 0.5) gateOn(q, w - 1 - q, sides[3], 1);
  } else if (layout === 'rooms') {
    ring(lo, hi);
    const mx = Math.round((lo + hi) / 2 + (rand() - 0.5) * (hi - lo) * 0.3);
    const my = Math.round((lo + hi) / 2 + (rand() - 0.5) * (hi - lo) * 0.3);
    for (let p = lo + 1; p < hi; p++) { wall[my * w + p] = 1; wall[p * w + mx] = 1; }
    // 外墙只开两扇门；四段隔墙各开一扇，有的房间只能从隔壁进
    gateOn(lo, hi, sides[0], gateWidth());
    gateOn(lo, hi, sides[1], gateWidth());
    const arm = (from: number, to: number, fixed: number, vertical: boolean) => {
      const p = from + 1 + Math.floor(rand() * Math.max(1, to - from - 2));
      const i = vertical ? p * w + fixed : fixed * w + p;
      wall[i] = 0;
      gates.push(i);
    };
    arm(lo, my, mx, true); arm(my, hi, mx, true); arm(lo, mx, my, false); arm(mx, hi, my, false);
  } else if (layout === 'comb') {
    ring(lo, hi);
    gateOn(lo, hi, 3, gateWidth());
    gateOn(lo, hi, 1, gateWidth());
    // 横隔板左右交替伸出，留 3~4 格的口子，里面像蛇形通道
    const bars = 2 + Math.floor(rand() * 2);
    for (let k = 1; k <= bars; k++) {
      const y = Math.round(lo + (k * (hi - lo)) / (bars + 1));
      const gap = 3 + Math.floor(rand() * 2);
      const fromLeft = (k + seed) % 2 === 0;
      for (let x = lo + 1; x < hi; x++) {
        if (fromLeft ? x < hi - gap : x > lo + gap) wall[y * w + x] = 1;
      }
    }
  } else {
    // pillars：没有整圈墙，散落的 L 形 / 短墙，把内图切成几块
    const n = 7 + Math.floor(rand() * 5);
    for (let k = 0; k < n; k++) {
      const x0 = lo + 2 + Math.floor(rand() * (hi - lo - 6)), y0 = lo + 2 + Math.floor(rand() * (hi - lo - 6));
      const len = 3 + Math.floor(rand() * 4);
      const dir = Math.floor(rand() * 4);
      for (let t = 0; t < len; t++) wall[(y0 + (dir === 1 ? t : 0)) * w + x0 + (dir === 0 ? t : 0)] = 1;
      if (dir >= 2) for (let t = 0; t < len; t++) { wall[y0 * w + x0 + t] = 1; wall[(y0 + t) * w + x0 + (dir === 2 ? 0 : len - 1)] = 1; }
    }
  }
  // 门：填一种主要在墙里面的颜色（最深的两种之一），外圈颜色除外
  const doorColor = deepFirst.find((c) => !rim.includes(c.color) && rand() < 0.6)?.color ?? deepFirst[0].color;
  for (const i of gates) cells[i] = doorColor;
  for (let i = 0; i < w * w; i++) if (wall[i]) cells[i] = WALL;
  openSealed(cells, w);

  const usedColors = [...new Set(cells)].filter((c) => c >= 0).sort((a, b) => a - b);
  const remap = new Map(usedColors.map((color, i) => [color, i]));
  return {
    w, h: w, palette: usedColors.map((color) => inner.palette[color]),
    cells: Int16Array.from(cells, (color) => (color < 0 ? color : remap.get(color)!)), bgStyle: inner.bgStyle,
  };
}

/** 被墙完全封住的区域：在挨着外面的墙上打一个口（填旁边的颜色），直到所有格子都能从边缘走到 */
function openSealed(cells: Int16Array, w: number) {
  const n = w * w;
  for (let guard = 0; guard < n; guard++) {
    const reach = new Uint8Array(n);
    const q: number[] = [];
    for (let i = 0; i < n; i++) {
      const x = i % w, y = (i / w) | 0;
      if (cells[i] !== WALL && (x === 0 || y === 0 || x === w - 1 || y === w - 1)) { reach[i] = 1; q.push(i); }
    }
    while (q.length) {
      const i = q.pop()!, x = i % w;
      for (const j of [i - w, x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i + w]) {
        if (j >= 0 && j < n && !reach[j] && cells[j] !== WALL) { reach[j] = 1; q.push(j); }
      }
    }
    // 找一块墙：一边能到、另一边到不了
    let hole = -1;
    for (let i = 0; i < n && hole < 0; i++) {
      if (cells[i] !== WALL) continue;
      const x = i % w;
      const nb = [i - w, x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i + w].filter((j) => j >= 0 && j < n && cells[j] !== WALL);
      if (nb.some((j) => reach[j]) && nb.some((j) => !reach[j])) hole = i;
    }
    if (hole < 0) return;
    const x = hole % w;
    const nb = [hole - w, x > 0 ? hole - 1 : -1, x < w - 1 ? hole + 1 : -1, hole + w].filter((j) => j >= 0 && j < n && cells[j] >= 0);
    cells[hole] = nb.length ? cells[nb[0]] : 0;
  }
}

export function strawberryBasket(): Composed {
  const cells = Int16Array.from([...STRAWBERRY.join('')], Number);
  return wallScene({ w: 26, h: 26, palette: SWATCHES, cells, bgStyle: 'bands' }, 36, 5, 'fortress', 11);
}

interface SceneOptions {
  board: number;
  style: BgStyle;
  mirror: boolean;
  seed: number;
  id: number;
}

export function composeScene(art: Art, { board, style, mirror, seed, id }: SceneOptions): Composed {
  const palette = PALETTES[id % PALETTES.length];
  const margin = 3 + (seed % 3);
  const inner = board - 2 * margin;
  const layout = WALL_LAYOUTS[(id * 7 + (seed >>> 3)) % WALL_LAYOUTS.length];
  const ground = composeLevel({ size: 1, grid: Int16Array.of(-1), palette: [] }, { w: inner, h: inner, style, seed, nBg: 4 });
  const artColors = art.palette.length;
  const source = [...art.palette, ...ground.palette];
  const cells = Int16Array.from(ground.cells, (color) => artColors + color);

  const draw = (span: number, ox: number, oy: number, flip: boolean) => {
    for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
      const srcX = Math.floor(x * art.size / span);
      const srcY = Math.floor(y * art.size / span);
      const color = art.grid[srcY * art.size + (flip ? art.size - 1 - srcX : srcX)];
      if (color >= 0) cells[(oy + y) * inner + ox + x] = color;
    }
  };
  if (id % 3 === 0) {
    const span = inner - 4;
    draw(span, 2, 2, mirror);
  } else {
    const small = Math.round(inner * 0.44);
    const main = Math.round(inner * 0.73);
    draw(small, id % 3 === 1 ? inner - small : 0, id % 3 === 1 ? 2 : inner - small - 1, !mirror);
    draw(main, id % 3 === 1 ? 0 : inner - main, id % 3 === 1 ? inner - main : 0, mirror);
  }

  const frequencies = Array<number>(source.length).fill(0);
  for (const color of cells) frequencies[color]++;
  const byUse = [...new Set(cells)].sort((a, b) => frequencies[b] - frequencies[a]);
  const remap = new Map<number, number>();
  const available = palette.map((hex, index) => ({ index, lab: rgbToLab(hexToRgb(hex)) }));
  for (const color of byUse) {
    const lab = rgbToLab(hexToRgb(source[color]));
    available.sort((a, b) => labDist(a.lab, lab) - labDist(b.lab, lab));
    remap.set(color, available.shift()!.index);
  }
  return wallScene({ w: inner, h: inner, palette, cells: Int16Array.from(cells, (color) => remap.get(color)!), bgStyle: style }, board, margin, layout, seed);
}
