// 离线关卡生成器：node tools/gen-levels.ts [--count N] [--out path] [--quiet]
// 输出 public/levels.json（LevelsFile，500 关，id 1..500）。输出是确定的：同样的代码 + 同样的求解器 → 同样的文件。
//
// 流程（每一关）：
//   1. 关卡规划（planLevel）：正方形画板 32–36、没有石墙、7–9 色，500 关全程同一个难度目标（不做从易到难）。
//   2. 选图（Picker）：从 emoji 素材池挑一张颜色数合适、和最近 15 关不像的图；约 13% 的关卡重用
//      ≥100 关之前用过一次的好图，并换背景样式 + 镜像。
//   3. 组装画板（scene-boards.ts）：主体 + 外圈图案；再放锁的钥匙和木箱（placeObstacles）。
//   4. 自然顺序（naturalOrder）：用规则引擎模拟一个理想玩家，牌的大小 ≤ 现在能拆的量，按这个顺序 1 个槽位就能过。
//      牌大小混搭（1~50），分到 5 列，加锁和绑定牌（2~3 张，整组一起腾出槽位，linkHold）。
//   5. 从自然顺序出发一步步换牌搜索（searchOrder），直到前半局、后半局都会卡人（GOAL），并且 solve() 证明有解。
//      最后加隐藏牌（只影响显示）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { pixelizeEmoji, rng, hashStr } from './pixelize.mjs';
import type { Art, BgStyle, Composed } from './pixelize.mjs';
import { loadPool, sigDist, ROOT } from './pool.mjs';
import type { PoolEntry } from './pool.mjs';
import { Game } from '../src/core/game.ts';
import { solve } from '../src/core/solver.ts';
import { crateCells, encodeCells, validateLevel } from '../src/core/level.ts';
import type { Crate, Key, LevelData, LevelsFile, Tile } from '../src/core/types.ts';
import { composeScene, minimumColorDistance } from './scene-boards.ts';
import type { RimMode, Variant } from './scene-boards.ts';

// ------------------------------------------------------------ 参数
const argv = process.argv.slice(2);
const argVal = (name: string): string | undefined => {
  const k = argv.indexOf(name);
  return k >= 0 ? argv[k + 1] : undefined;
};
const COUNT = Math.max(1, Math.min(500, Number(argVal('--count') ?? 500)));
const OUT = path.resolve(argVal('--out') ?? path.join(ROOT, 'public/levels.json'));
const QUIET = argv.includes('--quiet');

/**
 * 难度目标（[最低, 最高]）。win = "能拆就拆"贪心玩家的整局胜率；early = 牌还没用掉一半就输掉的比例；
 * late = 照着解法走到 50%、60%、70% 再开始乱点的平均胜率（旧关卡约 90%：过了一个难点后面随便点都行）。
 * met = 每把锁真的挡过人的对局比例（锁排到了最前面、钥匙还没拿到），取最低的那把。
 */
const GOAL = { win: [0.22, 0.42], early: [0.15, 0.35], late: [0, 0.35], met: [0.4, 1] } as const;
/** 每关几组绑定牌 */
const LINKS = (argVal('--links') ?? '5,8').split(',').map(Number);
const SLOTS = Number(argVal('--slots') ?? 5);
const COLUMNS = 5;
const MAX_COLORS = 11;
const REPEAT_GAP = 100;
const BATCH_SIZE = 50; // 一批一起挑图（≤ REPEAT_GAP，结果和线程数无关）
const WORKERS = Number(argVal('--workers') ?? Math.max(1, os.availableParallelism() - 2));
const MAX_ART_ATTEMPTS = 16;
const SOLVER_MAX_NODES = Number(argVal('--nodes') ?? 1_500); // 能解的话几十步就解出来，搜太久的不要
const MAX_TILE = 50; // 每张牌最多几块。大小混搭：小牌卡位置，大牌占时间（见 splitMixed）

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

