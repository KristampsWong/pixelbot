// 画板组装：主体图案 + 背景 + 外圈 + 墙和门 + 画板外形。
// 每关的"变体"（墙型 / 画板外形 / 外圈 / 封住的边）由 gen-levels.ts 统一规划，保证相邻两关不重复。
import { hexToRgb, labDist, labToRgb, rgbToHex, rgbToLab, rng } from './pixelize.mjs';
import type { Art, BgStyle, Composed } from './pixelize.mjs';

const SWATCHES = ['#284961', '#76c9bc', '#f7ead2', '#e8ab28', '#8d4e27', '#c43656', '#f696a9', '#65406c', '#30714f', '#a6c957'];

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
const EMPTY = -1;

export type WallLayout = 'none' | 'fortress' | 'double' | 'rooms' | 'comb' | 'pillars' | 'contour' | 'open';
export const WALL_LAYOUTS: WallLayout[] = ['fortress', 'double', 'rooms', 'comb', 'pillars', 'contour', 'open'];
export type BoardShape = 'square' | 'rounded' | 'circle' | 'octagon' | 'cross' | 'heart' | 'diamond';
export const BOARD_SHAPES: BoardShape[] = ['square', 'rounded', 'circle', 'octagon', 'cross', 'heart', 'diamond'];
export type RimMode = 'full' | 'partial' | 'none';
export const RIM_MODES: RimMode[] = ['full', 'partial', 'none'];

/**
 * 一关的画板变体。
 * - layout：墙型。none 没有墙；fortress 一圈墙；double 内外两圈、门错开；rooms 一圈 + 十字隔成四间；comb 一圈 + 蛇形隔板；
 *   pillars 散落短墙；contour 沿着图案轮廓的墙；open 断开的弧形墙（U / L 形，有的方向敞开）。
 * - shape：画板外形。形状外面的格子一开始就是空的。
 * - rim：外圈图案。full 一整圈；partial 只有一到三条边；none 没有外圈，背景直接铺到边。
 * - seal：被整条墙封住的画板边（位掩码：1 上 2 右 4 下 8 左），机器人不能从这些边进。只用于方形画板。
 */
export interface Variant { layout: WallLayout; shape: BoardShape; rim: RimMode; seal: number }

/** 组装好、换成色板之后的画面（还没加外圈、墙、外形） */
interface Picture {
  w: number;
  palette: string[];
  cells: Int16Array; // w*w，palette 下标
  art: Uint8Array; // 1 = emoji 本体（不是背景）
  bgStyle: BgStyle;
  /** 外圈用的颜色（palette 下标）；不给就从画面里挑 */
  rim?: number[];
}

/** 外圈每条边的宽度（上、右、下、左），0 = 这条边没有外圈 */
function rimWidths(variant: Variant, rand: () => number): number[] {
  if (variant.rim === 'none') return [0, 0, 0, 0];
  const width = 2 + Math.floor(rand() * 4); // 2..5
  if (variant.rim === 'full') return [width, width, width, width];
  const sides = [0, 1, 2, 3].sort(() => rand() - 0.5).slice(0, 1 + Math.floor(rand() * 3));
  return [0, 1, 2, 3].map((k) => (sides.includes(k) ? width + Math.floor(rand() * 2) : 0));
}

/** 画板外形：true = 在画板里 */
function shapeMask(shape: BoardShape, w: number): Uint8Array {
  const mask = new Uint8Array(w * w);
  const c = (w - 1) / 2, R = w / 2;
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const dx = (x - c) / R, dy = (y - c) / R;
    let inside = true;
    switch (shape) {
      case 'rounded': inside = dx ** 4 + dy ** 4 <= 1; break;
      case 'circle': inside = dx * dx + dy * dy <= 1.02; break;
      case 'octagon': inside = Math.abs(dx) + Math.abs(dy) <= 1.45; break;
      case 'cross': inside = !(Math.abs(dx) > 0.5 && Math.abs(dy) > 0.5); break;
      case 'diamond': inside = Math.abs(dx) + Math.abs(dy) <= 1.2; break;
      case 'heart': {
        const u = dx * 1.18, v = -dy * 1.18 + 0.22;
        inside = (u * u + v * v - 1) ** 3 - u * u * v ** 3 <= 0;
        break;
      }
      default: inside = true;
    }
    mask[y * w + x] = inside ? 1 : 0;
  }
  return mask;
}

