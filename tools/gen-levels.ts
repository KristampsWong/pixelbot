// 离线关卡生成器：node tools/gen-levels.ts [--no-verify] [--count N] [--out path] [--quiet]
// 输出 public/levels.json（LevelsFile，500 关，id 1..500）。输出是确定的：同样的代码 + 同样的求解器 → 同样的文件。
//
// 流程（每一关）：
//   1. 关卡规划（planLevel）：画板 32–40、9–10 色，500 关全程同一个难度区间（不做从易到难）。
//   2. 选图（Picker）：从 emoji 素材池挑一张颜色数合适、和最近 15 关不像的图；约 13% 的关卡重用
//      ≥100 关之前用过一次的好图，并换背景样式 + 镜像。
//   3. 组装画板（scene-boards.ts）：主体 + 外圈图案（用里面也有的颜色）+ 墙和门。
//   4. 自然顺序（naturalOrder）：用规则引擎模拟一个理想玩家，牌的大小 ≤ 现在能拆的量，按这个顺序 1 个槽位就能过。
//      再分到 4 列、按强度 p 扰动、加绑定牌。
//   5. 用 solver.rate() 打分，p 自动调整直到落进目标区间；最后加隐藏牌（只影响显示）。
//   --no-verify：用实际规则引擎模拟随机对局（可解性 = 有一局"能拆就拆"的对局赢了；
//      难度 = 带随机乱点的对局输的比例，量纲和 solver 的 score 不同），每关只取第一个可解的结果。
import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { pixelizeEmoji, rng, hashStr } from './pixelize.mjs';
import type { Art, BgStyle, Composed } from './pixelize.mjs';
import { loadPool, sigDist, ROOT } from './pool.mjs';
import type { PoolEntry } from './pool.mjs';
import { Game } from '../src/core/game.ts';
import { encodeCells, validateLevel } from '../src/core/level.ts';
import type { LevelData, LevelsFile, Tile } from '../src/core/types.ts';
import { composeScene, minimumColorDistance } from './scene-boards.ts';
import type { BoardShape, RimMode, Variant, WallLayout } from './scene-boards.ts';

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

const SLOTS = Number(argVal('--slots') ?? 5);
const COLUMNS = 4;
const MAX_COLORS = 11;
const REPEAT_GAP = 100;
const BATCH_SIZE = 4;
const MAX_ATTEMPTS = 20; // 每张候选图最多试多少次扰动
const MAX_ART_ATTEMPTS = 16;
const SOLVER_MAX_NODES = Number(argVal('--nodes') ?? 20_000);
// 难度区间（1 - 贪心胜率）：0.55–0.8 = 一个"能拆就拆"、不往后看的玩家 20%–45% 能过
const BAND = [Number(argVal('--lo') ?? 0.55), Number(argVal('--hi') ?? 0.8)] as const;
const MAX_TILE = 30; // 每张牌最多 30 块：一关五六十张牌，每一步都要想
/** 固定扰动强度（调参用）：给了就不自动调 p，也不卡难度区间 */
const FIXED_P = argVal('--p') === undefined ? null : Number(argVal('--p'));

// ------------------------------------------------------------ 小工具
type Rand = () => number;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const randInt = (rand: Rand, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1)); // 含两端
function pickWeighted<T>(items: T[], weights: number[], rand: Rand): T {
  const total = weights.reduce((a, b) => a + b, 0);
  let r = rand() * total;
  for (let k = 0; k < items.length; k++) { r -= weights[k]; if (r <= 0) return items[k]; }
  return items[items.length - 1];
}
const round3 = (v: number) => Math.round(v * 1000) / 1000;

