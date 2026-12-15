// 离线关卡生成器：node tools/gen-levels.ts [--no-verify] [--count N] [--out path] [--quiet]
// 输出 public/levels.json（LevelsFile，500 关，id 1..500）。输出是确定的：同样的代码 + 同样的求解器 → 同样的文件。
//
// 流程（每一关）：
//   1. 关卡规划（planLevel）：按关卡号定画板大小、颜色数、难度目标区间。锯齿形：段内慢慢变难，
//      每 10 关一个 boss（更大更多色、目标高），之后 2 关 rest（目标低）。1–20 关是教学关（只用自然顺序）。
//   2. 选图（Picker）：从 emoji 素材池挑一张颜色数合适、和最近 15 关不像的图；约 13% 的关卡重用
//      ≥100 关之前用过一次的好图，并换背景样式 + 镜像。
//   3. 像素化 + 加背景（composeLevel），颜色数不在区间就调 maxColors / 合并阈值重做。
//   4. 自然顺序（naturalOrder）：模拟理想玩家拆图，得到 1 个槽位就能过的牌序；按顺序发到 4 列（各列保持相对顺序）。
//   5. 扰动（perturb）：随机交换牌（列内 / 跨列，交换次数和距离随强度 p 增大），把"颜色还埋着的牌"换到前面当陷阱。
//   6. 打分：solver.rate()。只接受可解、分数落在目标区间的；否则换随机种子重来，p 按结果乘除调整
//      （分太低 ×1.35，太高 ÷1.35，不可解 ÷1.15），试 10 次以后区间逐步放宽，最多 20 次，取最接近的。
//      每类关卡（段 × 角色）记住上次成功的 p 作为下一关的起点。
//   --no-verify：不调用求解器，改用内置的迷你规则引擎随机对局（可解性 = 有一局"能拆就拆"的对局赢了；
//      难度 = 带随机乱点的对局输的比例，量纲和 solver 的 score 不同），每关只取第一个可解的结果。
import fs from 'node:fs';
import path from 'node:path';
import { pixelizeEmoji, composeLevel, bgColorCount, rng, hashStr } from './pixelize.mjs';
import type { Art, BgStyle, Composed } from './pixelize.mjs';
import { loadPool, sigDist, ROOT } from './pool.mjs';
import type { PoolEntry } from './pool.mjs';
import { encodeCells, validateLevel } from '../src/core/level.ts';
import type { LevelData, LevelsFile, Tile } from '../src/core/types.ts';
import type { Rating } from '../src/core/solver.ts';

// ------------------------------------------------------------ 参数
const argv = process.argv.slice(2);
const argVal = (name: string): string | undefined => {
  const k = argv.indexOf(name);
  return k >= 0 ? argv[k + 1] : undefined;
};
const VERIFY = !argv.includes('--no-verify');
const COUNT = Math.max(1, Math.min(500, Number(argVal('--count') ?? 500)));
const OUT = path.resolve(argVal('--out') ?? path.join(ROOT, 'public/levels.json'));
const QUIET = argv.includes('--quiet');

const SLOTS = 5;
const COLUMNS = 4;
const MAX_COLORS = 11;
const REPEAT_GAP = 100;
const MAX_ATTEMPTS = 20; // 每关最多试多少次扰动
const SOLVER_MAX_NODES = 50_000;

// ------------------------------------------------------------ 小工具
type Rand = () => number;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const randInt = (rand: Rand, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1)); // 含两端
function pickWeighted<T>(items: T[], weights: number[], rand: Rand): T {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rand() * total;
  for (let k = 0; k < items.length; k++) { r -= weights[k]; if (r <= 0) return items[k]; }
  return items[items.length - 1];
}
const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** 最小堆（key 越小越先出），值是格子下标 */
class Heap {
  keys: number[] = [];
  vals: number[] = [];
  get size() { return this.vals.length; }
  push(v: number, k: number) {
    const { keys, vals } = this;
    let i = vals.length;
    keys.push(k); vals.push(v);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (keys[p] <= k) break;
      keys[i] = keys[p]; vals[i] = vals[p]; i = p;
    }
    keys[i] = k; vals[i] = v;
  }
  top() { return this.vals[0]; }
  pop() {
    const { keys, vals } = this;
    const k = keys.pop()!, v = vals.pop()!;
    const n = vals.length;
    if (n === 0) return;
    let i = 0;
    for (;;) {
      let c = 2 * i + 1;
      if (c >= n) break;
      if (c + 1 < n && keys[c + 1] < keys[c]) c++;
      if (keys[c] >= k) break;
      keys[i] = keys[c]; vals[i] = vals[c]; i = c;
    }
    keys[i] = k; vals[i] = v;
  }
}

// ------------------------------------------------------------ 迷你规则引擎（瞬间模式，和 game.ts 的规则一致，认领顺序近似）
// 只用于生成自然顺序和 --no-verify 的快速估计；真正的判定交给 solver.ts。
class Board {
  readonly w: number;
  readonly h: number;
  readonly cells: Int16Array;
  readonly open: Uint8Array; // 空且能从底边走到
  readonly dist: Int32Array; // 从底边入口走到这个空格的步数
  readonly heaps: Heap[]; // 每种颜色：露出来的方块（懒删除）
  readonly cx: number;
  left = 0;

