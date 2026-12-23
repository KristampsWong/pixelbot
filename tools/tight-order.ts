// 牌序：先造出一条"很挤"的解法，再把它发到 5 列。
//   1. buildSolution：用规则引擎模拟高手，故意挑眼下拆不完的牌，让槽位经常占着 3~4 个；每一步都保证还走得下去。
//      所以这个顺序一定能过关（不靠求解器搜，多难都有解）。
//   2. deal：按顺序发到 5 列，但各列快慢不同：有的列最前面是很久以后才该用的牌，现在点了就白占一个槽位。
//   3. addLocks / addLinks：插锁、绑牌，每绑一组都把解法重放一遍，过不了就不绑。
import { Game } from '../src/core/game.ts';
import type { LevelData, Tile } from '../src/core/types.ts';
import { drainable } from './players.ts';

type Rand = () => number;
export type Base = Omit<LevelData, 'columns' | 'difficulty'>;
const randInt = (rand: Rand, lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
const used = (g: Game) => g.slots().reduce((n, s) => n + (s ? 1 : 0), 0);

export interface Solution { seq: Tile[]; keyAt: number[] }

/** 返回过关的出牌顺序；keyAt[k] = 出完第几张牌之后拿到第 k 把钥匙。造不出来时返回 null */
export function buildSolution(base: Base, maxTile: number, rand: Rand): Solution | null {
  const P = base.palette.length;
  const start: Tile[] = [];
  let g = new Game({ ...base, columns: [start], difficulty: 0 });
  g.recordUndo = false;
  g.settle();
  const left = new Array(P).fill(0);
  for (let i = 0; i < g.w * g.h; i++) if (g.cell(i) >= 0) left[g.cell(i)]++;
  const seq: Tile[] = [];
  const keyAt: number[] = [];
  let goal = 3;
  while (left.some((n) => n > 0)) {
    if (rand() < 0.3) goal = [2, 3, 3, 4, 4][randInt(rand, 0, 4)];
    const D = drainable(g, P);
    const free = g.slots().length - used(g);
    let best: { g: Game; tile: Tile; cost: number } | null = null;
    const colors = left.map((_, c) => c).filter((c) => left[c] > 0);
    for (let t = 0; t < 14; t++) {
      const c = colors[randInt(rand, 0, colors.length - 1)];
      const x = rand();
      let size = x < 0.12 ? randInt(rand, 3, 9) : x < 0.55 ? randInt(rand, 12, 24) : randInt(rand, 25, maxTile);
      // 后一半的尝试只出现在就能拆完的，保证总有路可走
      if (t >= 8) { if (D[c] === 0) continue; size = Math.min(size, D[c]); }
      size = Math.min(size, left[c]);
      if (left[c] - size < 6 && left[c] <= maxTile) size = left[c]; // 不留零头
      const n = g.clone();
      (n.columns()[0] as Tile[]).push({ color: c, count: size });
      n.pick(0);
      n.settle();
      const occ = used(n);
      if (n.status() !== 'won' && occ >= n.slots().length) continue; // 堵死
      const cost = Math.abs(occ - goal) + (size < 8 ? 0.8 : 0) + (free <= 1 && occ >= 4 ? 0.5 : 0) + rand() * 0.6;
      if (!best || cost < best.cost) best = { g: n, tile: { color: c, count: size }, cost };
    }
    if (!best) {
      // 只剩一个空位、随机没碰上：挑现在能拆得最多的
      const c = D.indexOf(Math.max(...D.map((d, k) => (left[k] > 0 ? d : 0))));
      const size = Math.min(D[c], left[c], maxTile);
      if (!(size > 0)) return null;
      const n = g.clone();
      (n.columns()[0] as Tile[]).push({ color: c, count: size });
      n.pick(0); n.settle();
      if (n.status() !== 'won' && used(n) >= n.slots().length) return null;
      best = { g: n, tile: { color: c, count: size }, cost: 0 };
    }
    g = best.g;
    left[best.tile.color] -= best.tile.count;
    seq.push(best.tile);
    if (seq.length > 110) return null;
    base.keys?.forEach((_, k) => { if (keyAt[k] === undefined && !g.keyWaiting(k)) keyAt[k] = seq.length; });
  }
  return g.remainingBlocks() === 0 ? { seq, keyAt } : null;
}

/** 按顺序发到各列（每列内保持先后，所以照着解法点一定点得到）。返回每列放的是解法里第几张 */
export function deal(n: number, columns: number, rand: Rand): number[][] {
  const out: number[][] = Array.from({ length: columns }, () => []);
  const cap = Math.ceil(n / columns) + 2;
  const run = 0.25 + rand() * 0.35;
  // 开头每列先占一张：第 1 张 + 几张后面才该用的
  let cur = randInt(rand, 0, columns - 1);
  const speed = out.map(() => 0.25 + rand() ** 2 * 2);
  for (let i = 0; i < n; i++) {
    if (rand() < 0.06) speed[randInt(rand, 0, columns - 1)] = 0.2 + rand() ** 2 * 2.2;
    if (rand() >= run || out[cur].length >= cap) {
      const w = out.map((c, k) => (c.length >= cap ? 0 : speed[k] * Math.exp((i / columns - c.length) * 0.22)));
      let r = rand() * w.reduce((a, b) => a + b, 0);
      cur = w.findIndex((v) => (r -= v) <= 0 && v > 0);
      if (cur < 0) cur = out.findIndex((c) => c.length < cap);
    }
    out[cur].push(i);
  }
  return out;
}

/** 照着解法点一遍：返回每一步点第几列；中途点不了或者没过关返回 null */
export function replay(level: LevelData, order: Map<Tile, number>): number[] | null {
  const g = new Game(level);
  g.recordUndo = false;
  g.settle();
  const picks: number[] = [];
  while (g.status() === 'playing') {
    let col = -1, min = Infinity;
    g.columns().forEach((c, k) => { for (const t of c) { const o = order.get(t); if (o !== undefined && o < min) { min = o; col = k; } } });
    if (col < 0 || order.get(g.columns()[col][0]) !== min || !g.canPick(col)) return null;
    g.pick(col);
    g.settle();
    picks.push(col);
  }
  return g.status() === 'won' ? picks : null;
}

export interface Dealt { level: LevelData; solution: number[]; links: number }

/** 把一两张牌挪到别的列（先后不变），用来在好的发法附近继续找 */
export function nudge(at: number[][], rand: Rand): number[][] {
  const out = at.map((c) => c.slice());
  for (let m = randInt(rand, 1, 3); m > 0; m--) {
    const a = randInt(rand, 0, out.length - 1), b = randInt(rand, 0, out.length - 1);
    if (a === b || out[a].length <= 5) continue;
    const [i] = out[a].splice(randInt(rand, 0, out[a].length - 1), 1);
    out[b].push(i);
    out[b].sort((x, y) => x - y);
    if (out[b].length - Math.min(...out.map((c) => c.length)) > 6) return at; // 各列别差太多
  }
  return out;
}

/** 解法 + 发法 → 一关：插锁、绑定 */
export function dealLevel(base: Base, sol: Solution, at: number[][], links: number, rand: Rand): Dealt | null {
  const columns = at.length;
  if (at.some((c) => c.length < 4)) return null;
  const tiles = sol.seq.map((t) => ({ ...t }));
  const order = new Map(tiles.map((t, i) => [t, i]));
  const cols: Tile[][] = at.map((c) => c.map((i) => tiles[i]));
  const taken = new Set<number>();
  for (const [k, time] of sol.keyAt.entries()) {
    // 锁挡在"拿到钥匙之后才要用的牌"前面；后面至少 3 张，每列最多一把
    const spots = at.map((list, c) => ({ c, pos: list.filter((i) => i < time).length })).filter(({ c, pos }) => !taken.has(c) && pos >= 1 && at[c].length - pos >= 3);
    if (!spots.length) return null;
    const { c, pos } = spots[randInt(rand, 0, spots.length - 1)];
    taken.add(c);
    cols[c].splice(pos, 0, { color: 0, count: 0, lock: k });
  }
  const level: LevelData = { ...base, columns: cols, difficulty: 0 };
  let solution = replay(level, order);
  if (!solution) return null;
  // 绑定：同一列上下两三张，或者左右相邻、同一排的两张；从浅到深轮着试
  let made = 0;
  const rows = Math.max(...cols.map((c) => c.length));
  for (let t = 0; t < links * 14 && made < links; t++) {
    const c = randInt(rand, 0, columns - 1);
    const k = Math.floor(((t % links) + rand()) / links * rows);
    const x = rand();
    const group = x < 0.68 ? [cols[c][k], cols[c][k + 1]] : x < 0.8 ? [cols[c][k], cols[c][k + 1], cols[c][k + 2]] : [cols[c][k], cols[c + 1]?.[k]];
    if (group.some((v) => !v || v.link !== undefined || v.lock !== undefined)) continue;
    for (const v of group) v.link = made + 1;
    const again = replay(level, order);
    if (again) { solution = again; made++; } else for (const v of group) delete v.link;
  }
  return { level, solution, links: made };
}