/** 每个画板格子离画板外面有多远（四连通步数）：最外一层 = 1。同一个值的格子连成一圈，正好能把里外隔开 */
function depthField(mask: Uint8Array, w: number): Int32Array {
  const n = w * w;
  const dist = new Int32Array(n).fill(-1);
  const q: number[] = [];
  for (let i = 0; i < n; i++) {
    if (!mask[i]) { dist[i] = 0; continue; }
    const x = i % w, y = (i / w) | 0;
    const outside = x === 0 || y === 0 || x === w - 1 || y === w - 1
      || !mask[i - 1] || !mask[i + 1] || !mask[i - w] || !mask[i + w];
    if (outside) { dist[i] = 1; q.push(i); }
  }
  for (let h = 0; h < q.length; h++) {
    const i = q[h], x = i % w;
    for (const j of [i - w, x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i + w]) {
      if (j >= 0 && j < n && dist[j] < 0) { dist[j] = dist[i] + 1; q.push(j); }
    }
  }
  return dist;
}

const neighbors4 = (i: number, w: number) => {
  const x = i % w;
  return [i - w, x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i + w].filter((j) => j >= 0 && j < w * w);
};

/** 在画面上加外圈、墙、门和画板外形，得到最终画板 */
function finishScene(pic: Picture, variant: Variant, widths: number[], seed: number): Composed {
  const { w } = pic;
  const n = w * w;
  const rand = rng(seed ^ 0x5bd1e995);
  const c = (w - 1) / 2;
  const mask = shapeMask(variant.shape, w);
  const dist = depthField(mask, w);
  const angle = (i: number) => Math.atan2(((i / w) | 0) - c, (i % w) - c);
  // 离哪条边最近（0 上 1 右 2 下 3 左），外圈按边决定宽度
  const sideOf = (i: number) => {
    const x = i % w, y = (i / w) | 0;
    const d = [y, w - 1 - x, w - 1 - y, x];
    return d.indexOf(Math.min(...d));
  };
  const band = new Uint8Array(n);
  for (let i = 0; i < n; i++) if (mask[i] && dist[i] <= widths[sideOf(i)]) band[i] = 1;

  // 颜色统计（只看外圈以内）：块数 + 平均深度
  const P = pic.palette.length;
  const count = new Array(P).fill(0), depthSum = new Array(P).fill(0);
  for (let i = 0; i < n; i++) if (mask[i] && !band[i]) { count[pic.cells[i]]++; depthSum[pic.cells[i]] += dist[i]; }
  const used = count.map((k, color) => ({ color, count: k, depth: k ? depthSum[color] / k : 0 })).filter((e) => e.count > 0);
  const deepFirst = used.slice().sort((a, b) => b.depth - a.depth);

  const cells = Int16Array.from(pic.cells);
  // ---------------- 外圈：比背景深一点的颜色 + 背景色（背景色在墙里面也有，同一种颜色分在好几层）
  if (band.some((b) => b)) {
    let rim = pic.rim;
    if (!rim) {
      rim = used.filter((e) => e.count >= 15).map((e) => ({ e, key: -e.depth + rand() * 6 }))
        .sort((a, b) => a.key - b.key).slice(0, 2).map(({ e }) => e.color);
      while (rim.length < 2) rim.push(deepFirst[rim.length % deepFirst.length].color);
    }
    const N = rim.length;
    const pattern = Math.floor(rand() * 5);
    const bw = 3 + Math.floor(rand() * 2);
    const seeds = Array.from({ length: Math.max(6, Math.round(n / 70)) }, (_, k) => [rand() * w, rand() * w, k % N]);
    const mix = Math.floor(rand() * 1000);
    for (let i = 0; i < n; i++) {
      if (!band[i]) continue;
      const x = i % w, y = (i / w) | 0;
      let k = 0;
      switch (pattern) {
        case 0: k = Math.floor((x + y) / bw); break; // 宽斜纹
        case 1: k = Math.floor(x / 4) + Math.floor(y / 2) + (Math.floor(y / 2) % 2 ? 0 : 1); break; // 砖墙
        case 2: k = Math.floor((dist[i] - 1) / 2); break; // 两格一圈
        case 3: { // 大色块
          let best = 0, bd = Infinity;
          for (let t = 0; t < seeds.length; t++) { const d = (x - seeds[t][0]) ** 2 + (y - seeds[t][1]) ** 2; if (d < bd) { bd = d; best = t; } }
          k = seeds[best][2];
          break;
        }
        default: k = (((x >> 1) * 7 + (y >> 1) * 13 + mix) % 7) === 0 ? 1 : 0; // 深色底 + 稀疏的浅色点
      }
      cells[i] = rim[((k % N) + N) % N];
    }
  }

  // ---------------- 墙
  const wall = new Uint8Array(n);
  const gates: number[] = [];
  const maxW = Math.max(...widths);
  const rd = maxW > 0 ? maxW + 1 : 2 + Math.floor(rand() * 2); // 第一圈墙的深度
  const maxD = Math.max(...dist);
  const ring = (r: number) => { for (let i = 0; i < n; i++) if (mask[i] && dist[i] === r) wall[i] = 1; };
  /** 墙不压在图案上：图案那几格留着当"门"（拆掉才能过去） */
  const clearArt = () => { for (let i = 0; i < n; i++) if (pic.art[i]) wall[i] = 0; };
  /** 能当门的墙：一边能通到外面（更浅），另一边是里面的空地 */
  const doorable = (i: number, inner: (j: number) => boolean, outer: (j: number) => boolean) => {
    const nb = neighbors4(i, w);
    return nb.some((j) => !wall[j] && outer(j)) && nb.some((j) => !wall[j] && inner(j));
  };
  const ringDoors = (r: number) => {
    const out: number[] = [];
    for (let i = 0; i < n; i++) if (wall[i] && mask[i] && dist[i] === r && doorable(i, (j) => dist[j] > r, (j) => dist[j] < r)) out.push(i);
    return out;
  };
  /** 沿角度均匀开 k 扇门（宽 1 或 2） */
  const openDoors = (cands: number[], k: number, base = rand() * Math.PI * 2) => {
    if (!cands.length) return;
    for (let j = 0; j < k; j++) {
      const target = base + (j * 2 * Math.PI) / k + (rand() - 0.5) * 0.5;
      let best = cands[0], bd = Infinity;
      for (const i of cands) {
        const d = Math.abs(Math.atan2(Math.sin(angle(i) - target), Math.cos(angle(i) - target)));
        if (d < bd) { bd = d; best = i; }
      }
      wall[best] = 0; gates.push(best);
      if (rand() < 0.4) {
        const next = neighbors4(best, w).find((j) => cands.includes(j) && wall[j]);
        if (next !== undefined) { wall[next] = 0; gates.push(next); }
      }
    }
  };

  const layout = variant.layout;
  if (layout === 'none') {
    // 没有石墙：难度靠颜色的层次和牌的顺序
  } else if (layout === 'fortress') {
    ring(rd);
    openDoors(ringDoors(rd), 2 + Math.floor(rand() * 2));
  } else if (layout === 'double') {
    const r2 = rd + Math.max(3, Math.round((maxD - rd) * 0.45));
    ring(rd); ring(r2);
    const base = rand() * Math.PI * 2;
    openDoors(ringDoors(rd), 2, base);
    // 里圈的门和外圈错开：进了外圈还得绕半圈
    openDoors(ringDoors(r2), 1 + Math.floor(rand() * 2), base + Math.PI / 2);
  } else if (layout === 'rooms') {
    ring(rd);
    const mx = Math.round(c + (rand() - 0.5) * w * 0.25), my = Math.round(c + (rand() - 0.5) * w * 0.25);
    const arms: number[][] = [[], [], [], []];
    for (let i = 0; i < n; i++) {
      if (!mask[i] || dist[i] <= rd) continue;
      const x = i % w, y = (i / w) | 0;
      if (pic.art[i]) continue;
      if (x === mx) { wall[i] = 1; if (y !== my) arms[y < my ? 0 : 1].push(i); }
      if (y === my) { wall[i] = 1; if (x !== mx) arms[x < mx ? 2 : 3].push(i); }
    }
    // 外墙只开两扇门；四段隔墙各开一扇，有的房间只能从隔壁进
    openDoors(ringDoors(rd), 2);
    arms.forEach((arm, k) => {
      const ok = arm.filter((i) => {
        const [a, b] = k < 2 ? [i - 1, i + 1] : [i - w, i + w];
        return !wall[a] && !wall[b] && mask[a] && mask[b];
      });
      if (ok.length) { const g = ok[Math.floor(rand() * ok.length)]; wall[g] = 0; gates.push(g); }
    });
  } else if (layout === 'comb') {
    ring(rd);
    openDoors(ringDoors(rd), 2);
    // 横隔板左右交替伸出，留 3~4 格的口子，里面像蛇形通道
    const rows: number[] = [];
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) if (mask[y * w + x] && dist[y * w + x] > rd) { rows.push(y); break; }
    const y0 = Math.min(...rows), y1 = Math.max(...rows);
    const bars = 2 + Math.floor(rand() * 2);
    const flip = rand() < 0.5;
    for (let k = 1; k <= bars; k++) {
      const y = Math.round(y0 + (k * (y1 - y0)) / (bars + 1));
      const xs: number[] = [];
      for (let x = 0; x < w; x++) if (mask[y * w + x] && dist[y * w + x] > rd) xs.push(x);
      if (xs.length < 8) continue;
      const gap = 3 + Math.floor(rand() * 2);
      const fromLeft = (k % 2 === 0) !== flip;
      for (const x of xs) if (fromLeft ? x < xs[xs.length - 1] - gap + 1 : x > xs[0] + gap - 1) wall[y * w + x] = 1;
    }
  } else if (layout === 'pillars') {
    const count = 8 + Math.floor(rand() * 5);
    for (let k = 0; k < count; k++) {
      const x0 = 3 + Math.floor(rand() * (w - 10)), y0 = 3 + Math.floor(rand() * (w - 10));
      const len = 3 + Math.floor(rand() * 4);
      const dir = Math.floor(rand() * 4);
      const put = (x: number, y: number) => { const i = y * w + x; if (mask[i] && dist[i] > 2) wall[i] = 1; };
      for (let t = 0; t < len; t++) put(x0 + (dir === 1 ? 0 : t), y0 + (dir === 1 ? t : 0));
      if (dir >= 2) for (let t = 0; t < len; t++) put(x0 + (dir === 2 ? 0 : len - 1), y0 + t);
    }
  } else if (layout === 'contour') {
    // 沿图案轮廓围一圈：图案外面紧挨着它的格子变成墙
    // 八邻域：斜着的地方也连成一条，不会是一格一格的台阶
    for (let i = 0; i < n; i++) {
      if (!mask[i] || pic.art[i] || band[i]) continue;
      const x = i % w;
      const near = [i - w, i + w, x > 0 ? i - 1 : -1, x > 0 ? i - w - 1 : -1, x > 0 ? i + w - 1 : -1,
        x < w - 1 ? i + 1 : -1, x < w - 1 ? i - w + 1 : -1, x < w - 1 ? i + w + 1 : -1];
      if (near.some((j) => j >= 0 && j < n && mask[j] && pic.art[j])) wall[i] = 1;
    }
    const cands: number[] = [];
    for (let i = 0; i < n; i++) if (wall[i] && doorable(i, (j) => pic.art[j] === 1, (j) => !pic.art[j])) cands.push(i);
    openDoors(cands, 2 + Math.floor(rand() * 3));
  } else {
    // open：两三段断开的弧形墙，里圈再来几段、方向错开
    const arcs = (r: number, k: number, base: number) => {
      const spans = Array.from({ length: k }, (_, j) => ({ mid: base + (j * 2 * Math.PI) / k, half: (0.45 + rand() * 0.5) * Math.PI / k }));
      for (let i = 0; i < n; i++) {
        if (!mask[i] || dist[i] !== r) continue;
        if (spans.some(({ mid, half }) => Math.abs(Math.atan2(Math.sin(angle(i) - mid), Math.cos(angle(i) - mid))) <= half)) wall[i] = 1;
      }
    };
    const base = rand() * Math.PI * 2;
    const k = 2 + Math.floor(rand() * 2);
    arcs(rd, k, base);
    arcs(rd + Math.max(3, Math.round((maxD - rd) * 0.4)), k, base + Math.PI / k);
  }
  clearArt();
  // 封边：整条边都是墙
  if (variant.shape === 'square') {
    for (let x = 0; x < w; x++) {
      if (variant.seal & 1) wall[x] = 1;
      if (variant.seal & 4) wall[(w - 1) * w + x] = 1;
    }
    for (let y = 0; y < w; y++) {
      if (variant.seal & 8) wall[y * w] = 1;
      if (variant.seal & 2) wall[y * w + w - 1] = 1;
    }
  }

  // 门：填一种主要在墙里面的颜色（最深的两三种之一）
  const doorColor = deepFirst[Math.floor(rand() * Math.min(3, deepFirst.length))].color;
  for (const i of gates) if (!wall[i]) cells[i] = doorColor;
  for (let i = 0; i < n; i++) {
    if (!mask[i]) cells[i] = EMPTY;
    else if (wall[i]) cells[i] = WALL;
  }
  openSealed(cells, w);

  const usedColors = [...new Set(cells)].filter((v) => v >= 0).sort((a, b) => a - b);
  const remap = new Map(usedColors.map((color, i) => [color, i]));
  return {
    w, h: w, palette: usedColors.map((color) => pic.palette[color]),
    cells: Int16Array.from(cells, (v) => (v < 0 ? v : remap.get(v)!)), bgStyle: pic.bgStyle,
  };
}