  constructor(w: number, h: number, cells: ArrayLike<number>, nColors: number) {
    this.w = w; this.h = h; this.cx = (w - 1) / 2;
    this.cells = Int16Array.from(cells);
    this.open = new Uint8Array(w * h);
    this.dist = new Int32Array(w * h).fill(1 << 29);
    this.heaps = Array.from({ length: nColors }, () => new Heap());
    for (let i = 0; i < w * h; i++) if (this.cells[i] >= 0) this.left++;
    const fresh: number[] = [];
    for (let x = 0; x < w; x++) {
      const i = (h - 1) * w + x;
      if (this.cells[i] >= 0) this.heaps[this.cells[i]].push(i, this.key(i, 0));
      else this.openFrom(i, 1, fresh);
    }
    this.exposeAround(fresh);
  }

  private key(i: number, cost: number) { return cost + 0.35 * Math.abs((i % this.w) - this.cx); }

  /** 把空格 i 设为可达（步数 d），并把和它连着的、原本空着的格子也打通 */
  private openFrom(i: number, d: number, fresh: number[]) {
    const { w, h, cells, open, dist } = this;
    open[i] = 1; dist[i] = d; fresh.push(i);
    const q = [i];
    while (q.length) {
      const k = q.pop()!, x = k % w, y = (k / w) | 0;
      const nb = [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, y > 0 ? k - w : -1, y < h - 1 ? k + w : -1];
      for (const j of nb) if (j >= 0 && cells[j] < 0 && !open[j]) { open[j] = 1; dist[j] = dist[k] + 1; fresh.push(j); q.push(j); }
    }
  }
  private exposeAround(fresh: number[]) {
    const { w, h, cells, dist, heaps } = this;
    for (const k of fresh) {
      const x = k % w, y = (k / w) | 0;
      const nb = [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, y > 0 ? k - w : -1, y < h - 1 ? k + w : -1];
      for (const j of nb) if (j >= 0 && cells[j] >= 0) heaps[cells[j]].push(j, this.key(j, dist[k]));
    }
  }
  isExposed(i: number) {
    const { w, h, open } = this;
    const x = i % w, y = (i / w) | 0;
    return y === h - 1 || (x > 0 && open[i - 1] === 1) || (x < w - 1 && open[i + 1] === 1) || (y > 0 && open[i - w] === 1) || (y < h - 1 && open[i + w] === 1);
  }
  /** 这种颜色离入口最近的露出来的方块，没有返回 -1 */
  peek(c: number) {
    const hp = this.heaps[c];
    while (hp.size && this.cells[hp.top()] !== c) hp.pop();
    return hp.size ? hp.top() : -1;
  }
  remove(i: number) {
    const { w, h, open, dist } = this;
    this.cells[i] = -1;
    this.left--;
    const x = i % w, y = (i / w) | 0;
    let d = y === h - 1 ? 1 : 1 << 29;
    if (x > 0 && open[i - 1]) d = Math.min(d, dist[i - 1] + 1);
    if (x < w - 1 && open[i + 1]) d = Math.min(d, dist[i + 1] + 1);
    if (y > 0 && open[i - w]) d = Math.min(d, dist[i - w] + 1);
    if (y < h - 1 && open[i + w]) d = Math.min(d, dist[i + w] + 1);
    const fresh: number[] = [];
    this.openFrom(i, d, fresh);
    this.exposeAround(fresh);
  }
  /** 每种颜色"现在只靠这种颜色就能拆掉多少块"：从露出来的同色方块出发、只穿过同色方块的连通块大小 */
  drainable(nColors: number): number[] {
    const { w, h, cells } = this;
    const out = new Array(nColors).fill(0);
    const seen = new Uint8Array(w * h);
    const q: number[] = [];
    for (let i = 0; i < w * h; i++) {
      const c = cells[i];
      if (c < 0 || seen[i] || !this.isExposed(i)) continue;
      seen[i] = 1; q.push(i);
      while (q.length) {
        const k = q.pop()!, x = k % w, y = (k / w) | 0;
        out[c]++;
        const nb = [x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, y > 0 ? k - w : -1, y < h - 1 ? k + w : -1];
        for (const j of nb) if (j >= 0 && !seen[j] && cells[j] === c) { seen[j] = 1; q.push(j); }
      }
    }
    return out;
  }
}

/** 瞬间模式的槽位 + 画板（近似 game.ts 的 settle） */
class Runner {
  readonly b: Board;
  readonly slots: ({ color: number; rem: number } | null)[];
  constructor(comp: Composed, nSlots = SLOTS) {
    this.b = new Board(comp.w, comp.h, comp.cells, comp.palette.length);
    this.slots = new Array(nSlots).fill(null);
  }
  /** 放一张牌进第一个空槽位并结算；没有空槽位返回 false */
  put(t: Tile): boolean {
    const free = this.slots.indexOf(null);
    if (free < 0) return false;
    this.slots[free] = { color: t.color, rem: t.count };
    this.settle();
    return true;
  }
  settle() {
    const { b, slots } = this;
    let prog = true;
    while (prog) {
      prog = false;
      for (let s = 0; s < slots.length; s++) {
        const sl = slots[s];
        if (!sl) continue;
        while (sl.rem > 0) {
          const i = b.peek(sl.color);
          if (i < 0) break;
          b.remove(i); sl.rem--; prog = true;
        }
        if (sl.rem === 0) slots[s] = null;
      }
    }
  }
  held() { let n = 0; for (const s of this.slots) if (s) n++; return n; }
}

