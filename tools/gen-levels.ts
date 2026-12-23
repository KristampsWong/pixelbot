// 离线关卡生成器：node tools/gen-levels.ts [--count N] [--out path] [--quiet] [--boards]
// 输出 public/levels.json（LevelsFile，500 关，id 1..500）。输出是确定的：同样的代码 + 同样的求解器 → 同样的文件。
//
// 流程（每一关）：
//   1. 关卡规划（planLevel）：正方形画板 36–38、没有石墙、10–15 色，500 关全程同一个难度目标（不做从易到难）。
//   2. 选图（Picker）：从 emoji 素材池挑一张和最近 15 关不像的图；约 13% 的关卡重用
//      ≥100 关之前用过一次的好图，并换背景样式 + 镜像。
//   3. 组装画板（scene-boards.ts）：有明暗的大图案 + 多色渐变背景；再放锁的钥匙和木箱（placeObstacles）。
//   4. 牌序（tight-order.ts）：先造一条槽位经常占着 3~4 个的解法，再发到 5 列、插锁、绑牌。解法是造出来的，一定能过。
//   5. 反复换解法、换发法（searchOrder），直到模拟玩家（players.ts）的胜率落进 GOAL。最后加隐藏牌（只影响显示）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { isMainThread, parentPort, Worker } from 'node:worker_threads';
import { pixelizeEmoji, rng, hashStr } from './pixelize.mjs';
import type { Art } from './pixelize.mjs';
import { loadPool, sigDist, ROOT } from './pool.mjs';
import type { PoolEntry } from './pool.mjs';
import { Game } from '../src/core/game.ts';
import { crateCells, encodeCells, validateLevel } from '../src/core/level.ts';
import type { Crate, Key, LevelData, LevelsFile } from '../src/core/types.ts';
import { composeScene, minimumColorDistance, MIN_DIST, SCENE_STYLES } from './scene-boards.ts';
import type { Scene, SceneStyle } from './scene-boards.ts';
import { buildSolution, deal, dealLevel, nudge } from './tight-order.ts';
import type { Base, Dealt } from './tight-order.ts';
import { playSmart, winRate } from './players.ts';

// ------------------------------------------------------------ 参数
const argv = process.argv.slice(2);
const argVal = (name: string): string | undefined => {
  const k = argv.indexOf(name);
  return k >= 0 ? argv[k + 1] : undefined;
};
const COUNT = Math.max(1, Math.min(500, Number(argVal('--count') ?? 500)));
const OUT = path.resolve(argVal('--out') ?? path.join(ROOT, 'public/levels.json'));
const BOARDS_ONLY = argv.includes('--boards'); // 只看图案：不放机关、不搜牌序，几秒钟出结果
const QUIET = argv.includes('--quiet');

/**
 * 难度目标（[最低, 最高]），都是模拟玩家（players.ts）的胜率。参照 Colony Flow 的 super hard。
 *   careful = 会看数字挑牌的人；ahead = 每步都先试一下的人；deep = 往前看两步的人（要偶尔能过，证明不是靠运气）；
 *   late = 照着解法走到一半，再交给 careful（防止过了前半局后面随便点）；
 *   used = 输的时候平均用掉了多少牌（不能一开局就输，也不能全堆在结尾）。
 */
const GOAL = { careful: [0, 0.06], ahead: [0, 0.08], deep: [0.05, 0.4], late: [0, 0.35], used: [0.3, 0.8] } as const;
/** 每关几组绑定牌 */
const LINKS = (argVal('--links') ?? '7,11').split(',').map(Number);
const SLOTS = Number(argVal('--slots') ?? 5);
const COLUMNS = 5;
const MAX_COLORS = 15;
const REPEAT_GAP = 100;
const BATCH_SIZE = 100; // 一批一起挑图（≤ REPEAT_GAP，结果和线程数无关）
const WORKERS = Number(argVal('--workers') ?? Math.max(1, os.availableParallelism() - 2));
const MAX_ART_ATTEMPTS = 16;
const MAX_TILE = 50; // 每张牌最多几块。大小混搭：小牌卡位置，大牌占时间（见 splitMixed）

// ------------------------------------------------------------ 小工具
type Rand = () => number;
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const randInt = (rand: Rand, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1)); // 含两端
const round3 = (v: number) => Math.round(v * 1000) / 1000;

const KEY_COLORS = ['#ffc21a', '#22b4f5', '#ff6fb5'];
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
  return buildSolution(out, MAX_TILE, rand) ? out : null;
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
  styles: readonly SceneStyle[];
  links: number; // 绑定牌有几组
  keys: number; // 几把锁和钥匙
  crates: number; // 几个木箱
  hidden: number; // 隐藏牌比例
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