/** 被墙完全封住的区域：从能走到的地方穿过最少的墙打一条通道（填旁边的颜色），直到所有格子都能从边缘走到 */
function openSealed(cells: Int16Array, w: number) {
  const n = w * w;
  for (let guard = 0; guard < n; guard++) {
    const reach = new Uint8Array(n);
    const q: number[] = [];
    for (let i = 0; i < n; i++) {
      const x = i % w, y = (i / w) | 0;
      if (cells[i] !== WALL && (x === 0 || y === 0 || x === w - 1 || y === w - 1)) { reach[i] = 1; q.push(i); }
    }
    for (let h = 0; h < q.length; h++) for (const j of neighbors4(q[h], w)) if (!reach[j] && cells[j] !== WALL) { reach[j] = 1; q.push(j); }
    let sealed = false;
    for (let i = 0; i < n; i++) if (cells[i] !== WALL && !reach[i]) { sealed = true; break; }
    if (!sealed) return;
    // 只穿过墙的广度优先：找离能走到的地方最近的一块封住的格子
    const from = new Int32Array(n).fill(-2);
    const bq: number[] = [];
    for (let i = 0; i < n; i++) if (reach[i]) { from[i] = -1; bq.push(i); }
    let hit = -1;
    for (let h = 0; h < bq.length && hit < 0; h++) {
      for (const j of neighbors4(bq[h], w)) {
        if (from[j] !== -2) continue;
        from[j] = bq[h];
        if (cells[j] !== WALL) { hit = j; break; }
        bq.push(j);
      }
    }
    if (hit < 0) return;
    for (let i = from[hit]; i >= 0 && cells[i] === WALL; i = from[i]) {
      const color = neighbors4(i, w).map((j) => cells[j]).find((v) => v >= 0);
      cells[i] = color ?? EMPTY;
    }
  }
}