/** 一局随机对局。eps = 不管能不能拆、随便点的概率；返回是否赢 */
function playout(comp: Composed, columns: Tile[][], rand: Rand, eps: number): boolean {
  const r = new Runner(comp);
  const ptr = columns.map(() => 0);
  for (;;) {
    if (r.b.left === 0) return true;
    if (r.held() === r.slots.length) return false;
    const opts: number[] = [];
    for (let c = 0; c < columns.length; c++) if (ptr[c] < columns[c].length) opts.push(c);
    if (!opts.length) return false;
    const good = opts.filter((c) => r.b.peek(columns[c][ptr[c]].color) >= 0);
    const pool = good.length && rand() >= eps ? good : opts;
    const c = pool[Math.floor(rand() * pool.length)];
    r.put(columns[c][ptr[c]++]);
  }
}

// ------------------------------------------------------------ 牌：拆分 + 自然顺序 + 分列 + 扰动
/** 把 n 块拆成若干张牌，每张 ≤ max，大小有变化（不是全都顶格） */
function splitVaried(n: number, max: number, rand: Rand): number[] {
  if (n <= 0) return [];
  let k = Math.max(Math.ceil(n / max), Math.round(n / (max * (0.55 + 0.4 * rand()))));
  k = Math.max(1, Math.min(k, Math.ceil(n / 4))); // 别拆得太碎
  const wts = Array.from({ length: k }, () => 0.6 + 0.8 * rand());
  const sum = wts.reduce((a, b) => a + b, 0);
  const sizes = wts.map((x) => clamp(Math.floor((n * x) / sum), 1, max));
  let diff = n - sizes.reduce((a, b) => a + b, 0);
  for (let j = 0; diff !== 0; j = (j + 1) % k) {
    if (diff > 0 && sizes[j] < max) { sizes[j]++; diff--; } else if (diff < 0 && sizes[j] > 1) { sizes[j]--; diff++; }
  }
  return sizes;
}

/**
 * 自然顺序：模拟一个理想玩家拆图。每一步从"现在露出来的颜色"里按可拆量加权随机选一种，出它计划中的下一张牌；
 * 牌的大小不超过"现在只靠这种颜色就能拆掉的块数"（不够就先出一张小的，余下的留到后面），
 * 拆的顺序和规则引擎一样（离入口最近的先拆）。所以按这个顺序点，1 个槽位就能过。
 */
function naturalOrder(comp: Composed, maxTile: number, rand: Rand): Tile[] {
  const P = comp.palette.length;
  const b = new Board(comp.w, comp.h, comp.cells, P);
  const counts = new Array(P).fill(0);
  for (const v of comp.cells) if (v >= 0) counts[v]++;
  const plan = counts.map((n) => splitVaried(n, maxTile, rand));
  const seq: Tile[] = [];
  while (b.left > 0) {
    const D = b.drainable(P);
    const cands: number[] = [], wts: number[] = [];
    for (let c = 0; c < P; c++) {
      if (!plan[c].length || D[c] <= 0) continue;
      const s = plan[c][0];
      const fit = Math.min(D[c], s) / s;
      cands.push(c); wts.push(fit ** 3 * (0.4 + rand()) + 1e-6);
    }
    if (!cands.length) throw new Error('naturalOrder: 没有可出的牌');
    const c = pickWeighted(cands, wts, rand);
    const s = plan[c][0];
    const size = Math.min(s, D[c]);
    if (size < s) {
      // 现在只能拆一部分：先出一张小的，剩下的留给后面（太小的余数并到下一张里）
      const rest = s - size;
      if (rest < 3 && plan[c].length > 1 && plan[c][1] + rest <= maxTile) { plan[c].shift(); plan[c][0] += rest; } else plan[c][0] = rest;
    } else plan[c].shift();
    for (let k = 0; k < size; k++) b.remove(b.peek(c));
    seq.push({ color: c, count: size });
  }
  return seq;
}

/** 按顺序分到 4 列：每列保持相对顺序（所以按原序列点一定能点到），长度差 ≤ 2 */
function dealColumns(seq: Tile[], rand: Rand): Tile[][] {
  const cols: Tile[][] = Array.from({ length: COLUMNS }, () => []);
  for (const t of seq) {
    const min = Math.min(...cols.map((c) => c.length));
    const loose = rand() < 0.25;
    const ok = cols.map((_, k) => k).filter((k) => cols[k].length <= min + (loose ? 1 : 0));
    cols[ok[Math.floor(rand() * ok.length)]].push({ ...t });
  }
  return cols;
}

