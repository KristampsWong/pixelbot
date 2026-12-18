// 画板组装：主体图案 + 背景 + 外圈 + 墙和门 + 画板外形。
// 每关的"变体"（墙型 / 画板外形 / 外圈 / 封住的边）由 gen-levels.ts 统一规划，保证相邻两关不重复。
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
const EMPTY = -1;

export type WallLayout = 'fortress' | 'double' | 'rooms' | 'comb' | 'pillars' | 'contour' | 'open';
export const WALL_LAYOUTS: WallLayout[] = ['fortress', 'double', 'rooms', 'comb', 'pillars', 'contour', 'open'];
export type BoardShape = 'square' | 'rounded' | 'circle' | 'octagon' | 'cross' | 'heart' | 'diamond';
export const BOARD_SHAPES: BoardShape[] = ['square', 'rounded', 'circle', 'octagon', 'cross', 'heart', 'diamond'];
export type RimMode = 'full' | 'partial' | 'none';
export const RIM_MODES: RimMode[] = ['full', 'partial', 'none'];

/**
 * 一关的画板变体。
 * - layout：墙型。fortress 一圈墙；double 内外两圈、门错开；rooms 一圈 + 十字隔成四间；comb 一圈 + 蛇形隔板；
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
  // ---------------- 外圈：用里面也有的颜色（同一种颜色分在好几层）
  if (band.some((b) => b)) {
    const nRim = 2 + Math.floor(rand() * 3); // 2..4 种
    const rim = used.filter((e) => e.count >= 15)
      .map((e) => ({ e, key: -e.depth + rand() * 6 }))
      .sort((a, b) => a.key - b.key).slice(0, nRim).map(({ e }) => e.color);
    while (rim.length < 2) rim.push(deepFirst[rim.length % deepFirst.length].color);
    const N = rim.length;
    const pattern = Math.floor(rand() * 6);
    const bw = 2 + Math.floor(rand() * 2);
    const seeds = Array.from({ length: Math.max(8, Math.round(n / 28)) }, (_, k) => [rand() * w, rand() * w, k % N]);
    const mix = Math.floor(rand() * 1000);
    for (let i = 0; i < n; i++) {
      if (!band[i]) continue;
      const x = i % w, y = (i / w) | 0;
      let k = 0;
      switch (pattern) {
        case 0: k = Math.floor((x + y) / bw); break; // 斜条纹
        case 1: k = Math.floor((x - y + 1000) / bw); break; // 反斜条纹
        case 2: k = dist[i] + Math.floor(((angle(i) + Math.PI) / (2 * Math.PI)) * 8); break; // 一圈圈，分段错开
        case 3: { // 不规则色块
          let best = 0, bd = Infinity;
          for (let s = 0; s < seeds.length; s++) { const d = (x - seeds[s][0]) ** 2 + (y - seeds[s][1]) ** 2; if (d < bd) { bd = d; best = s; } }
          k = seeds[best][2];
          break;
        }
        case 4: { // 底色上撒 2×2 的点
          const spot = (((x >> 1) * 7 + (y >> 1) * 13 + mix) % 5) === 0;
          k = spot ? 1 + (((x >> 1) + (y >> 1)) % Math.max(1, N - 1)) : 0;
          break;
        }
        default: k = Math.floor(x / 3) + Math.floor(y / 2) * (N > 2 ? 2 : 1); // 砖块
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
  if (layout === 'fortress') {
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
    for (let i = 0; i < n; i++) {
      if (!mask[i] || pic.art[i] || band[i]) continue;
      if (neighbors4(i, w).some((j) => mask[j] && pic.art[j])) wall[i] = 1;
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
      const i = q.pop()!;
      for (const j of neighbors4(i, w)) if (!reach[j] && cells[j] !== WALL) { reach[j] = 1; q.push(j); }
    }
    let hole = -1;
    for (let i = 0; i < n && hole < 0; i++) {
      if (cells[i] !== WALL) continue;
      const nb = neighbors4(i, w).filter((j) => cells[j] !== WALL);
      if (nb.some((j) => reach[j]) && nb.some((j) => !reach[j])) hole = i;
    }
    if (hole < 0) return;
    const color = neighbors4(hole, w).map((j) => cells[j]).find((v) => v >= 0);
    cells[hole] = color ?? EMPTY;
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

export function composeScene(art: Art, { board: w, style, mirror, seed, id, variant }: SceneOptions): Composed {
  const palette = PALETTES[id % PALETTES.length];
  const rand = rng(seed ^ 0x27d4eb2f);
  const widths = rimWidths(variant, rand);
  // 图案画在外圈以内的矩形里；不是方形的画板再往里收一点，免得被外形切掉太多
  const extra = variant.shape === 'square' ? 0 : Math.round(w * 0.08);
  const x0 = widths[3] + extra, x1 = w - widths[1] - extra, y0 = widths[0] + extra, y1 = w - widths[2] - extra;
  const rw = x1 - x0, rh = y1 - y0;

  const ground = composeLevel({ size: 1, grid: Int16Array.of(-1), palette: [] }, { w, h: w, style, seed, nBg: 4 });
  const artColors = art.palette.length;
  const source = [...art.palette, ...ground.palette];
  const cells = Int16Array.from(ground.cells, (color) => artColors + color);
  const artMask = new Uint8Array(w * w);
  const draw = (span: number, ox: number, oy: number, flip: boolean) => {
    for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
      const srcX = Math.floor(x * art.size / span), srcY = Math.floor(y * art.size / span);
      const color = art.grid[srcY * art.size + (flip ? art.size - 1 - srcX : srcX)];
      const X = x0 + ox + x, Y = y0 + oy + y;
      if (color >= 0 && X >= 0 && Y >= 0 && X < w && Y < w) { cells[Y * w + X] = color; artMask[Y * w + X] = 1; }
    }
  };
  const side = Math.min(rw, rh);
  if (id % 3 === 0) {
    const span = side - 4;
    draw(span, Math.floor((rw - span) / 2), Math.floor((rh - span) / 2), mirror);
  } else {
    const small = Math.round(side * 0.44), main = Math.round(side * 0.73);
    const a = id % 3 === 1;
    draw(small, a ? rw - small : 0, a ? 2 : rh - small - 1, !mirror);
    draw(main, a ? 0 : rw - main, a ? rh - main : 0, mirror);
  }

  // 换成这一关的色板：用得多的颜色先挑最接近的
  const frequencies = Array<number>(source.length).fill(0);
  for (const color of cells) frequencies[color]++;
  const byUse = [...new Set(cells)].sort((a, b) => frequencies[b] - frequencies[a]);
  const remap = new Map<number, number>();
  const available = palette.map((hex, index) => ({ index, lab: rgbToLab(hexToRgb(hex)) }));
  for (const color of byUse) {
    const lab = rgbToLab(hexToRgb(source[color]));
    if (!available.length) { remap.set(color, remap.get(byUse[0])!); continue; } // 颜色比色板多：并进最常用的颜色
    available.sort((a, b) => labDist(a.lab, lab) - labDist(b.lab, lab));
    remap.set(color, available.shift()!.index);
  }
  const pic: Picture = { w, palette, cells: Int16Array.from(cells, (color) => remap.get(color)!), art: artMask, bgStyle: style };
  return finishScene(pic, variant, widths, seed);
}