export function strawberryBasket(): Composed {
  const w = 36, off = 5;
  const cells = new Int16Array(w * w).fill(2);
  const art = new Uint8Array(w * w);
  STRAWBERRY.forEach((row, y) => [...row].forEach((ch, x) => { cells[(y + off) * w + x + off] = Number(ch); art[(y + off) * w + x + off] = 1; }));
  const variant: Variant = { layout: 'fortress', shape: 'square', rim: 'full', seal: 0 };
  return finishScene({ w, palette: SWATCHES, cells, art, bgStyle: 'bands' }, variant, [5, 5, 5, 5], 11);
}

interface SceneOptions {
  board: number;
  style: BgStyle;
  mirror: boolean;
  seed: number;
  id: number;
  variant: Variant;
}

// 背景色组：柔和、成套，和图案拉开对比。每组 3 种，用其中 2~3 种
const BG_THEMES = [
  ['#a7dcf2', '#e4f5fb', '#7fb8de', '#fff7e0'], // 天空
  ['#b9e08a', '#eef7d8', '#86bf62', '#f6e7b4'], // 草地
  ['#f4dfb0', '#a9dbe8', '#fff6e0', '#e3c088'], // 沙滩
  ['#d9ccf0', '#f6e1ec', '#b6a3e0', '#fdf8ff'], // 薰衣草
  ['#bfe8d6', '#f8e7a0', '#fffaf0', '#8fd0b6'], // 薄荷
  ['#f9cfb3', '#fbefdf', '#eba987', '#fff9f2'], // 蜜桃
  ['#c7d3ea', '#eef1f8', '#9cb2dc', '#f3e6cf'], // 黄昏
  ['#f2c9cf', '#fdf0f2', '#e2a2ad', '#f7e9c6'], // 樱花
];