/** 加绑定：在相邻两列的同一排挑 n 对还没绑定的牌连起来（编号 1..n） */
function addLinks(cols: Tile[][], n: number, rand: Rand): Tile[][] {
  if (n <= 0) return cols;
  const out = cols.map((c) => c.map((t) => ({ ...t })));
  const cand: [number, number][] = [];
  for (let c = 0; c + 1 < out.length; c++) {
    const rows = Math.min(out[c].length, out[c + 1].length);
    for (let i = 0; i < rows; i++) cand.push([c, i]);
  }
  for (let k = cand.length - 1; k > 0; k--) { const j = Math.floor(rand() * (k + 1)); [cand[k], cand[j]] = [cand[j], cand[k]]; }
  let id = 1;
  for (const [c, i] of cand) {
    if (id > n) break;
    if (out[c][i].link !== undefined || out[c + 1][i].link !== undefined) continue;
    out[c][i].link = id;
    out[c + 1][i].link = id;
    id++;
  }
  return out;
}

/** 隐藏牌：第 15 关开始出现，排在后面时看不到颜色和数量（只影响显示，不影响解法） */
function addHidden(level: LevelData, plan: Plan) {
  if (plan.id < 15) return;
  const rand = rng(hashStr(`hidden:${plan.id}`));
  const f = plan.tier === 0 ? 0.12 : plan.tier === 1 ? (plan.role === 'boss' ? 0.3 : plan.role === 'rest' ? 0.08 : 0.2)
    : plan.tier === 2 ? (plan.role === 'boss' ? 0.35 : plan.role === 'rest' ? 0.1 : 0.25)
    : (plan.role === 'boss' ? 0.45 : plan.role === 'rest' ? 0.15 : 0.35);
  let n = 0;
  for (const col of level.columns) for (let k = 1; k < col.length; k++) if (rand() < f) { col[k].hidden = true; n++; }
  // 第 15 关是第一次出现：至少藏两张，让玩家注意到
  if (plan.id === 15 && n < 2) for (const col of level.columns) if (col.length > 2 && !col[2].hidden && n < 2) { col[2].hidden = true; n++; }
}

/** 扰动：p 越大交换越多、越远。只做交换，列长度不变 */
function perturb(cols: Tile[][], p: number, rand: Rand): Tile[][] {
  const out = cols.map((c) => c.map((t) => ({ ...t })));
  const n = out.reduce((a, c) => a + c.length, 0);
  const ops = Math.round(p * n * 0.8);
  const shift = 1 + Math.round(p * 6);
  for (let k = 0; k < ops; k++) {
    const a = Math.floor(rand() * COLUMNS), b = Math.floor(rand() * COLUMNS);
    if (!out[a].length || !out[b].length) continue;
    const i = Math.floor(rand() * out[a].length);
    const j = clamp(i + randInt(rand, -shift, shift), 0, out[b].length - 1);
    if (a === b && i === j) continue;
    const t = out[a][i]; out[a][i] = out[b][j]; out[b][j] = t;
  }
  return out;
}

// ------------------------------------------------------------ 关卡规划
type Role = 'tutorial' | 'boss' | 'rest' | 'normal';
interface Plan {
  id: number;
  tier: 0 | 1 | 2 | 3;
  role: Role;
  board: number;
  colorsLo: number;
  colorsHi: number;
  colors: number; // 目标颜色数
  maxTile: number;
  target: number; // 难度目标（solver 的 score）
  band: [number, number];
  styles: BgStyle[];
  nBg: number; // 背景用几种颜色
  links: number; // 绑定牌（相邻两列两张一起走）有几对
}

// diff = 本段 normal 关难度目标的起点/终点（solver.rate() 的 score）。
// score = 0.6×danger + 0.4×tight，实测：4 列 5 槽位的关卡大多在 0~0.4，大画板加强扰动能到 0.6+；小画板很难超过 0.2。
// 2026-12-15 用户反馈前 25 关太简单（背景一种颜色占 70%），整体调高：颜色更多、背景多色、难度目标更高
const TIERS = [
  { from: 1, to: 20, board: [16, 18], colors: [4, 5], diff: [0, 0.12] },
  { from: 21, to: 100, board: [20, 24], colors: [5, 7], diff: [0.12, 0.25] },
  { from: 101, to: 300, board: [24, 32], colors: [7, 9], diff: [0.22, 0.35] },
  { from: 301, to: 500, board: [32, 40], colors: [8, 11], diff: [0.3, 0.42] },
] as const;
const BOSS_BONUS = 0.2;
const REST_DROP = 0.12;

