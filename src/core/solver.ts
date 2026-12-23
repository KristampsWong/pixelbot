// 求解器（接口约定）。子代理 A 负责实现；签名和语义不要改，生成器依赖它。
// 用 Game 的瞬间模式（pick 之后 settle）做搜索，状态用 stateKey() 记忆化。
//
// 实现：深度优先搜索 + 记忆化。
// - solve()：记忆化用 Game.stateKey()（精确：列 + 槽位 + 画板）。找到的解一定能复现。
// - rate() 的辅助搜索（minSlots 的逐个试、safeRatio 的子状态判断）用"粗键"：只看各列剩几张 + 槽位内容，
//   不看画板。同样的粗键意味着拆掉的各色块数一样，只是具体哪几块可能不同，所以几乎总是等价；
//   实测在 900 个(关卡, 槽位数)组合里结论只差 3 个（0.3%，都在 1~2 个槽位时），节点数却少 15 倍以上。
// - 每个节点先把所有能点的列都展开一遍（clone → pick → settle），直接赢的立刻返回；
//   输掉的、和兄弟节点同状态的、已知必输的直接丢掉；剩下的按"空槽位多、剩余块少"排序再递归。
// - dead：已证明必输的状态；next：已证明能赢的状态 → 下一步点哪一列（用来重建解、也当"已知可解"）。
// - 超过 maxNodes 就整体放弃（timedOut = true），超时时不会把没搜完的状态记成必输。
import type { LevelData } from './types.ts';
import { Game } from './game.ts';

export interface SolveOptions {
  /** 覆盖关卡的槽位数（用来算"少一个槽位还能不能过"） */
  slots?: number;
  /** 搜索节点上限，超过就放弃（timedOut = true） */
  maxNodes?: number;
}

export interface SolveResult {
  solvable: boolean;
  /** 一种过关的点法：依次点第几列 */
  solution: number[] | null;
  nodes: number;
  timedOut: boolean;
}

export interface Rating {
  solvable: boolean;
  /** 最少要几个槽位能过（1..关卡槽位数）；不可解时为 Infinity */
  minSlots: number;
  /** 沿着解的路径，每一步"可以点的列里有多少比例点了不会必输"的平均值。越低越难 */
  safeRatio: number;
  /** 0..1 的综合难度分，越大越难。具体公式由实现者定，写在注释里 */
  score: number;
  nodes: number;
  timedOut: boolean;
}

export const DEFAULT_MAX_NODES = 200_000;

/** 一次搜索的上下文（同一个关卡、同一个槽位数之内可以复用记忆） */
interface Ctx {
  maxNodes: number;
  nodes: number;
  timedOut: boolean;
  /** true = 用粗键（只看列和槽位，不看画板） */
  coarse: boolean;
  dead: Set<string>;
  next: Map<string, number>;
}

function newCtx(maxNodes: number, coarse: boolean): Ctx {
  return { maxNodes, nodes: 0, timedOut: false, coarse, dead: new Set(), next: new Map() };
}

function keyOf(g: Game, ctx: Ctx): string {
  if (!ctx.coarse) return g.stateKey();
  let k = '';
  for (const c of g.columns()) k += c.length + ',';
  k += '|';
  for (const s of g.slots()) k += s ? s.color + ':' + s.remaining + (s.link === undefined ? ',' : `~${s.link},`) : '-,';
  return k;
}

function makeGame(level: LevelData, slots: number): Game {
  const lv = slots !== level.slots ? { ...level, slots } : level;
  const g = new Game(lv);
  g.recordUndo = false;
  return g;
}

interface Child {
  col: number;
  g: Game;
  key: string;
  free: number;
  left: number;
}

function freeSlots(g: Game): number {
  let n = 0;
  for (const s of g.slots()) if (s === null) n++;
  return n;
}

/** g 已经结算好、状态是 playing、key = keyOf(g)。返回能不能赢 */
function dfs(g: Game, key: string, ctx: Ctx): boolean {
  if (ctx.next.has(key)) return true;
  if (ctx.dead.has(key)) return false;
  if (ctx.nodes >= ctx.maxNodes) { ctx.timedOut = true; return false; }
  ctx.nodes++;
  const cols = g.columns();
  const children: Child[] = [];
  for (let col = 0; col < cols.length; col++) {
    if (!g.canPick(col)) continue;
    const c = g.clone();
    c.pick(col);
    c.settle();
    const st = c.status();
    if (st === 'won') { ctx.next.set(key, col); return true; }
    if (st === 'lost') continue;
    const ck = keyOf(c, ctx);
    if (ctx.dead.has(ck)) continue;
    if (ctx.next.has(ck)) { ctx.next.set(key, col); return true; }
    let dup = false;
    for (const o of children) if (o.key === ck) { dup = true; break; }
    if (dup) continue;
    children.push({ col, g: c, key: ck, free: freeSlots(c), left: c.remainingBlocks() });
  }
  // 走法排序：空槽位多的优先，其次剩余块少的（拆得多），再按列号
  children.sort((a, b) => b.free - a.free || a.left - b.left || a.col - b.col);
  for (const ch of children) {
    if (dfs(ch.g, ch.key, ctx)) { ctx.next.set(key, ch.col); return true; }
    if (ctx.timedOut) return false;
  }
  ctx.dead.add(key);
  return false;
}