/** 一局随机对局。eps = 不管能不能拆、随便点的概率；met 会记下挡过人的锁；返回是否赢。 */
function playout(from: LevelData | Game, rand: Rand, eps: number, met?: Set<number>): boolean {
  const game = from instanceof Game ? from : new Game(from);
  game.recordUndo = false;
  game.settle();
  while (game.status() === 'playing') {
    const options = game.columns().map((_, c) => c).filter((c) => game.canPick(c));
    const active = options.filter((c) => game.groupTiles(c)!.some(({ color }) => {
      for (let i = 0; i < game.w * game.h; i++) if (game.cell(i) === color && game.isExposed(i)) return true;
      return false;
    }));
    const pool = active.length > 0 && rand() >= eps ? active : options;
    game.pick(pool[Math.floor(rand() * pool.length)]);
    game.settle();
    if (met) for (const col of game.columns()) if (col[0]?.lock !== undefined) met.add(col[0].lock);
  }
  return game.status() === 'won';
}

// ------------------------------------------------------------ 牌：拆分 + 自然顺序 + 分列 + 扰动
/** 拆法：小（1~6）、中（8~22）、大（26~50）混着来 */
function splitMixed(n: number, max: number, rand: Rand): number[] {
  const out: number[] = [];
  while (n > 0) {
    const x = rand();
    const size = Math.min(n, max, x < 0.22 ? randInt(rand, 1, 6) : x < 0.62 ? randInt(rand, 8, 22) : randInt(rand, 26, 50));
    out.push(size);
    n -= size;
  }
  return out;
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
        if (j >= 0 && j < n && !seen[j] && g.cell(j) === c && !g.isCovered(j)) { seen[j] = 1; q.push(j); }
      }
    }
  }
  return out;
}

/**
 * 自然顺序：用规则引擎模拟一个理想玩家拆图（1 个槽位）。每一步从"现在露出来的颜色"里按可拆量加权随机选一种，
 * 出它计划中的下一张牌；牌的大小不超过"现在只靠这种颜色就能拆掉的块数"（不够就先出一张小的，余下的留到后面）。
 * 拆哪几块由引擎决定，所以这个顺序在真实规则下 1 个槽位一定能过。
 * keyAt[k]（可选，会填上）= 出完第几张牌之后拿到第 k 把钥匙。
 */
function naturalOrder(base: Omit<LevelData, 'columns' | 'difficulty'>, rand: Rand, keyAt?: number[]): Tile[] {
  const P = base.palette.length;
  const g = new Game({ ...base, columns: [[]], slots: 1, difficulty: 0 });
  g.recordUndo = false;
  g.settle();
  const queue = g.columns()[0] as Tile[];
  const counts = new Array(P).fill(0);
  for (let i = 0; i < g.w * g.h; i++) if (g.cell(i) >= 0) counts[g.cell(i)]++;
  const plan = counts.map((n) => splitMixed(n, MAX_TILE, rand));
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
    if (keyAt) base.keys?.forEach((_, k) => { if (keyAt[k] === undefined && !g.keyWaiting(k)) keyAt[k] = seq.length; });
  }
  return seq;
}