function planLevel(id: number): Plan {
  const rand = rng(hashStr(`plan:${id}`));
  const tier = (id <= 20 ? 0 : id <= 100 ? 1 : id <= 300 ? 2 : 3) as Plan['tier'];
  const T = TIERS[tier];
  const t = (id - T.from) / Math.max(1, T.to - T.from);
  const pos = (id - 1) % 10; // 0..9
  const role: Role = tier === 0 ? 'tutorial' : pos === 9 ? 'boss' : (pos <= 1 && id > 30) ? 'rest' : 'normal';
  const evenIn = (lo: number, hi: number, u: number) => clamp(lo + 2 * Math.round(((hi - lo) / 2) * u), lo, hi);
  let board: number, colors: number;
  const [bLo, bHi] = T.board, [cLo, cHi] = T.colors;
  if (role === 'boss') { board = evenIn(bLo, bHi, 0.75 + 0.25 * t + 0.1 * rand()); colors = cHi; }
  else if (role === 'rest') { board = evenIn(bLo, bHi, 0.3 * t * rand()); colors = cLo; }
  else {
    board = evenIn(bLo, bHi, 0.65 * t + 0.35 * rand());
    colors = clamp(Math.round(lerp(cLo, cHi, 0.55 * t + 0.45 * rand())), cLo, cHi);
  }
  // 每张牌的数量小一些：牌更多，更容易把槽位堵满
  const maxTile = board <= 18 ? 12 : board <= 24 ? 16 : board < 32 ? 20 : 25;
  // 难度：段内线性上升 + 每 10 关的锯齿（rest 低 → normal 慢慢升 → boss 高）
  const base = lerp(T.diff[0], T.diff[1], t);
  let target: number, band: [number, number];
  if (role === 'tutorial') { target = id <= 5 ? 0 : base; band = id <= 5 ? [0, 0.05] : [Math.max(0, base - 0.06), base + 0.08]; }
  else if (role === 'boss') { target = base + BOSS_BONUS; band = [target - 0.08, target + 0.15]; }
  else if (role === 'rest') { target = Math.max(0, base - REST_DROP); band = [0, target + 0.05]; }
  else {
    const ramp = id <= 30 ? pos / 8 : (pos - 2) / 6; // 0..1
    target = Math.max(0, base - 0.04 + 0.08 * ramp);
    band = [Math.max(0, target - 0.06), target + 0.06];
  }
  // 背景：前 5 关纯色，之后都是多色图案；越往后颜色越多
  const styles: BgStyle[] = id <= 5 ? ['solid'] : ['ground', 'bands', 'stripes', 'checker', 'clouds', 'patches', 'rings'];
  const nBg = id <= 5 ? 1 : tier <= 1 ? 3 : tier === 2 ? (rand() < 0.5 ? 3 : 4) : 4;
  // 绑定牌：第 10 关第一次出现，之后越往后越多；boss 关多一些，rest 关少一些
  let links = 0;
  const lr = rand();
  if (id < 10) links = 0;
  else if (id === 10) links = 1;
  else if (tier === 0) links = lr < 0.4 ? 1 : 0;
  else if (tier === 1) links = role === 'boss' ? 2 : role === 'rest' ? 0 : lr < 0.6 ? 1 : 2;
  else if (tier === 2) links = role === 'boss' ? 2 : role === 'rest' ? (lr < 0.5 ? 1 : 0) : lr < 0.3 ? 2 : 1;
  else links = role === 'boss' ? 3 : role === 'rest' ? 1 : lr < 0.5 ? 2 : 1;
  return { id, tier, role, board, colorsLo: cLo, colorsHi: cHi, colors, maxTile, target, band, styles, nBg, links };
}

const STYLE_WEIGHT: Record<BgStyle, number> = { solid: 1, ground: 1.4, bands: 1.2, stripes: 1, checker: 1, clouds: 1.2, patches: 1.6, rings: 0.6 };
const CAT_QUALITY: Record<string, number> = {
  'Animals & Nature': 1, 'Food & Drink': 1, Activities: 0.85, 'Travel & Places': 0.8, Objects: 0.7, 'Smileys & Emotion': 0.3, Symbols: 0.4,
};

// ------------------------------------------------------------ 选图 + 像素化
interface PoolItem extends PoolEntry { natK: number; quality: number; banned: boolean; uses: { id: number; variant: string; style: BgStyle; mirror: boolean }[] }
interface Built { item: PoolItem; comp: Composed; style: BgStyle; mirror: boolean; repeat: boolean }

const artCache = new Map<string, Art>();
function art(item: PoolItem, size: number, maxColors: number, mergeDist: number): Art {
  const key = `${item.e.short_name}|${size}|${maxColors}|${mergeDist}`;
  let a = artCache.get(key);
  if (!a) {
    a = pixelizeEmoji(item.file, size, { seed: hashStr(item.e.short_name), maxColors, mergeDist, minShare: mergeDist < 0.07 ? 0.01 : 0.015 });
    artCache.set(key, a);
  }
  return a;
}

/** 试着用这张图做出颜色数合适的画板 */
function tryBuild(item: PoolItem, plan: Plan, style: BgStyle, mirror: boolean, rand: Rand): Composed | null {
  const B = plan.board;
  // 图画得大一些，背景少一些（emoji 四角本来就是透明的，仍然会留出背景）
  const artSize = Math.min(B, Math.round(B * (0.92 + 0.1 * rand())));
  const nBg = bgColorCount(style, plan.nBg);
  let want = clamp(plan.colors - nBg, 1, 9);
  for (const mergeDist of [0.075, 0.05]) {
    for (let guard = 0; guard < 3; guard++) {
      const a = art(item, artSize, want, mergeDist);
      const comp = composeLevel(a, { w: B, h: B, style, mirror, nBg: plan.nBg, seed: hashStr(`bg:${plan.id}:${item.e.short_name}`) });
      const P = comp.palette.length;
      if (P >= plan.colorsLo && P <= Math.min(plan.colorsHi, MAX_COLORS)) return comp;
      if (P > plan.colorsHi && want > 1) { want = Math.max(1, want - (P - plan.colorsHi)); continue; }
      break; // 颜色太少：换更小的合并阈值再试
    }
    want = clamp(plan.colors - nBg, 1, 9);
  }
  return null;
}

