// 离线关卡生成器：node tools/gen-levels.ts [--no-verify] [--count N] [--out path] [--quiet]
// 输出 public/levels.json（LevelsFile，500 关，id 1..500）。输出是确定的：同样的代码 + 同样的求解器 → 同样的文件。
//
// 流程（每一关）：
//   1. 关卡规划（planLevel）：独立挑选画板尺寸和颜色，各关使用同一难度区间。
//   2. 选图（Picker）：从 emoji 素材池挑一张颜色数合适、和最近 15 关不像的图；约 13% 的关卡重用
//      ≥100 关之前用过一次的好图，并换背景样式 + 镜像。
//   3. 用高辨识度的色板组装主体和分层边框，让边缘与内部的同色方块分区。
//   4. 按每个颜色的方块总数拆分，独立洗牌后分到 4 列。
//   5. 用 solver.rate() 验证可解性，优先选择落在目标区间的牌序。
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
import type { Rating } from '../src/core/solver.ts';
import { composeScene, minimumColorDistance, strawberryBasket } from './scene-boards.ts';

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
const BATCH_SIZE = 4;
const MAX_ATTEMPTS = 36; // 每张候选图最多试多少次牌序
const MAX_ART_ATTEMPTS = 12;
const SOLVER_MAX_NODES = 480;
const BAND = [0.56, 0.65] as const;
const TILE_SIZES = [56, 72, 88, 104, 120, 150, 175, 200] as const;
const SCENE_TILE_SIZES = [200, 175, 150, 120, 185, 104, 150, 88] as const;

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

function shuffleDeck(deck: Tile[], rand: Rand) {
  for (let i = deck.length - 1; i > 0; i--) {
    const j = randInt(rand, 0, i);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
}

// ------------------------------------------------------------ 关卡规划
interface Plan {
  id: number;
  board: number;
  colorsLo: number;
  colorsHi: number;
  maxTile: number;
  styles: BgStyle[];
}

function planLevel(id: number): Plan {
  const rand = rng(hashStr(`plan:${id}`));
  const board = id === 1 ? 36 : 32 + 2 * randInt(rand, 0, 4);
  return {
    id, board, colorsLo: 9, colorsHi: 10,
    maxTile: TILE_SIZES[TILE_SIZES.length - 1],
    styles: ['solid', 'ground', 'bands', 'stripes', 'checker', 'clouds', 'patches', 'rings'],
  };
}

const STYLE_WEIGHT: Record<BgStyle, number> = { solid: 1, ground: 1.4, bands: 1.2, stripes: 1, checker: 1, clouds: 1.2, patches: 1.6, rings: 0.6 };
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
function tryBuild(item: PoolItem, plan: Plan, style: BgStyle, mirror: boolean, rand: Rand): Composed | null {
  const artSize = plan.board - 8;
  const maxColors = randInt(rand, 4, 6);
  for (const mergeDist of [0.075, 0.05]) {
    const comp = composeScene(art(item, artSize, maxColors, mergeDist), {
      board: plan.board, style, mirror, id: plan.id, seed: hashStr(`bg:${plan.id}:${item.e.short_name}`),
    });
    if (comp.palette.length >= plan.colorsLo && minimumColorDistance(comp.palette) >= 0.1) return comp;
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
      return this.commit(plan, { item, comp: strawberryBasket(), style: 'bands', mirror: false, repeat: false });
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

async function solverRate(): Promise<RateFn> {
  const { rate } = await import('../src/core/solver.ts');
  return (level) => {
    const r: Rating = rate(level, { maxNodes: level.id === 1 ? 3_000 : SOLVER_MAX_NODES });
    // 超时但已经找到解（只是 minSlots / safeRatio 没算完）：可解，分数是近似值
    return { solvable: r.solvable, score: r.score, timedOut: r.timedOut, nodes: r.nodes };
  };
}

// ------------------------------------------------------------ 主流程
interface Stats { attempts: number; unsolvable: number; timedOut: number; outOfBand: number; repicks: number; solverMs: number }
const emptyStats = (): Stats => ({ attempts: 0, unsolvable: 0, timedOut: 0, outOfBand: 0, repicks: 0, solverMs: 0 });

interface Made { level: LevelData; tries: number }
interface OrderJob { plan: Plan; comp: Composed; name: string }
interface OrderResult { made: Made | null; stats: Stats }

function makeOrder({ plan, comp, name }: OrderJob, rateFn: RateFn, stats: Stats): Made | null {
  const base: Omit<LevelData, 'columns' | 'difficulty'> = {
    id: plan.id, name, w: comp.w, h: comp.h, palette: comp.palette, cells: encodeCells(comp.cells), slots: SLOTS,
  };
  const totals = comp.palette.map(() => 0);
  for (const color of comp.cells) totals[color]++;
  const attempts = VERIFY ? (plan.id === 1 ? 60 : MAX_ATTEMPTS) : 12;
  let best: Made | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const rand = rng(hashStr(plan.id === 1 ? `frame:1:${attempt}` : `scene:${plan.id}:${name}:${attempt}`));
    const sizes = plan.id === 1 ? TILE_SIZES : SCENE_TILE_SIZES;
    const size = sizes[attempt % sizes.length];
    const deck = totals.flatMap((total, color) => splitVaried(total, size, rand).map((count) => ({ color, count })));
    shuffleDeck(deck, rand);
    const level: LevelData = { ...base, columns: dealColumns(deck, rand), difficulty: 0 };

    const t0 = performance.now();
    const r = rateFn(level);
    stats.solverMs += performance.now() - t0;
    stats.attempts++;
    if (r.timedOut) stats.timedOut++;
    if (!r.solvable) stats.unsolvable++;
    const [lo, hi] = plan.id === 1 ? [0.59, 0.62] : BAND;
    if (!r.solvable || r.timedOut) continue;
    level.difficulty = round3(r.score);
    const made = { level, tries: attempt + 1 };
    if (!VERIFY || (r.score >= lo && r.score <= hi)) return made;
    if (!best || Math.abs(r.score - 0.6) < Math.abs(best.level.difficulty - 0.6)) best = made;
  }
  stats.outOfBand++;
  return plan.id > 1 && best && best.level.difficulty >= 0.46 ? best : null;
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
  console.log(`生成 ${COUNT} 关 → ${path.relative(ROOT, OUT)}（${VERIFY ? '用 solver.rate() 验证' : '--no-verify：用内置随机对局估计'}）`);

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
        const errs = validateLevel(made.level);
        if (errs.length) throw new Error(`第 ${id} 关数据不自洽：${errs.join('; ')}`);
        levels.push(made.level);
        meta.push({ id, plan, built, made });
        if (!QUIET && (id % 10 === 0 || id === COUNT || id <= 5)) {
          const L = made.level;
          const nT = L.columns.reduce((a, c) => a + c.length, 0);
          console.log(`[${String(id).padStart(3)}/${COUNT}] ${((performance.now() - T0) / 1000).toFixed(1)}s  ${L.name} ${L.w}×${L.h} ${built.style}${built.mirror ? ' 镜像' : ''} ${L.palette.length}色 ${nT}张牌 `
            + `分=${L.difficulty} 目标[${BAND[0]},${BAND[1]}] 试${made.tries}次`);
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
    if (minimumColorDistance(L.palette) < 0.1) problems.push(`#${L.id} 色板间距不足`);
    if (L.columns.flat().some((t) => t.link !== undefined)) problems.push(`#${L.id} 有绑定牌`);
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
