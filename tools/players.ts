// 模拟玩家，用来量难度。
//   careful = 会看数字的真人：看每张牌的颜色现在能拆多少块，挑能拆完的；偶尔看走眼。
//   deep    = 往前看两步再决定，相当于很有耐心、会反复撤销重试的玩家。
//   ahead   = 每一步都先在心里（或用撤销）试一下所有能点的牌，挑点完后空槽位最多、拆得最多的。比大多数真人强。
import { Game } from '../src/core/game.ts';
import type { LevelData } from '../src/core/types.ts';

type Rand = () => number;

/** 现在每种颜色"只靠这种颜色"能拆掉多少块：从露出来的同色方块出发、只穿过同色方块的连通块大小 */
export function drainable(g: Game, nColors: number): number[] {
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

const freeSlots = (g: Game) => g.slots().filter((s) => s === null).length;
const pickable = (g: Game) => g.columns().map((_, c) => c).filter((c) => g.canPick(c));

function carefulMove(g: Game, rand: Rand): number {
  const D = drainable(g, g.palette.length);
  let best = -1, bestScore = -Infinity;
  for (const c of pickable(g)) {
    const left = [...D];
    let score = 0;
    for (const t of g.groupTiles(c)!) {
      const got = Math.min(t.count, left[t.color]);
      left[t.color] -= got;
      score += got === t.count ? 0.3 : got / t.count - 1.2; // 拆不完的会占住槽位
    }
    score += rand() * 0.35;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function aheadMove(g: Game, rand: Rand): number {
  let best = -1, bestScore = -Infinity;
  for (const c of pickable(g)) {
    const t = g.clone();
    t.pick(c);
    t.settle();
    const st = t.status();
    const score = st === 'won' ? 1e6 : st === 'lost' ? -1e6 : freeSlots(t) * 1000 - t.remainingBlocks() + rand() * 25;
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

/** 往前看两步：每种点法之后再试一遍所有点法，取最好的 */
function deepMove(g: Game, rand: Rand): number {
  let best = -1, bestScore = -Infinity;
  for (const c of pickable(g)) {
    const t = g.clone();
    t.pick(c);
    t.settle();
    let score = t.status() === 'won' ? 1e6 : -1e6;
    if (t.status() === 'playing') for (const d of pickable(t)) {
      const u = t.clone();
      u.pick(d);
      u.settle();
      const st = u.status();
      score = Math.max(score, st === 'won' ? 1e6 : st === 'lost' ? -1e5 : freeSlots(u) * 1000 - u.remainingBlocks() + rand() * 40);
    }
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

export type Player = 'careful' | 'ahead' | 'deep';
const MOVES = { careful: carefulMove, ahead: aheadMove, deep: deepMove };
/** 从 from 开始玩到底；返回是否赢，以及输的时候牌用掉了多少（0..1） */
export function playSmart(from: LevelData | Game, who: Player, rand: Rand): { won: boolean; used: number } {
  const g = from instanceof Game ? from.clone() : new Game(from);
  g.recordUndo = false;
  g.settle();
  const count = () => g.columns().reduce((a, c) => a + c.length, 0);
  const total = g.level.columns.reduce((a, c) => a + c.length, 0);
  while (g.status() === 'playing') { g.pick(MOVES[who](g, rand)); g.settle(); }
  return { won: g.status() === 'won', used: 1 - count() / total };
}

/** 玩 runs 局。赢到 giveUp 局就不再玩了（反正已经太容易），返回的胜率是下限 */
export function winRate(level: LevelData, who: Player, runs: number, rand: Rand, giveUp = Infinity): { win: number; used: number[] } {
  let won = 0;
  const used: number[] = [];
  for (let k = 0; k < runs && won < giveUp; k++) { const r = playSmart(level, who, rand); if (r.won) won++; else used.push(r.used); }
  return { win: won / runs, used };
}