function variantKey(board: number, style: BgStyle, mirror: boolean) { return `${board}|${style}|${mirror ? 'm' : '-'}`; }

class Picker {
  items: PoolItem[];
  recent: { id: number; item: PoolItem }[] = [];
  repeats = 0;
  readonly repeatTarget: number;
  constructor(items: PoolItem[], total: number) {
    this.items = items;
    this.repeatTarget = Math.round(total * 0.13); // ≈65 / 500：≥350 张不同的图
  }
  private tooClose(item: PoolItem, id: number) {
    for (const r of this.recent) {
      if (id - r.id > 15) continue;
      if (r.item === item) return true;
      if (id - r.id <= 2 && r.item.e.subcategory === item.e.subcategory) return true;
      if (sigDist(r.item.sig, item.sig) < 0.13) return true;
    }
    return false;
  }
  pick(plan: Plan): Built {
    const rand = rng(hashStr(`pick:${plan.id}`));
    const styleFor = (avoid?: BgStyle) => {
      const st = plan.styles.filter((s) => s !== avoid);
      const list = st.length ? st : plan.styles;
      return pickWeighted(list, list.map((s) => STYLE_WEIGHT[s]), rand);
    };
    const artNeed = (style: BgStyle) => plan.colors - bgColorCount(style, plan.nBg);
    const cost = (it: PoolItem, need: number) =>
      (it.natK >= need ? (it.natK - need) * 0.5 : (need - it.natK) * 1.6) + (1 - it.quality) * 3 + rand() * 1.4;

    // 少量重复：≥100 关之前用过一次的好图，换个变体再用
    const wantRepeat = plan.tier >= 2 && plan.id > REPEAT_GAP + 20 && this.repeats < this.repeatTarget && rand() < 0.2;
    if (wantRepeat) {
      const cands = this.items.filter((it) => !it.banned && it.uses.length === 1 && plan.id - it.uses[0].id >= REPEAT_GAP && it.quality >= 0.8 && !this.tooClose(it, plan.id));
      const scored = cands.map((it) => ({ it, c: cost(it, artNeed('solid') - 1) })).sort((a, b) => a.c - b.c).slice(0, 6);
      for (const { it } of scored) {
        const prev = it.uses[0];
        const style = styleFor(prev.style);
        const mirror = !prev.mirror;
        if (variantKey(plan.board, style, mirror) === prev.variant) continue;
        const comp = tryBuild(it, plan, style, mirror, rand);
        if (comp) return this.commit(plan, { item: it, comp, style, mirror, repeat: true });
      }
    }
    for (let round = 0; round < 4; round++) {
      const style = styleFor();
      const mirror = rand() < 0.35;
      const need = artNeed(style);
      const cands = this.items.filter((it) => !it.banned && it.uses.length === 0 && !this.tooClose(it, plan.id));
      const scored = cands.map((it) => ({ it, c: cost(it, need) })).sort((a, b) => a.c - b.c).slice(0, 8);
      for (const { it } of scored) {
        const comp = tryBuild(it, plan, style, mirror, rand);
        if (comp) return this.commit(plan, { item: it, comp, style, mirror, repeat: false });
      }
    }
    throw new Error(`第 ${plan.id} 关找不到合适的图`);
  }
  private commit(plan: Plan, b: Built): Built {
    b.item.uses.push({ id: plan.id, variant: variantKey(plan.board, b.style, b.mirror), style: b.style, mirror: b.mirror });
    if (b.repeat) this.repeats++;
    this.recent.push({ id: plan.id, item: b.item });
    if (this.recent.length > 20) this.recent.shift();
    return b;
  }
  /** 回滚最近一次选择（这张图做不出可解的关卡时） */
  undo(plan: Plan, b: Built) {
    b.item.uses = b.item.uses.filter((u) => u.id !== plan.id);
    if (b.repeat) this.repeats--;
    this.recent = this.recent.filter((r) => r.id !== plan.id);
    b.item.banned = true; // 这张图不再用
  }
}

// ------------------------------------------------------------ 打分
interface Score { solvable: boolean; score: number; timedOut: boolean; nodes: number }
type RateFn = (level: LevelData, comp: Composed) => Score;

function proxyRate(level: LevelData, comp: Composed): Score {
  const rand = rng(hashStr(`proxy:${level.id}:${JSON.stringify(level.columns).length}`) ^ level.columns.flat().reduce((a, t) => a * 31 + t.count + t.color * 7, 7));
  let solvable = false;
  for (let k = 0; k < 10 && !solvable; k++) solvable = playout(comp, level.columns, rand, 0);
  if (!solvable) return { solvable: false, score: 1, timedOut: false, nodes: 0 };
  let lost = 0;
  const N = 16;
  for (let k = 0; k < N; k++) if (!playout(comp, level.columns, rand, 0.3)) lost++;
  return { solvable: true, score: lost / N, timedOut: false, nodes: 0 };
}

async function solverRate(): Promise<RateFn> {
  const { rate } = await import('../src/core/solver.ts');
  return (level) => {
    const r: Rating = rate(level, { maxNodes: SOLVER_MAX_NODES });
    // 超时但已经找到解（只是 minSlots / safeRatio 没算完）：可解，分数是近似值
    return { solvable: r.solvable, score: r.score, timedOut: r.timedOut, nodes: r.nodes };
  };
}