/** 一局随机对局。eps = 不管能不能拆、随便点的概率；返回是否赢。 */
function playout(level: LevelData, rand: Rand, eps: number): boolean {
  const game = new Game(level);
  game.recordUndo = false;
  game.settle();
  while (game.status() === 'playing') {
    const options = game.columns().map((_, c) => c).filter((c) => game.canPick(c));
    const active = options.filter((c) => game.pickGroup(c)!.some((col) => {
      const color = game.columns()[col][0].color;
      for (let i = 0; i < game.w * game.h; i++) if (game.cell(i) === color && game.isExposed(i)) return true;
      return false;
    }));
    const pool = active.length > 0 && rand() >= eps ? active : options;
    game.pick(pool[Math.floor(rand() * pool.length)]);
    game.settle();
  }
  return game.status() === 'won';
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

/** 现在每种颜色"只靠这种颜色"能拆掉多少块：从露出来的同色方块出发、只穿过同色方块的连通块大小 */
function drainable(g: Game, nColors: number): number[] {
  const { w, h } = g;
  const n = w * h;
  const out = new Array(nColors).fill(0);
  const seen = new Uint8Array(n);
  const q: number[] = [];
  for (let i = 0; i < n; i++) {
    const c = g.cell(i);
    if (c < 0 || seen[i] || !g.isExposed(i)) continue;
    seen[i] = 1; q.push(i);
    while (q.length) {
      const k = q.pop()!, x = k % w;
      out[c]++;
      for (const j of [k - w, x > 0 ? k - 1 : -1, x < w - 1 ? k + 1 : -1, k + w]) {
        if (j >= 0 && j < n && !seen[j] && g.cell(j) === c) { seen[j] = 1; q.push(j); }
      }
    }
  }
  return out;
}

/**
 * 自然顺序：用规则引擎模拟一个理想玩家拆图（1 个槽位）。每一步从"现在露出来的颜色"里按可拆量加权随机选一种，
 * 出它计划中的下一张牌；牌的大小不超过"现在只靠这种颜色就能拆掉的块数"（不够就先出一张小的，余下的留到后面）。
 * 拆哪几块由引擎决定，所以这个顺序在真实规则下 1 个槽位一定能过。
 */
function naturalOrder(base: Omit<LevelData, 'columns' | 'difficulty'>, rand: Rand): Tile[] {
  const P = base.palette.length;
  const g = new Game({ ...base, columns: [[]], slots: 1, difficulty: 0 });
  g.recordUndo = false;
  g.settle();
  const queue = g.columns()[0] as Tile[];
  const counts = new Array(P).fill(0);
  for (let i = 0; i < g.w * g.h; i++) if (g.cell(i) >= 0) counts[g.cell(i)]++;
  const plan = counts.map((n) => splitVaried(n, MAX_TILE, rand));
  const seq: Tile[] = [];
  while (g.remainingBlocks() > 0) {
    const D = drainable(g, P);
    const cands: number[] = [], wts: number[] = [];
    for (let c = 0; c < P; c++) {
      if (!plan[c].length || D[c] <= 0) continue;
      const fit = Math.min(D[c], plan[c][0]) / plan[c][0];
      cands.push(c); wts.push(fit ** 3 * (0.4 + rand()) + 1e-6);
    }
    if (!cands.length) throw new Error('naturalOrder: 没有可出的牌');
    const c = pickWeighted(cands, wts, rand);
    const want = plan[c][0];
    const size = Math.min(want, D[c]);
    if (size < want) {
      // 现在只能拆一部分：先出一张小的，剩下的留给后面（太小的余数并到下一张里）
      const rest = want - size;
      if (rest < 3 && plan[c].length > 1 && plan[c][1] + rest <= MAX_TILE) { plan[c].shift(); plan[c][0] += rest; } else plan[c][0] = rest;
    } else plan[c].shift();
    const tile = { color: c, count: size };
    queue.push(tile);
    g.pick(0);
    g.settle();
    if (g.slots()[0] !== null) throw new Error('naturalOrder: 牌没有拆完');
    seq.push({ ...tile });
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

/** 隐藏牌：排在后面时看不到颜色和数量（只影响显示，不影响解法） */
function addHidden(level: LevelData, fraction: number) {
  const rand = rng(hashStr(`hidden:${level.id}`));
  for (const col of level.columns) for (let k = 1; k < col.length; k++) if (rand() < fraction) col[k].hidden = true;
}

// ------------------------------------------------------------ 关卡规划
interface Plan {
  id: number;
  board: number;
  colorsLo: number;
  colorsHi: number;
  maxTile: number;
  styles: BgStyle[];
  links: number; // 绑定牌有几对
  hidden: number; // 隐藏牌比例
  variant: Variant; // 墙型 / 画板外形 / 外圈 / 封边
}

// ------------------------------------------------------------ 画板变体：相邻两关不重复
const LAYOUT_WEIGHT: Record<WallLayout, number> = { fortress: 1, double: 1, rooms: 1, comb: 0.8, pillars: 0.7, contour: 1.4, open: 1.2 };
const SHAPE_WEIGHT: Record<BoardShape, number> = { square: 0, rounded: 1, circle: 1, octagon: 1, cross: 0.9, heart: 0.7, diamond: 0.8 };
const RIM_WEIGHT: Record<RimMode, number> = { full: 1, partial: 1.1, none: 0.8 };
const SEALS = [1, 2, 4, 8, 1 | 8, 1 | 2, 2 | 4, 4 | 8, 1 | 4, 2 | 8];
const variantMemo: Variant[] = [];

/**
 * 每关的画板变体。按关号顺序确定（同一关永远一样），并且：
 * - 墙型、外圈和上一关不同；
 * - 方形画板约 40%，不会连着三关都是方形；不是方形时和上一关的形状也不同；
 * - 方形画板约 40% 封住一两条边。
 */
function variantFor(id: number): Variant {
  if (variantMemo[id]) return variantMemo[id];
  let v: Variant;
  if (id <= 1) v = { layout: 'fortress', shape: 'square', rim: 'full', seal: 0 };
  else {
    const prev = variantFor(id - 1), prev2 = id > 2 ? variantFor(id - 2) : null;
    const rand = rng(hashStr(`variant:${id}`));
    const pick = <T extends string>(weights: Record<T, number>, avoid: T[]): T => {
      const keys = (Object.keys(weights) as T[]).filter((k) => !avoid.includes(k) && weights[k] > 0);
      return pickWeighted(keys, keys.map((k) => weights[k]), rand);
    };
    const layout = pick(LAYOUT_WEIGHT, [prev.layout]);
    const squareOk = !(prev.shape === 'square' && prev2?.shape === 'square');
    const shape: BoardShape = squareOk && rand() < 0.4 ? 'square' : pick(SHAPE_WEIGHT, [prev.shape]);
    const rim = pick(RIM_WEIGHT, [prev.rim]);
    const seal = shape === 'square' && rand() < 0.4 ? SEALS[Math.floor(rand() * SEALS.length)] : 0;
    v = { layout, shape, rim, seal };
  }
  variantMemo[id] = v;
  return v;
}

// 全程同一难度：画板、绑定牌、隐藏牌都只是每关随机一点，不随关号增长
function planLevel(id: number): Plan {
  const rand = rng(hashStr(`plan:${id}`));
  const board = id === 1 ? 36 : 32 + 2 * randInt(rand, 0, 4);
  return {
    id, board, colorsLo: 7, colorsHi: 9, maxTile: MAX_TILE,
    styles: ['ground', 'bands', 'stripes', 'clouds', 'patches', 'solid'],
    links: randInt(rand, 1, 3),
    hidden: 0.2 + 0.15 * rand(),
    variant: variantFor(id),
  };
}

const STYLE_WEIGHT: Record<BgStyle, number> = { solid: 0.6, ground: 1.4, bands: 1.2, stripes: 0.8, checker: 0, clouds: 1.3, patches: 1.2, rings: 0 };
const CAT_QUALITY: Record<string, number> = {
  'Animals & Nature': 1, 'Food & Drink': 1, Activities: 0.85, 'Travel & Places': 0.8, Objects: 0.7, 'Smileys & Emotion': 0.3, Symbols: 0.4,
};

// ------------------------------------------------------------ 选图 + 像素化
interface PoolItem extends PoolEntry { natK: number; quality: number; uses: { id: number; variant: string; style: BgStyle; mirror: boolean }[] }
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
const buildLog = { few: 0, many: 0, close: 0, ok: 0 };
process.on('exit', () => { if (process.env.DEBUG_BUILD && isMainThread) console.log('tryBuild', buildLog); });
function tryBuild(item: PoolItem, plan: Plan, style: BgStyle, mirror: boolean, rand: Rand): Composed | null {
  const maxColors = randInt(rand, 5, 7);
  for (const mergeDist of [0.085, 0.1]) {
    const comp = composeScene((size) => art(item, size, maxColors, mergeDist), {
      board: plan.board, style, mirror, id: plan.id, seed: hashStr(`bg:${plan.id}:${item.e.short_name}`), variant: plan.variant,
    });
    const k = comp.palette.length;
    const md = minimumColorDistance(comp.palette);
    if (process.env.DEBUG_BUILD) buildLog[k < plan.colorsLo ? 'few' : k > plan.colorsHi ? 'many' : md < 0.085 ? 'close' : 'ok']++;
    if (k >= plan.colorsLo && k <= plan.colorsHi && md >= 0.085) return comp;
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
  pick(plan: Plan, attempted: ReadonlySet<PoolItem>): Built {
    if (plan.id === 1 && attempted.size === 0) {
      const item = this.items.find(({ e }) => e.short_name === 'strawberry');
      if (!item) throw new Error('缺少草莓素材记录');
      // 第 1 关固定用草莓，和别的关一样组装
      const comp = tryBuild(item, plan, 'clouds', false, rng(hashStr('pick:1')));
      if (!comp) throw new Error('第 1 关草莓做不出合适的画板');
      return this.commit(plan, { item, comp, style: 'clouds', mirror: false, repeat: false });
    }
    const nearby = this.recent.filter((r) => Math.abs(plan.id - r.id) <= 15);
    const tooClose = (item: PoolItem) => nearby.some((r) =>
      r.item === item ||
      (Math.abs(plan.id - r.id) <= 2 && r.item.e.subcategory === item.e.subcategory) ||
      sigDist(r.item.sig, item.sig) < 0.13,
    );
    const rand = rng(hashStr(`pick:${plan.id}`));
    const styleFor = (avoid?: BgStyle) => {
      const st = plan.styles.filter((s) => s !== avoid);
      const list = st.length ? st : plan.styles;
      return pickWeighted(list, list.map((s) => STYLE_WEIGHT[s]), rand);
    };

    const cost = (it: PoolItem, need: number) =>
      (it.natK >= need ? (it.natK - need) * 0.5 : (need - it.natK) * 1.6) + (1 - it.quality) * 3 + rand() * 1.4;

    // 少量重复：≥100 关之前用过一次的好图，换个变体再用
    const wantRepeat = plan.id > REPEAT_GAP + 20 && this.repeats < this.repeatTarget && rand() < 0.2;
    if (wantRepeat) {
      const cands = this.items.filter((it) => !attempted.has(it) && it.uses.length === 1 && plan.id - it.uses[0].id >= REPEAT_GAP && it.quality >= 0.8 && !tooClose(it));
      const scored = cands.map((it) => ({ it, c: cost(it, 5) })).sort((a, b) => a.c - b.c).slice(0, 6);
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
      const need = 5;
      const cands = this.items.filter((it) => !attempted.has(it) && it.uses.length === 0 && !tooClose(it));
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
    return b;
  }
  /** 回滚最近一次选择（这张图做不出可解的关卡时） */
  undo(plan: Plan, b: Built) {
    b.item.uses = b.item.uses.filter((u) => u.id !== plan.id);
    if (b.repeat) this.repeats--;
    this.recent = this.recent.filter((r) => r.id !== plan.id);
  }
}

// ------------------------------------------------------------ 打分
interface Score { solvable: boolean; score: number; timedOut: boolean; nodes: number }
type RateFn = (level: LevelData) => Score;

function proxyRate(level: LevelData): Score {
  const rand = rng(hashStr(`proxy:${level.id}:${JSON.stringify(level.columns).length}`) ^ level.columns.flat().reduce((a, t) => a * 31 + t.count + t.color * 7, 7));
  let solvable = false;
  for (let k = 0; k < 10 && !solvable; k++) solvable = playout(level, rand, 0);
  if (!solvable) return { solvable: false, score: 1, timedOut: false, nodes: 0 };
  let lost = 0;
  const N = 16;
  for (let k = 0; k < N; k++) if (!playout(level, rand, 0.3)) lost++;
  return { solvable: true, score: lost / N, timedOut: false, nodes: 0 };
}

/**
 * 难度 = 1 - "能拆就拆"贪心玩家的胜率（GREEDY_RUNS 局，种子固定）。
 * 求解器（solver.rate 的 score）在这种大画板上基本分不出高低，所以只用 solve() 保证一定有解：
 * 搜索超时也算不合格（不确定能不能过的关卡不要）。
 */
async function solverRate(): Promise<RateFn> {
  const { solve } = await import('../src/core/solver.ts');
  return (level) => {
    const r = solve(level, { maxNodes: SOLVER_MAX_NODES });
    if (!r.solvable) return { solvable: false, score: 1, timedOut: r.timedOut, nodes: r.nodes };
    return { solvable: true, score: 1 - greedyWinRate(level), timedOut: false, nodes: r.nodes };
  };
}

const GREEDY_RUNS = 48;
function greedyWinRate(level: LevelData, runs = GREEDY_RUNS): number {
  const rand = rng(hashStr(`greedy:${level.id}`));
  let won = 0;
  for (let k = 0; k < runs; k++) if (playout(level, rand, 0)) won++;
  return won / runs;
}

// ------------------------------------------------------------ 主流程
interface Stats { attempts: number; unsolvable: number; timedOut: number; outOfBand: number; repicks: number; solverMs: number }
const emptyStats = (): Stats => ({ attempts: 0, unsolvable: 0, timedOut: 0, outOfBand: 0, repicks: 0, solverMs: 0 });

interface Made { level: LevelData; tries: number; p: number }
interface OrderJob { plan: Plan; comp: Composed; name: string }
interface OrderResult { made: Made | null; stats: Stats }

function makeOrder({ plan, comp, name }: OrderJob, rateFn: RateFn, stats: Stats): Made | null {
  const base: Omit<LevelData, 'columns' | 'difficulty'> = {
    id: plan.id, name, w: comp.w, h: comp.h, palette: comp.palette, cells: encodeCells(comp.cells), slots: SLOTS,
  };
  const [lo, hi] = BAND;
  const mid = (lo + hi) / 2;
  let best: { made: Made; d: number } | null = null;
  // 扰动强度：从经验值开始，按结果加减调整（墙多的画板 p=0 就够难，墙少的要多打乱一些）
  let pc = FIXED_P ?? 0.3;
  const attempts = FIXED_P !== null ? 1 : VERIFY ? MAX_ATTEMPTS : 4;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const rand = rng(hashStr(`order:${plan.id}:${name}:${attempt}`));
    const natural = dealColumns(naturalOrder(base, rand), rand);
    const p = FIXED_P ?? clamp(pc * (0.8 + 0.4 * rand()), 0, 6);
    const level: LevelData = { ...base, columns: addLinks(perturb(natural, p, rand), plan.links, rand), difficulty: 0 };
    const t0 = performance.now();
    const r = rateFn(level);
    stats.solverMs += performance.now() - t0;
    stats.attempts++;
    if (r.timedOut) stats.timedOut++;
    if (!r.solvable) { stats.unsolvable++; pc = Math.max(0, pc - 0.15); continue; }
    level.difficulty = round3(r.score);
    const d = r.score < lo ? lo - r.score : r.score > hi ? r.score - hi : 0;
    const made = { level, tries: attempt + 1, p };
    if (!best || d < best.d || (d === best.d && Math.abs(r.score - mid) < Math.abs(best.made.level.difficulty - mid))) best = { made, d };
    if (FIXED_P !== null || !VERIFY || d === 0) break;
    // 太简单 → 多打乱；太难 → 少打乱（p 可以降到 0：完全按自然顺序）
    pc = r.score < lo ? clamp(pc + 0.1 + pc * 0.3, 0, 6) : Math.max(0, pc - 0.1 - pc * 0.3);
  }
  if (!best) return null;
  if (best.d > 0) stats.outOfBand++;
  // 差得太远就换一张图
  return FIXED_P !== null || best.d <= 0.06 ? best.made : null;
}

async function gradeInWorker(worker: Worker, job: OrderJob): Promise<OrderResult> {
  const received = once(worker, 'message');
  worker.postMessage(job);
  const [result] = await received;
  return result as OrderResult;
}

async function main() {
  const T0 = performance.now();
  const stats = emptyStats();
  console.log(`生成 ${COUNT} 关 → ${path.relative(ROOT, OUT)}（${VERIFY ? '用 solve() 验证可解 + 贪心对局定难度' : '--no-verify：用内置随机对局估计'}）`);

  // 素材池 + 每张图的"自然颜色数"（maxColors=9 时像素化出几种颜色）
  const { unique, stats: poolStats } = loadPool();
  const items: PoolItem[] = unique.map((u) => {
    const a = pixelizeEmoji(u.file, 26, { seed: hashStr(u.e.short_name), maxColors: 9 });
    const cover = u.opaque >= 0.3 && u.opaque <= 0.9 ? 0.1 : 0;
    const quality = clamp((CAT_QUALITY[u.e.category] ?? 0.6) + cover - 0.1 + 0.1 * (hashStr(`q:${u.e.short_name}`) / 2 ** 32), 0, 1);
    return { ...u, natK: a.palette.length, quality, uses: [] };
  });
  console.log(`素材池 ${items.length} 张（${((performance.now() - T0) / 1000).toFixed(1)}s）`);

  const picker = new Picker(items, COUNT);
  const levels: LevelData[] = [];
  const meta: { id: number; plan: Plan; built: Built; made: Made }[] = [];
  const workers = Array.from({ length: Math.min(COUNT, BATCH_SIZE) }, () =>
    new Worker(new URL(import.meta.url), { argv }),
  );
  try {
    // 按关号挑图，各关的牌序和评分可以并行。按关号处理固定批次，输出不受线程完成顺序影响。
    for (let start = 1; start <= COUNT; start += BATCH_SIZE) {
      const batch = workers.slice(0, COUNT - start + 1).map((worker, i) => ({
        worker,
        id: start + i,
        plan: planLevel(start + i),
        attempted: new Set<PoolItem>(),
        built: null as Built | null,
        made: null as Made | null,
      }));
      for (let pickTry = 0; pickTry < MAX_ART_ATTEMPTS; pickTry++) {
        const pending = batch.filter((entry) => !entry.made);
        if (!pending.length) break;
        const jobs = pending.map((entry) => {
          const built = picker.pick(entry.plan, entry.attempted);
          entry.built = built;
          entry.attempted.add(built.item);
          return gradeInWorker(entry.worker, { plan: entry.plan, comp: built.comp, name: built.item.e.short_name });
        });
        const results = await Promise.all(jobs);
        for (const [i, result] of results.entries()) {
          const entry = pending[i];
          entry.made = result.made;
          for (const key of Object.keys(stats) as (keyof Stats)[]) stats[key] += result.stats[key];
          if (!result.made) {
            picker.undo(entry.plan, entry.built!);
            stats.repicks++;
          }
        }
      }
      for (const { id, plan, built, made } of batch) {
        if (!made || !built) throw new Error(`第 ${id} 关生成失败`);
        addHidden(made.level, plan.hidden);
        const errs = validateLevel(made.level);
        if (errs.length) throw new Error(`第 ${id} 关数据不自洽：${errs.join('; ')}`);
        levels.push(made.level);
        meta.push({ id, plan, built, made });
        if (!QUIET && (id % 10 === 0 || id === COUNT || id <= 5)) {
          const L = made.level;
          const nT = L.columns.reduce((a, c) => a + c.length, 0);
          console.log(`[${String(id).padStart(3)}/${COUNT}] ${((performance.now() - T0) / 1000).toFixed(1)}s  ${L.name} ${L.w}×${L.h} ${built.style}${built.mirror ? ' 镜像' : ''} ${L.palette.length}色 ${nT}张牌 `
            + `分=${L.difficulty} 目标[${BAND[0]},${BAND[1]}] p=${made.p.toFixed(2)} 试${made.tries}次`);
        }
      }
    }
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()));
  }

  // ------------------------------------------------------------ 汇总 + 自检
  const problems: string[] = [];
  const names = new Map<string, Made[]>();
  for (const m of meta) {
    const L = m.made.level;
    if (L.palette.length > MAX_COLORS) problems.push(`#${L.id} ${L.palette.length} 色`);
    if (minimumColorDistance(L.palette) < 0.085) problems.push(`#${L.id} 色板间距不足`);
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
  console.log(`尝试 ${stats.attempts} 次（不可解 ${stats.unsolvable}，超时 ${stats.timedOut}，换图 ${stats.repicks}），候选图未落进目标区间 ${stats.outOfBand} 次`);
  console.log(`打分耗时 ${(stats.solverMs / 1000).toFixed(1)}s，总耗时 ${secs.toFixed(1)}s`);
  const fmt = (xs: number[]) => xs.length ? `${Math.min(...xs).toFixed(2)}/${(xs.reduce((a, b) => a + b, 0) / xs.length).toFixed(2)}/${Math.max(...xs).toFixed(2)}` : '-';
  console.log('难度分（min/平均/max）    全部');
  for (let s = 1; s <= levels.length; s += 100) {
    const seg = meta.filter((m) => m.id >= s && m.id < s + 100);
    const tiles = seg.map((m) => m.made.level.columns.reduce((a, c) => a + c.length, 0));
    console.log(`  ${String(s).padStart(3)}-${String(Math.min(s + 99, levels.length)).padEnd(3)}  ${fmt(seg.map((m) => m.made.level.difficulty)).padEnd(17)} `
      + `画板 ${Math.min(...seg.map((m) => m.plan.board))}-${Math.max(...seg.map((m) => m.plan.board))} 牌 ${Math.min(...tiles)}-${Math.max(...tiles)}`);
  }
  const styleHist: Record<string, number> = {};
  for (const m of meta) styleHist[m.built.style] = (styleHist[m.built.style] ?? 0) + 1;
  console.log('背景', JSON.stringify(styleHist));
  if (problems.length) {
    console.log(`问题 ${problems.length} 个：`, problems.slice(0, 20));
    process.exitCode = 1;
    return;
  }
  const file: LevelsFile = { version: 1, generatedAt: new Date(0).toISOString(), levels };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(file));
  console.log('自检通过');
}

if (import.meta.main) {
  if (isMainThread) await main();
  else {
    const rateFn = VERIFY ? await solverRate() : proxyRate;
    parentPort!.on('message', (job: OrderJob) => {
      const stats = emptyStats();
      const made = makeOrder(job, rateFn, stats);
      parentPort!.postMessage({ made, stats } satisfies OrderResult);
    });
  }
}