/** 从结算好的 g 出发能不能赢（赢了 / 输了的状态直接判断） */
function solvableFrom(g: Game, ctx: Ctx): boolean {
  const st = g.status();
  if (st === 'won') return true;
  if (st === 'lost') return false;
  return dfs(g, keyOf(g, ctx), ctx);
}

/** 沿着 next 重建解（只用于精确键） */
function extract(root: Game, ctx: Ctx): number[] {
  const g = root.clone();
  const out: number[] = [];
  while (g.status() === 'playing') {
    const col = ctx.next.get(keyOf(g, ctx));
    if (col === undefined) throw new Error('solver: 解的链条断了');
    out.push(col);
    g.pick(col);
    g.settle();
  }
  return out;
}

function rootGame(level: LevelData, slots: number): Game {
  const g = makeGame(level, slots);
  g.settle();
  return g;
}

export function solve(level: LevelData, opts: SolveOptions = {}): SolveResult {
  const ctx = newCtx(opts.maxNodes ?? DEFAULT_MAX_NODES, false);
  const root = rootGame(level, opts.slots ?? level.slots);
  const ok = solvableFrom(root, ctx);
  const solution = ok ? extract(root, ctx) : null;
  return { solvable: ok, solution, nodes: ctx.nodes, timedOut: !ok && ctx.timedOut };
}

/**
 * 难度评分。
 * - solvable / 解：和 solve() 一样（精确键）。
 * - minSlots：从关卡槽位数往下逐个试（粗键搜索），最小的仍然可解的槽位数；遇到第一个不可解 / 超时就停。
 * - safeRatio：沿着找到的解，每一步看所有能点的列，点了之后的状态仍然可解的比例（粗键搜索，
 *   超时判断不出来的按"安全"计），对所有步取平均。
 * - score = clamp01( 0.6 × danger + 0.4 × tight )
 *     danger = min(1, (1 - safeRatio) × 2)   —— 平均每步一半的选择是死路就算满分危险
 *     tight  = (minSlots - 1) / (slots - 1)   —— 要用满所有槽位才能过 = 1；1 个槽位就能过 = 0（slots = 1 时取 1）
 *   不可解：score = 1，minSlots = Infinity，safeRatio = 0。
 * - nodes 是所有搜索的节点数之和；每个子搜索（主解、safeRatio、每个槽位数）各有 maxNodes 的预算。
 */
export function rate(level: LevelData, opts: SolveOptions = {}): Rating {
  const maxNodes = opts.maxNodes ?? DEFAULT_MAX_NODES;
  const slots = opts.slots ?? level.slots;
  const main = solve(level, { slots, maxNodes });
  let nodes = main.nodes;
  let timedOut = main.timedOut;
  if (!main.solution) {
    return { solvable: false, minSlots: Infinity, safeRatio: 0, score: 1, nodes, timedOut };
  }

  // safeRatio（粗键；先把解路径上的状态都记成可解）
  const ctx = newCtx(maxNodes, true);
  const g = rootGame(level, slots);
  {
    const p = g.clone();
    for (const move of main.solution) {
      ctx.next.set(keyOf(p, ctx), move);
      p.pick(move);
      p.settle();
    }
  }
  let sum = 0, steps = 0;
  for (const move of main.solution) {
    const cols = g.columns();
    let pickable = 0, safe = 0;
    for (let col = 0; col < cols.length; col++) {
      if (!g.canPick(col)) continue;
      pickable++;
      if (col === move) { safe++; continue; }
      const c = g.clone();
      c.pick(col);
      c.settle();
      ctx.timedOut = false;
      const ok = solvableFrom(c, ctx);
      if (ctx.timedOut) timedOut = true;
      if (ok || ctx.timedOut) safe++;
    }
    if (pickable > 0) { sum += safe / pickable; steps++; }
    g.pick(move);
    g.settle();
  }
  nodes += ctx.nodes;
  const safeRatio = steps > 0 ? sum / steps : 1;

  // minSlots（粗键）
  let minSlots = slots;
  for (let s = slots - 1; s >= 1; s--) {
    const c2 = newCtx(maxNodes, true);
    const ok = solvableFrom(rootGame(level, s), c2);
    nodes += c2.nodes;
    if (!ok) {
      if (c2.timedOut) timedOut = true;
      break;
    }
    minSlots = s;
  }

  const danger = Math.min(1, (1 - safeRatio) * 2);
  const tight = slots > 1 ? (minSlots - 1) / (slots - 1) : 1;
  const score = Math.max(0, Math.min(1, 0.6 * danger + 0.4 * tight));
  return { solvable: true, minSlots, safeRatio, score, nodes, timedOut };
}