// ------------------------------------------------------------ 主流程
interface Stats { attempts: number; unsolvable: number; timedOut: number; outOfBand: number; repicks: number; solverMs: number }
const stats: Stats = { attempts: 0, unsolvable: 0, timedOut: 0, outOfBand: 0, repicks: 0, solverMs: 0 };

/** 学到的"扰动强度 → 分数"：每个 (tier, role) 记一个 p 的估计 */
const pMemory = new Map<string, number>();

interface Made { level: LevelData; p: number; inBand: boolean; tries: number }

function makeOrder(plan: Plan, built: Built, rateFn: RateFn): Made | null {
  const { comp } = built;
  const name = built.item.e.short_name;
  const base: Omit<LevelData, 'columns' | 'difficulty'> = {
    id: plan.id, name, w: comp.w, h: comp.h, palette: comp.palette, cells: encodeCells(comp.cells), slots: SLOTS,
    tags: plan.role === 'normal' ? [] : [plan.role],
  };
  const memKey = `${plan.tier}:${plan.role}`;
  const tutorial = plan.role === 'tutorial';
  let best: { cols: Tile[][]; score: number; d: number; p: number } | null = null;
  // 扰动强度的中心值：先用同类关卡学到的值，没有就按目标估一个；之后按结果乘除调整
  let pc = tutorial ? 0 : clamp(pMemory.get(memKey) ?? 0.3 + plan.target * 6, 0.1, 5);
  let tries = 0;
  const maxAttempts = VERIFY ? MAX_ATTEMPTS : 4;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rand = rng(hashStr(`order:${plan.id}:${name}:${attempt}`));
    const natural = dealColumns(naturalOrder(comp, plan.maxTile, rand), rand);
    const p = tutorial ? 0 : clamp(pc * (0.6 + 0.8 * rand()), 0, 6);
    const cols = addLinks(p > 0 ? perturb(natural, p, rand) : natural, plan.links, rand);
    const level: LevelData = { ...base, columns: cols, difficulty: 0 };
    const t0 = performance.now();
    const r = rateFn(level, comp);
    stats.solverMs += performance.now() - t0;
    stats.attempts++; tries++;
    if (r.timedOut) stats.timedOut++;
    if (!r.solvable) { stats.unsolvable++; pc /= 1.15; continue; }
    // 试了很多次还没落进区间：区间慢慢放宽
    const widen = Math.max(0, attempt - 9) * 0.015;
    const lo = plan.band[0] > 0 ? plan.band[0] - widen : 0, hi = plan.band[1] + widen;
    const d = !VERIFY ? 0 : r.score < lo ? lo - r.score : r.score > hi ? r.score - hi : 0;
    if (!best || d < best.d) best = { cols, score: r.score, d, p };
    if (d === 0) break;
    pc = clamp(r.score < lo ? pc * 1.35 : pc / 1.35, 0.05, 6);
  }
  if (!best) return null;
  if (best.d > 0) stats.outOfBand++;
  else if (!tutorial) pMemory.set(memKey, lerp(pMemory.get(memKey) ?? best.p, best.p, 0.25));
  return { level: { ...base, columns: best.cols, difficulty: round3(best.score) }, p: best.p, inBand: best.d === 0, tries };
}