// 全程同一难度：画板、绑定牌、隐藏牌都只是每关随机一点，不随关号增长
function planLevel(id: number): Plan {
  const rand = rng(hashStr(`plan:${id}`));
  const board = id === 1 ? 36 : 36 + 2 * randInt(rand, 0, 1);
  return {
    id, board, colorsLo: 10, colorsHi: MAX_COLORS, maxTile: MAX_TILE,
    styles: SCENE_STYLES,
    links: randInt(rand, LINKS[0], LINKS[1]),
    keys: obstaclesFor(id)[0],
    crates: obstaclesFor(id)[1],
    hidden: 0.2 + 0.15 * rand(),
  };
}

const CAT_QUALITY: Record<string, number> = {
  'Animals & Nature': 1, 'Food & Drink': 1, Activities: 0.85, 'Travel & Places': 0.8, Objects: 0.7, 'Smileys & Emotion': 0.3, Symbols: 0.4,
};

// ------------------------------------------------------------ 选图 + 像素化
interface PoolItem extends PoolEntry { natK: number; quality: number; uses: { id: number; variant: string; style: SceneStyle; mirror: boolean }[] }
interface Built { item: PoolItem; comp: Scene; style: SceneStyle; mirror: boolean; repeat: boolean }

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
const buildLog = { few: 0, ok: 0 };
process.on('exit', () => { if (process.env.DEBUG_BUILD && isMainThread) console.log('tryBuild', buildLog); });
function tryBuild(item: PoolItem, plan: Plan, style: SceneStyle, mirror: boolean, rand: Rand): Scene | null {
  const maxColors = randInt(rand, 6, 8);
  const comp = composeScene((size) => art(item, size, maxColors, 0.085), {
    board: plan.board, style, mirror, seed: hashStr(`bg:${plan.id}:${item.e.short_name}`), maxColors: plan.colorsHi,
  });
  const k = comp.palette.length;
  if (process.env.DEBUG_BUILD) buildLog[k < plan.colorsLo ? 'few' : 'ok']++;
  if (k >= plan.colorsLo) return comp;
  return null;
}