const lab = (hex: string) => rgbToLab(hexToRgb(hex));
const darker = (hex: string, k: number) => { const [l, a, b] = lab(hex); return rgbToHex(labToRgb([l * k, a * 1.15, b * 1.15])); };

/**
 * 一张 emoji 放大居中，保留它原本的颜色；背景从一组柔和的颜色里挑（和图案的颜色拉开距离）；
 * 外圈用比背景深一点的颜色。artAt(size) 返回按这个边长像素化的图。
 */
export function composeScene(artAt: (size: number) => Art, { board: w, style, mirror, seed, variant }: SceneOptions): Composed {
  const rand = rng(seed ^ 0x27d4eb2f);
  const widths = rimWidths(variant, rand);
  const extra = variant.shape === 'square' ? 0 : Math.round(w * 0.08);
  const x0 = widths[3] + extra, x1 = w - widths[1] - extra, y0 = widths[0] + extra, y1 = w - widths[2] - extra;
  const side = Math.min(x1 - x0, y1 - y0);
  const art = artAt(Math.max(12, Math.round(side * (0.84 + 0.12 * rand()))));

  // 背景色：挑一组和图案颜色都离得够远的；组内两两也要分得开
  const artLab = art.palette.map(lab);
  const farFrom = (hex: string, others: string[], d: number) =>
    artLab.every((p) => labDist(p, lab(hex)) >= d) && others.every((o) => labDist(lab(o), lab(hex)) >= d);
  // 颜色总数尽量到 7：图案颜色少时背景多用一种
  const want = style === 'solid' ? 2 : Math.max(2 + Math.floor(rand() * 2), Math.min(3, 6 - art.palette.length));
  const pickFrom = (t: string[]) => { const out: string[] = []; for (const h of t) if (out.length < want && farFrom(h, out, 0.1)) out.push(h); return out; };
  const tries = BG_THEMES.map((t) => ({ out: pickFrom(t), r: rand() })).sort((a, b) => b.out.length - a.out.length || a.r - b.r);
  const bg = tries[0].out.length ? tries[0].out : [BG_THEMES[0][0]]; // 实在挑不出来：照用，由生成器的色差检查淘汰这张图
  // 外圈的深色：背景主色压暗一些，和所有颜色都要分得开
  let dark = darker(bg[0], 0.78);
  for (const k of [0.7, 0.62, 0.55]) if (!farFrom(dark, bg, 0.1)) dark = darker(bg[0], k);
  const palette = [...art.palette, ...bg];
  const B = art.palette.length;
  const rimColors = variant.rim === 'none' ? undefined : (palette.push(dark), [palette.length - 1, B + (bg.length > 1 ? 1 : 0)]);

  // 背景图案：都是大块、安静的
  const cells = new Int16Array(w * w);
  const N = bg.length;
  const seeds = Array.from({ length: Math.max(5, Math.round((w * w) / 90)) }, (_, k) => [rand() * w, rand() * w, k % N]);
  const blob = Array.from({ length: 3 + Math.floor(rand() * 3) }, () => [rand() * w, rand() * w * 0.7, 2.5 + rand() * 3]);
  const phase = rand() * 6.28, period = 10 + rand() * 8, bandH = 5 + Math.floor(rand() * 4);
  const groundRows = Math.round(w * 0.2);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    let k = 0;
    switch (style) {
      case 'ground': k = y >= w - groundRows ? N - 1 : N > 2 && blob.some(([bx, by, r]) => ((x - bx) / 1.7) ** 2 + (y - by) ** 2 < r * r) ? 1 : 0; break;
      case 'bands': k = Math.floor((y + 2 * Math.sin(x / period * 6.28 + phase)) / bandH + 100) % N; break;
      case 'stripes': k = Math.floor((x + y) / (bandH + 2)) % N; break;
      case 'clouds': k = blob.some(([bx, by, r]) => ((x - bx) / 1.8) ** 2 + (y - by) ** 2 < r * r) ? N - 1 : 0; break;
      case 'patches': {
        let best = 0, bd = Infinity;
        for (let t = 0; t < seeds.length; t++) { const d = (x - seeds[t][0]) ** 2 + (y - seeds[t][1]) ** 2; if (d < bd) { bd = d; best = t; } }
        k = seeds[best][2];
        break;
      }
      default: k = 0;
    }
    cells[y * w + x] = B + k;
  }

  // 图案：放大居中（有地面时站在地面上），只画一张
  const artMask = new Uint8Array(w * w);
  const span = art.size;
  const ox = x0 + Math.floor((x1 - x0 - span) / 2) + Math.round((rand() - 0.5) * 2);
  const oy = style === 'ground'
    ? Math.min(y1 - span, w - groundRows - span + Math.round(span * 0.12))
    : y0 + Math.floor((y1 - y0 - span) / 2) + Math.round((rand() - 0.5) * 2);
  for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
    const color = art.grid[y * span + (mirror ? span - 1 - x : x)];
    const X = ox + x, Y = oy + y;
    if (color >= 0 && X >= 0 && Y >= 0 && X < w && Y < w) { cells[Y * w + X] = color; artMask[Y * w + X] = 1; }
  }
  const pic: Picture = { w, palette, cells, art: artMask, bgStyle: style, rim: rimColors };
  return finishScene(pic, variant, widths, seed);
}