async function main() {
  const T0 = performance.now();
  const rateFn: RateFn = VERIFY ? await solverRate() : proxyRate;
  console.log(`生成 ${COUNT} 关 → ${path.relative(ROOT, OUT)}（${VERIFY ? '用 solver.rate() 验证' : '--no-verify：用内置随机对局估计'}）`);

  // 素材池 + 每张图的"自然颜色数"（maxColors=9 时像素化出几种颜色）
  const { unique, stats: poolStats } = loadPool();
  const items: PoolItem[] = unique.map((u) => {
    const a = pixelizeEmoji(u.file, 26, { seed: hashStr(u.e.short_name), maxColors: 9 });
    const cover = u.opaque >= 0.3 && u.opaque <= 0.9 ? 0.1 : 0;
    const quality = clamp((CAT_QUALITY[u.e.category] ?? 0.6) + cover - 0.1 + 0.1 * (hashStr(`q:${u.e.short_name}`) / 2 ** 32), 0, 1);
    return { ...u, natK: a.palette.length, quality, banned: false, uses: [] };
  });
  console.log(`素材池 ${items.length} 张（${((performance.now() - T0) / 1000).toFixed(1)}s）`);

  const picker = new Picker(items, COUNT);
  const levels: LevelData[] = [];
  const meta: { id: number; plan: Plan; built: Built; made: Made }[] = [];
  let failures = 0;
  for (let id = 1; id <= COUNT; id++) {
    const plan = planLevel(id);
    let made: Made | null = null;
    let built: Built | null = null;
    for (let pickTry = 0; pickTry < 5 && !made; pickTry++) {
      built = picker.pick(plan);
      made = makeOrder(plan, built, rateFn);
      if (!made) { picker.undo(plan, built); stats.repicks++; }
    }
    if (!made || !built) { failures++; throw new Error(`第 ${id} 关生成失败`); }
    addHidden(made.level, plan);
    const errs = validateLevel(made.level);
    if (errs.length) throw new Error(`第 ${id} 关数据不自洽：${errs.join('; ')}`);
    levels.push(made.level);
    meta.push({ id, plan, built, made });
    if (!QUIET && (id % 25 === 0 || id === COUNT || id <= 3)) {
      const L = made.level;
      const nT = L.columns.reduce((a, c) => a + c.length, 0);
      console.log(`[${String(id).padStart(3)}/${COUNT}] ${((performance.now() - T0) / 1000).toFixed(1)}s  ${L.name} ${L.w}×${L.h} ${built.style}${built.mirror ? ' 镜像' : ''} ${L.palette.length}色 ${nT}张牌 `
        + `p=${made.p.toFixed(2)} 分=${L.difficulty} 目标[${plan.band[0].toFixed(2)},${plan.band[1].toFixed(2)}] 试${made.tries}次 ${plan.role}`);
    }
  }

  const file: LevelsFile = { version: 1, generatedAt: new Date(0).toISOString(), levels };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(file));

  // ------------------------------------------------------------ 汇总 + 自检
  const problems: string[] = [];
  const names = new Map<string, Made[]>();
  for (const m of meta) {
    const L = m.made.level;
    if (L.palette.length > MAX_COLORS) problems.push(`#${L.id} ${L.palette.length} 色`);
    if (L.palette.length < m.plan.colorsLo || L.palette.length > m.plan.colorsHi) problems.push(`#${L.id} 颜色数 ${L.palette.length} 不在 [${m.plan.colorsLo},${m.plan.colorsHi}]`);
    if (L.w > 40 || L.h > 40) problems.push(`#${L.id} 画板 ${L.w}`);
    for (const col of L.columns) for (const t of col) if (t.count > m.plan.maxTile) problems.push(`#${L.id} 牌 ${t.count} > ${m.plan.maxTile}`);
    if (L.columns.length !== COLUMNS || L.slots !== SLOTS) problems.push(`#${L.id} 列数/槽位数不对`);
    const nm = names.get(L.name) ?? [];
    nm.push(m.made); names.set(L.name, nm);
  }
  let repeats = 0, minGap = Infinity;
  for (const [nm, list] of names) {
    if (list.length < 2) continue;
    repeats += list.length - 1;
    for (let k = 1; k < list.length; k++) {
      const gap = list[k].level.id - list[k - 1].level.id;
      minGap = Math.min(minGap, gap);
      const va = meta[list[k - 1].level.id - 1], vb = meta[list[k].level.id - 1];
      if (gap < REPEAT_GAP) problems.push(`${nm} 间隔 ${gap}`);
      if (variantKey(va.plan.board, va.built.style, va.built.mirror) === variantKey(vb.plan.board, vb.built.style, vb.built.mirror)) problems.push(`${nm} 变体相同`);
    }
  }
  const secs = (performance.now() - T0) / 1000;
  console.log('\n==== 汇总 ====');
  console.log(`关卡 ${levels.length}，不同图片 ${names.size}，重复 ${repeats} 次（最小间隔 ${minGap === Infinity ? '-' : minGap}），素材池 ${poolStats.unique}`);
  console.log(`尝试 ${stats.attempts} 次（不可解 ${stats.unsolvable}，超时 ${stats.timedOut}，换图 ${stats.repicks}），未落进目标区间 ${stats.outOfBand} 关，失败 ${failures}`);
  console.log(`打分耗时 ${(stats.solverMs / 1000).toFixed(1)}s，总耗时 ${secs.toFixed(1)}s`);
  const fmt = (xs: number[]) => xs.length ? `${Math.min(...xs).toFixed(2)}/${(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)}/${Math.max(...xs).toFixed(2)}` : '-';
  console.log('难度分（min/平均/max）    全部              normal            boss              rest');
  for (let s = 1; s <= levels.length; s += 100) {
    const seg = meta.filter((m) => m.id >= s && m.id < s + 100);
    const by = (r?: Role) => seg.filter((m) => !r || m.plan.role === r).map((m) => m.made.level.difficulty);
    const tiles = seg.map((m) => m.made.level.columns.reduce((a, c) => a + c.length, 0));
    console.log(`  ${String(s).padStart(3)}-${String(Math.min(s + 99, levels.length)).padEnd(3)}  ${fmt(by()).padEnd(17)} ${fmt(by('normal')).padEnd(17)} ${fmt(by('boss')).padEnd(17)} ${fmt(by('rest')).padEnd(17)} `
      + `画板 ${Math.min(...seg.map((m) => m.plan.board))}-${Math.max(...seg.map((m) => m.plan.board))} 牌 ${Math.min(...tiles)}-${Math.max(...tiles)}`);
  }
  const styleHist: Record<string, number> = {};
  for (const m of meta) styleHist[m.built.style] = (styleHist[m.built.style] ?? 0) + 1;
  console.log('背景', JSON.stringify(styleHist));
  if (problems.length) { console.log(`问题 ${problems.length} 个：`, problems.slice(0, 20)); process.exitCode = 1; } else console.log('自检通过');
}

if (import.meta.main) await main();

export { Board, Runner, playout, splitVaried, naturalOrder, dealColumns, perturb, planLevel };
