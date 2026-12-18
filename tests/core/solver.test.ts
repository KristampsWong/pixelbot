import { describe, it, expect } from 'vitest';
import { Game } from '../../src/core/game.ts';
import { solve, rate } from '../../src/core/solver.ts';
import type { LevelData } from '../../src/core/types.ts';
import { validateLevel } from '../../src/core/level.ts';
import { mk, randomLevel } from './helpers.ts';

function replay(level: LevelData, solution: number[], slots = level.slots): Game {
  const g = new Game({ ...level, slots });
  g.settle();
  for (const col of solution) {
    expect(g.canPick(col)).toBe(true);
    g.pick(col);
    g.settle();
  }
  return g;
}

// 中间一列封在两侧边框内：先囤顶上两张牌，才能点底部的解锁牌。
const stack = mk(['###', '323', '313', '303'], [[[2, 1], [1, 1], [0, 1], [3, 6]]], 5);

describe('solve', () => {
  it('finds a solution and replaying it wins', () => {
    const lv = mk(['0011', '0112', '2200'], [[[0, 2], [1, 2]], [[2, 3], [0, 3]], [[1, 2]]], 2);
    expect(validateLevel(lv)).toEqual([]);
    const r = solve(lv);
    expect(r.solvable).toBe(true);
    expect(r.timedOut).toBe(false);
    expect(replay(lv, r.solution!).status()).toBe('won');
  });

  it('solves random levels and every solution replays to a win', () => {
    let solved = 0;
    for (let seed = 1; seed <= 20; seed++) {
      const lv = randomLevel(seed, 10, 10, 4, 0.1, 4, 5);
      const r = solve(lv);
      if (r.solvable) {
        solved++;
        expect(replay(lv, r.solution!).status()).toBe('won');
      } else expect(r.solution).toBeNull();
    }
    expect(solved).toBeGreaterThan(0);
  });

  it('detects an unsolvable level', () => {
    const r = solve(stack, { slots: 2 });
    expect(r.solvable).toBe(false);
    expect(r.solution).toBeNull();
    expect(r.timedOut).toBe(false);
    // 两张牌颜色不对付、只有 1 个槽位
    const lv = mk(['###', '212', '202'], [[[1, 1]], [[0, 1], [2, 4]]], 1);
    const r2 = solve(lv);
    expect(r2.solvable).toBe(true); // 先点第 2 列
    expect(r2.solution?.[0]).toBe(1);
    expect(replay(lv, r2.solution!).status()).toBe('won');
    const lv3 = mk(['###', '212', '202'], [[[1, 1], [0, 1], [2, 4]]], 1);
    expect(solve(lv3).solvable).toBe(false);
  });

  it('respects the slots override', () => {
    expect(solve(stack).solvable).toBe(true);
    expect(solve(stack, { slots: 3 }).solvable).toBe(true);
    expect(solve(stack, { slots: 2 }).solvable).toBe(false);
  });

  it('respects maxNodes', () => {
    const lv = randomLevel(3, 12, 12, 5, 0.05, 4, 3);
    const r = solve(lv, { maxNodes: 1 });
    if (!r.solvable) expect(r.timedOut).toBe(true);
    expect(r.nodes).toBeLessThanOrEqual(1);
  });
});

describe('rate', () => {
  it('minSlots is the smallest slot count that still works', () => {
    const r = rate(stack);
    expect(r.solvable).toBe(true);
    expect(r.minSlots).toBe(3);
    expect(r.score).toBeGreaterThanOrEqual(0);
    expect(r.score).toBeLessThanOrEqual(1);
  });

  it('easy level: minSlots 1, safeRatio 1, score 0', () => {
    const lv = mk(['00', '00'], [[[0, 2]], [[0, 2]]], 5);
    const r = rate(lv);
    expect(r).toMatchObject({ solvable: true, minSlots: 1, safeRatio: 1, score: 0, timedOut: false });
  });

  it('safeRatio drops when some picks lead to a dead end', () => {
    // 两列：左列 [1(1块)]，右列 [0(1块)]；画板上 1 压在 0 上面；1 个槽位 → 点左列必输
    const lv = mk(['###', '212', '202'], [[[1, 1]], [[0, 1], [2, 4]]], 1);
    const r = rate(lv);
    expect(r.solvable).toBe(true);
    expect(r.safeRatio).toBeCloseTo((1 / 2 + 1 + 1) / 3, 9); // 第一步 2 列里 1 列安全，第二步只有 1 列
    expect(r.minSlots).toBe(1);
    expect(r.score).toBeGreaterThan(0);
  });

  it('unsolvable level → minSlots Infinity, score 1', () => {
    const r = rate(stack, { slots: 2 });
    expect(r).toMatchObject({ solvable: false, minSlots: Infinity, score: 1 });
  });
});