function variantKey(board: number, style: SceneStyle, mirror: boolean) { return `${board}|${style}|${mirror ? 'm' : '-'}`; }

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
      for (const style of plan.styles) {
        const comp = tryBuild(item, plan, style, false, rng(hashStr('pick:1')));
        if (comp) return this.commit(plan, { item, comp, style, mirror: false, repeat: false });
      }
      throw new Error('第 1 关草莓做不出合适的画板');
    }
    const nearby = this.recent.filter((r) => Math.abs(plan.id - r.id) <= 15);
    const tooClose = (item: PoolItem) => nearby.some((r) =>
      r.item === item ||
      (Math.abs(plan.id - r.id) <= 2 && r.item.e.subcategory === item.e.subcategory) ||
      sigDist(r.item.sig, item.sig) < 0.13,
    );
    const rand = rng(hashStr(`pick:${plan.id}`));
    const styleFor = (avoid?: SceneStyle) => {
      const st = plan.styles.filter((s) => s !== avoid);
      const list = st.length ? st : plan.styles;
      return list[randInt(rand, 0, list.length - 1)];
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

// ------------------------------------------------------------ 主流程
interface Stats { attempts: number; outOfBand: number; repicks: number }
const emptyStats = (): Stats => ({ attempts: 0, outOfBand: 0, repicks: 0 });

interface Rates { careful: number; ahead: number; deep: number; late: number; used: number }
interface Made { level: LevelData; tries: number; rates: Rates }
interface OrderJob { plan: Plan; comp: Scene; name: string }
interface OrderResult { made: Made | null; stats: Stats }

const pct = (v: number) => `${Math.round(v * 100)}%`;
const outside = (v: number, [lo, hi]: readonly [number, number]) => Math.max(0, lo - v, v - hi);
const SEARCH_STARTS = 8; // 换几次机关位置
const SEARCH_STEPS = 260;

/** 量一关有多难。先用便宜的玩家，差太远（比 best 差）就不再请贵的 */
function judge({ level, solution }: Dealt, best: number, runs: number, seed: string): { cost: number; rates: Rates } {
  const rand = rng(hashStr(`${seed}:${level.id}`));
  // 赢到这么多局，代价一定不比 best 小：提前停
  const enough = (hi: number, cost: number) => Math.ceil(((best - cost) / 2 + hi) * runs + 1e-6);
  const c = winRate(level, 'careful', runs, rand, enough(GOAL.careful[1], 0));
  const rates: Rates = { careful: c.win, ahead: 1, deep: 1, late: 1, used: c.used.length ? c.used.reduce((a, b) => a + b, 0) / c.used.length : 1 };
  let cost = 2 * outside(rates.careful, GOAL.careful) + outside(rates.used, GOAL.used);
  if (cost >= best) return { cost: cost + 3, rates };
  rates.ahead = winRate(level, 'ahead', runs, rand, enough(GOAL.ahead[1], cost)).win;
  cost += 2 * outside(rates.ahead, GOAL.ahead);
  if (cost >= best) return { cost: cost + 2, rates };
  const g = new Game(level);
  g.recordUndo = false;
  g.settle();
  for (const col of solution.slice(0, solution.length >> 1)) { g.pick(col); g.settle(); }
  let late = 0;
  for (let k = 0; k < runs; k++) if (playSmart(g, 'careful', rand).won) late++;
  rates.late = late / runs;
  cost += outside(rates.late, GOAL.late);
  if (cost >= Math.min(best, 0.5)) return { cost: cost + 1, rates };
  rates.deep = winRate(level, 'deep', runs, rand).win;
  return { cost: cost + 2 * outside(rates.deep, GOAL.deep), rates };
}

/** 换机关位置 → 换解法 → 换发法，在好的发法附近继续挪牌，直到难度落进 GOAL */
function searchOrder(plan: Plan, plain: Base, stats: Stats): Made | null {
  let tries = 0;
  for (let start = 0; start < SEARCH_STARTS; start++) {
    const rand = rng(hashStr(`search:${plan.id}:${plain.name}:${start}`));
    let base: Base | null = null;
    for (let k = 0; !base && k < 20; k++) base = placeObstacles(plain, plan, rand);
    if (!base) return null;
    const sol = buildSolution(base, MAX_TILE, rand);
    if (!sol) continue;
    let best = Infinity, at: number[][] = [], linkSeed = 1;
    for (let step = 0; step < SEARCH_STEPS; step++) {
      const fresh = step < 30;
      const nextAt = fresh ? deal(sol.seq.length, COLUMNS, rand) : nudge(at, rand);
      const nextSeed = fresh || rand() < 0.2 ? randInt(rand, 1, 1e9) : linkSeed;
      const made = dealLevel(base, sol, nextAt, plan.links, rng(nextSeed));
      if (!made || made.links < 5) continue;
      tries++; stats.attempts++;
      const j = judge(made, best, 16, `s${step}`);
      if (j.cost > best) continue;
      best = j.cost; at = nextAt; linkSeed = nextSeed;
      if (best > 0) continue;
      // 复核：换一套随机数、多玩几局，免得只是凑巧
      const check = judge(made, 1, 48, 'check').rates;
      if (check.careful > 0.12 || check.ahead > 0.15 || check.late > 0.5 || check.deep < 0.03 || check.deep > 0.5) { stats.outOfBand++; best = 0.05; continue; }
      made.level.difficulty = round3(1 - (check.careful + check.ahead + check.deep) / 3);
      return { level: made.level, tries, rates: check };
    }
    if (!at.length) continue;
  }
  return null;
}

function makeOrder({ plan, comp, name }: OrderJob, stats: Stats): Made | null {
  const base: Base = {
    id: plan.id, name, w: comp.w, h: comp.h, palette: comp.palette, cells: encodeCells(comp.cells), slots: SLOTS,
    linkHold: true,
  };
  if (BOARDS_ONLY) {
    const rand = rng(hashStr(`boards:${plan.id}`));
    const sol = buildSolution(base, MAX_TILE, rand)!;
    for (;;) {
      const made = dealLevel(base, sol, deal(sol.seq.length, COLUMNS, rand), 0, rand);
      if (made) return { level: { ...made.level, difficulty: 0.5 }, tries: 0, rates: { careful: 0, ahead: 0, deep: 0, late: 0, used: 0 } };
    }
  }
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
            + `难度=${L.difficulty} 胜率 看数字${pct(made.rates.careful)} 试一步${pct(made.rates.ahead)} 看两步${pct(made.rates.deep)} 后半局${pct(made.rates.late)} 锁${L.keys?.length ?? 0} 箱${L.crates?.length ?? 0} 绑${new Set(L.columns.flat().filter((t) => t.link).map((t) => t.link)).size}组 试${made.tries}次`);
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
    if (minimumColorDistance(L.palette) < MIN_DIST - 0.005) problems.push(`#${L.id} 色板间距不足`);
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
  console.log(`尝试 ${stats.attempts} 次（换图 ${stats.repicks}），复核没通过 ${stats.outOfBand} 次`);
  console.log(`总耗时 ${secs.toFixed(1)}s`);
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
  for (const k of ['careful', 'ahead', 'deep', 'late', 'used'] as const) console.log(`${k.padEnd(8)}${fmt(meta.map((m) => m.made.rates[k]))}`);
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