/** 按顺序分到各列：每列保持相对顺序（所以按原序列点一定能点到），长度差 ≤ 2 */
function dealColumns(seq: Tile[], rand: Rand, order?: number[][]): Tile[][] {
  const cols: Tile[][] = Array.from({ length: COLUMNS }, () => []);
  for (const [i, t] of seq.entries()) {
    const min = Math.min(...cols.map((c) => c.length));
    const loose = rand() < 0.25;
    const ok = cols.map((_, k) => k).filter((k) => cols[k].length <= min + (loose ? 1 : 0));
    const k = ok[Math.floor(rand() * ok.length)];
    cols[k].push({ ...t });
    order?.[k].push(i);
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

/** 绑定：左右两张、上下两张、三张（上下一串 / 左右一排 / 拐角）混着来，从浅到深铺开 */
function addGroups(cols: Tile[][], n: number, triples: number, rand: Rand): Tile[][] {
  const out = cols.map((c) => c.map((t) => ({ ...t })));
  const SHAPES2 = [[[0, 0], [1, 0]], [[0, 0], [0, 1]], [[0, 0], [0, 1]]];
  const SHAPES3 = [[[0, 0], [0, 1], [0, 2]], [[0, 0], [1, 0], [2, 0]], [[0, 0], [0, 1], [1, 1]]];
  const rows = Math.max(...out.map((c) => c.length));
  const three = new Set<number>();
  while (three.size < Math.min(triples, n)) three.add(randInt(rand, 0, n - 1));
  for (let id = 1; id <= n; id++) {
    const list = three.has(id - 1) ? SHAPES3 : SHAPES2;
    for (let t = 0; t < 30; t++) {
      const shape = list[randInt(rand, 0, list.length - 1)];
      const c0 = randInt(rand, 0, COLUMNS - 1), r0 = Math.floor(((id - 1 + rand()) * rows) / n);
      const at = shape.map(([c, r]) => out[c0 + c]?.[r0 + r]);
      if (at.some((x) => !x || x.link !== undefined || x.lock !== undefined)) continue;
      for (const x of at) x!.link = id;
      break;
    }
  }
  return out;
}

const KEY_COLORS = ['#ffc21a', '#22b4f5', '#ff6fb5'];
type Base = Omit<LevelData, 'columns' | 'difficulty'>;
/**
 * 机关：在画板里挖出放钥匙的 2×3 格（埋在离边远的地方），再用木箱盖住几块长方形。
 * 木箱要的数量只算箱子外面的方块。放不下 / 某种颜色被挖没了 / 理想玩家也拆不完时返回 null。
 */
function placeObstacles(base: Base, plan: Plan, rand: Rand): Base | null {
  const { w, h } = base;
  const cells = [...base.cells];
  const used = new Set<number>();
  const rect = (x: number, y: number, rw: number, rh: number) => crateCells({ x, y, w: rw, h: rh, color: 0, need: 0 }, w);
  const place = (rw: number, rh: number, edge: number, gap: number): { x: number; y: number } | null => {
    for (let t = 0; t < 200; t++) {
      const x = randInt(rand, edge, w - edge - rw), y = randInt(rand, edge, h - edge - rh);
      if (rect(x, y, rw, rh).some((c) => !/[0-9a-z]/.test(cells[c]))) continue;
      // 和别的机关隔开几格
      const near = [...used].some((c) => c % w >= x - gap && c % w < x + rw + gap && Math.floor(c / w) >= y - gap && Math.floor(c / w) < y + rh + gap);
      if (!near) return { x, y };
    }
    return null;
  };
  const crates: Crate[] = [];
  for (let k = 0; k < plan.crates; k++) {
    const rw = randInt(rand, 7, 11), rh = randInt(rand, 6, 9);
    const at = place(rw, rh, 0, 3);
    if (!at) return null;
    crates.push({ ...at, w: rw, h: rh, color: 0, need: 0 });
    for (const c of rect(at.x, at.y, rw, rh)) used.add(c);
  }
  const keys: Key[] = [];
  for (let k = 0; k < plan.keys; k++) {
    const at = place(2, 3, Math.round(w * (0.18 + 0.1 * rand())), 2);
    if (!at) return null;
    const own = rect(at.x, at.y, 2, 3);
    for (const c of own) { cells[c] = '#'; used.add(c); }
    keys.push({ cells: own, hex: KEY_COLORS[(k + plan.id) % KEY_COLORS.length] });
  }
  const P = base.palette.length;
  const total = new Array(P).fill(0), outside = new Array(P).fill(0);
  const under = new Set(crates.flatMap((b) => crateCells(b, w)));
  cells.forEach((ch, i) => { if (ch === '#' || ch === '.') return; const c = parseInt(ch, 36); total[c]++; if (!under.has(i)) outside[c]++; });
  if (total.some((n) => n === 0)) return null;
  const free = outside.map((_, c) => c).filter((c) => outside[c] >= 8);
  for (const b of crates) {
    if (!free.length) return null;
    b.color = free.splice(randInt(rand, 0, free.length - 1), 1)[0];
    b.need = Math.max(4, Math.round(outside[b.color] * (0.3 + 0.35 * rand())));
  }
  const out: Base = { ...base, cells: cells.join(''), ...(keys.length ? { keys } : {}), ...(crates.length ? { crates } : {}) };
  try { naturalOrder(out, rand); } catch { return null; }
  return out;
}

/** 开局牌序：自然顺序 → 分列 → 打乱 p → 每把锁插在"理想玩家拿到钥匙之后才要用的牌"前面 → 绑定 */
function startOrder(base: Base, plan: Plan, p: number, rand: Rand): Tile[][] {
  const keyAt: number[] = [];
  const order: number[][] = Array.from({ length: COLUMNS }, () => []);
  const natural = dealColumns(naturalOrder(base, rand, keyAt), rand, order);
  const cols = perturb(natural, p, rand);
  const taken = new Set<number>();
  keyAt.forEach((time, k) => {
    // 锁后面至少留 3 张牌；每列最多一把锁
    const at = order.map((list, c) => ({ c, pos: list.filter((i) => i < time).length })).filter(({ c, pos }) => !taken.has(c) && order[c].length - pos >= 3);
    const pool = at.length ? at : order.map((list, c) => ({ c, pos: list.length - 3 })).filter(({ c }) => !taken.has(c));
    const { c, pos } = pool[randInt(rand, 0, pool.length - 1)];
    taken.add(c);
    cols[c].splice(Math.max(1, pos), 0, { color: 0, count: 0, lock: k });
  });
  return addGroups(cols, plan.links, plan.triples, rand);
}

/** 隐藏牌：排在后面时看不到颜色和数量（只影响显示，不影响解法） */
function addHidden(level: LevelData, fraction: number) {
  const rand = rng(hashStr(`hidden:${level.id}`));
  for (const col of level.columns) for (let k = 1; k < col.length; k++) if (rand() < fraction && col[k].lock === undefined) col[k].hidden = true;
}

// ------------------------------------------------------------ 关卡规划
interface Plan {
  id: number;
  board: number;
  colorsLo: number;
  colorsHi: number;
  maxTile: number;
  styles: BgStyle[];
  links: number; // 绑定牌有几组
  triples: number; // 其中几组是三张
  keys: number; // 几把锁和钥匙
  crates: number; // 几个木箱
  hidden: number; // 隐藏牌比例
  variant: Variant; // 墙型 / 画板外形 / 外圈 / 封边
}

/** 前 10 关的 [锁, 木箱] 数：先各出现一次，再叠着来；之后每关从 LATER_OBSTACLES 里挑，和上一关不同 */
const FIRST_OBSTACLES = [[1, 0], [0, 1], [1, 1], [2, 0], [1, 1], [2, 1], [1, 2], [2, 1], [1, 2], [2, 2]];
const LATER_OBSTACLES = [[1, 1], [2, 0], [0, 2], [2, 1], [1, 2], [2, 2]];
const obstacleMemo: number[] = [];
function obstaclesFor(id: number): number[] {
  if (id <= FIRST_OBSTACLES.length) return FIRST_OBSTACLES[id - 1];
  for (let k = FIRST_OBSTACLES.length + 1; k <= id; k++) {
    if (obstacleMemo[k] !== undefined) continue;
    const list = LATER_OBSTACLES.map((_, i) => i).filter((i) => i !== obstacleMemo[k - 1]);
    obstacleMemo[k] = list[randInt(rng(hashStr(`obstacles:${k}`)), 0, list.length - 1)];
  }
  return LATER_OBSTACLES[obstacleMemo[id]];
}

/** 画板一律是完整的正方形，没有石墙；外圈和相邻的关不总一样 */
function variantFor(id: number): Variant {
  const rand = rng(hashStr(`variant:${id}`));
  const rims: RimMode[] = ['none', 'full', 'partial'];
  return { layout: 'none', shape: 'square', rim: rims[(id + (rand() < 0.5 ? 1 : 0)) % 3], seal: 0 };
}

// 全程同一难度：画板、绑定牌、隐藏牌都只是每关随机一点，不随关号增长
function planLevel(id: number): Plan {
  const rand = rng(hashStr(`plan:${id}`));
  const board = id === 1 ? 36 : 32 + 2 * randInt(rand, 0, 2);
  return {
    id, board, colorsLo: 7, colorsHi: 9, maxTile: MAX_TILE,
    styles: ['ground', 'bands', 'stripes', 'clouds', 'patches', 'solid'],
    links: randInt(rand, LINKS[0], LINKS[1]),
    triples: randInt(rand, 1, 2),
    keys: obstaclesFor(id)[0],
    crates: obstaclesFor(id)[1],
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
/** win = 胜率；early = 牌还没用掉一半就输了的比例；met 见 GOAL */
function greedyRuns(level: LevelData, runs: number, seed = 'greedy'): { win: number; early: number; met: number } {
  const rand = rng(hashStr(`${seed}:${level.id}`));
  const tiles = level.columns.reduce((a, c) => a + c.length, 0);
  let won = 0, early = 0;
  const metCount = (level.keys ?? []).map(() => 0);
  for (let k = 0; k < runs; k++) {
    const g = new Game(level);
    const met = new Set<number>();
    if (playout(g, rand, 0, met)) won++;
    else if (g.columns().reduce((a, c) => a + c.length, 0) > tiles / 2) early++;
    for (const m of met) metCount[m]++;
  }
  return { win: won / runs, early: early / runs, met: Math.min(1, ...metCount.map((m) => m / runs)) };
}

const LATE_RUNS = 32;
/** 照着解法走到 50%、60%、70%，再从那里开始乱点，平均有多少能过 */
function lateWinRate(level: LevelData, solution: number[], seed = 'late'): number {
  const rand = rng(hashStr(`${seed}:${level.id}`));
  const g = new Game(level);
  g.recordUndo = false;
  g.settle();
  const stops = [0.5, 0.6, 0.7].map((f) => Math.floor(f * solution.length));
  let won = 0;
  for (let t = 0; t <= stops[2]; t++) {
    if (stops.includes(t)) for (let k = 0; k < LATE_RUNS; k++) if (playout(g.clone(), rand, 1)) won++;
    g.pick(solution[t]);
    g.settle();
  }
  return won / (LATE_RUNS * stops.length);
}

// ------------------------------------------------------------ 主流程
interface Stats { attempts: number; unsolvable: number; timedOut: number; outOfBand: number; repicks: number; solverMs: number }
const emptyStats = (): Stats => ({ attempts: 0, unsolvable: 0, timedOut: 0, outOfBand: 0, repicks: 0, solverMs: 0 });

interface Made { level: LevelData; tries: number; late: number }
interface OrderJob { plan: Plan; comp: Composed; name: string }
interface OrderResult { made: Made | null; stats: Stats }

const outside = (v: number, [lo, hi]: readonly [number, number]) => Math.max(0, lo - v, v - hi);
const SEARCH_STARTS = 4;
const SEARCH_STEPS = 450;

/**
 * 牌序：从打乱过的自然顺序出发，每次随便换几张牌（或在同色的两张牌之间挪几块），
 * 只留下"仍然有解、并且离 GOAL 更近"的改动。画板没有墙时随机打乱几乎不影响胜率，要这样找才难得起来。
 */
function searchOrder(plan: Plan, plain: Base, stats: Stats): Made | null {
  type Judged = { cost: number; win: number };
  const judge = (columns: Tile[][], best: number): Judged | null => {
    const level: LevelData = { ...base, columns, difficulty: 0 };
    stats.attempts++;
    const t0 = performance.now();
    const r = solve(level, { maxNodes: SOLVER_MAX_NODES });
    stats.solverMs += performance.now() - t0;
    if (!r.solution) { stats.unsolvable++; if (r.timedOut) stats.timedOut++; return null; }
    const { win, early, met } = greedyRuns(level, 32);
    let cost = 2 * outside(win, GOAL.win) + 1.5 * outside(early, GOAL.early) + outside(met, GOAL.met);
    if (cost < best) cost += 1.2 * outside(lateWinRate(level, r.solution), GOAL.late);
    return { cost, win };
  };
  let tries = 0;
  let base = plain;
  for (let start = 0; start < SEARCH_STARTS; start++) {
    const rand = rng(hashStr(`search:${plan.id}:${plain.name}:${start}`));
    let placed: Base | null = null;
    for (let k = 0; !placed && k < 20; k++) placed = placeObstacles(plain, plan, rand);
    if (!placed) return null;
    base = placed;
    let cur: Tile[][] = [];
    let best: Judged | null = null;
    for (let k = 0; !best && k < 16; k++) {
      cur = startOrder(base, plan, k < 3 ? 1.2 : k < 7 ? 0.5 : k < 11 ? 0.2 : 0, rand);
      best = judge(cur, Infinity);
    }
    if (!best) continue;
    for (let step = 0; step < SEARCH_STEPS && best.cost > 0; step++) {
      tries++;
      const next = cur.map((c) => c.map((t) => ({ ...t })));
      for (let m = randInt(rand, 1, 3); m > 0; m--) {
        const a = next[randInt(rand, 0, COLUMNS - 1)], b = next[randInt(rand, 0, COLUMNS - 1)];
        const p = a[randInt(rand, 0, a.length - 1)], q = b[randInt(rand, 0, b.length - 1)];
        if (p === q) continue;
        if (p.lock !== undefined || q.lock !== undefined) {
          // 锁：在自己那一列里前后挪一张（不插进上下绑定的牌中间，不挪到最前面）
          const col = p.lock !== undefined ? a : b, i = col.indexOf(p.lock !== undefined ? p : q), j = i + (rand() < 0.5 ? -1 : 1);
          if (j < 1 || j > col.length - 4 || col[j].lock !== undefined) continue;
          const beyond = col[j + (j - i)];
          if (col[j].link !== undefined && beyond?.link === col[j].link) continue;
          [col[i], col[j]] = [col[j], col[i]];
          continue;
        }
        if (p.color === q.color && rand() < 0.25) {
          const move = Math.min(MAX_TILE - p.count, q.count - 1, randInt(rand, 1, 16));
          if (move > 0) { p.count += move; q.count -= move; }
        } else {
          // 只换颜色和数量，绑定留在原位
          [p.color, q.color] = [q.color, p.color];
          [p.count, q.count] = [q.count, p.count];
        }
      }
      const j = judge(next, best.cost);
      if (j && j.cost <= best.cost) { best = j; cur = next; }
    }
    if (best.cost > 0) continue;
    // 复核：换一套随机数再量，免得只是凑巧在搜索用的那几局里难
    const level: LevelData = { ...base, columns: cur, difficulty: 0 };
    const check = greedyRuns(level, 128, 'check');
    const late = lateWinRate(level, solve(level, { maxNodes: SOLVER_MAX_NODES }).solution!, 'check-late');
    if (outside(check.win, [0.17, 0.47]) || outside(check.early, [0.1, 0.42]) || late > 0.45 || check.met < 0.3) { stats.outOfBand++; continue; }
    level.difficulty = round3(1 - check.win);
    return { level, tries, late };
  }
  return null;
}

function makeOrder({ plan, comp, name }: OrderJob, stats: Stats): Made | null {
  const base: Omit<LevelData, 'columns' | 'difficulty'> = {
    id: plan.id, name, w: comp.w, h: comp.h, palette: comp.palette, cells: encodeCells(comp.cells), slots: SLOTS,
    linkHold: true,
  };
  return searchOrder(plan, base, stats);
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
  console.log(`生成 ${COUNT} 关 → ${path.relative(ROOT, OUT)}`);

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
  const workers = Array.from({ length: Math.min(COUNT, WORKERS) }, () =>
    new Worker(new URL(import.meta.url), { argv }),
  );
  /** 空出来的线程马上接下一关；结果按提交顺序返回 */
  const runJobs = async (jobs: OrderJob[]): Promise<OrderResult[]> => {
    const results: OrderResult[] = [];
    let next = 0;
    await Promise.all(workers.map(async (worker) => {
      while (next < jobs.length) { const k = next++; results[k] = await gradeInWorker(worker, jobs[k]); }
    }));
    return results;
  };
  try {
    // 按关号挑图，各关的牌序和评分可以并行。按关号处理固定批次，输出不受线程完成顺序影响。
    for (let start = 1; start <= COUNT; start += BATCH_SIZE) {
      const batch = Array.from({ length: Math.min(BATCH_SIZE, COUNT - start + 1) }, (_, i) => ({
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
          return { plan: entry.plan, comp: built.comp, name: built.item.e.short_name };
        });
        const results = await runJobs(jobs);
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
            + `分=${L.difficulty} 后半局乱点${Math.round(made.late * 100)}% 锁${L.keys?.length ?? 0} 箱${L.crates?.length ?? 0} 绑${new Set(L.columns.flat().filter((t) => t.link).map((t) => t.link)).size}组 试${made.tries}次`);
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
  const lates = meta.map((m) => m.made.late);
  console.log(`从 50~70% 处开始乱点的胜率 ${fmt(lates)}`);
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
    parentPort!.on('message', (job: OrderJob) => {
      const stats = emptyStats();
      const made = makeOrder(job, stats);
      parentPort!.postMessage({ made, stats } satisfies OrderResult);
    });
  }
}
