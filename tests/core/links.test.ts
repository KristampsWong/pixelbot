import { describe, it, expect } from 'vitest';
import { Game } from '../../src/core/game.ts';
import { solve } from '../../src/core/solver.ts';
import { validateLevel } from '../../src/core/level.ts';
import type { LevelData } from '../../src/core/types.ts';
import { mk } from './helpers.ts';

/** 给关卡的两张牌加上绑定：[列, 第几张] */
function link(lv: LevelData, id: number, a: [number, number], b: [number, number]): LevelData {
  const columns = lv.columns.map((c) => c.map((t) => ({ ...t })));
  columns[a[0]][a[1]].link = id;
  columns[b[0]][b[1]].link = id;
  return { ...lv, columns };
}

describe('linked tiles', () => {
  // 底边一行：4 种颜色各 2 块，上面全是颜色 0
  const base = mk(['0000', '0000', '1122', '3344'.replace(/4/g, '0')], [
    [[3, 2], [0, 4]], [[2, 2], [0, 4]], [[1, 2]], [[0, 2]],
  ]);

  it('validateLevel accepts adjacent pairs and rejects bad ones', () => {
    expect(validateLevel(base)).toEqual([]);
    expect(validateLevel(link(base, 1, [0, 0], [1, 0]))).toEqual([]);
    expect(validateLevel(link(base, 1, [0, 0], [2, 0])).join()).toMatch(/不相邻/);
    const one = base.columns.map((c) => c.map((t) => ({ ...t })));
    one[0][0].link = 7;
    expect(validateLevel({ ...base, columns: one }).join()).toMatch(/应该是 2~3 张/);
  });

  it('both go into slots together, left first; tapping either side works', () => {
    for (const tap of [0, 1]) {
      const g = new Game(link(base, 1, [0, 0], [1, 0]));
      expect(g.pickGroup(tap)).toEqual([0, 1]);
      const placed = g.pickAll(tap);
      expect(placed.map((p) => [p.col, p.slot])).toEqual([[0, 0], [1, 1]]);
      expect(g.slots().filter(Boolean).length).toBe(2);
      expect(g.columns()[0].length).toBe(1);
      expect(g.columns()[1].length).toBe(1);
    }
  });

  it('is locked until the partner reaches the front', () => {
    // 第 0 列第 0 张 和 第 1 列第 1 张 绑定
    const g = new Game(link(base, 1, [0, 0], [1, 1]));
    expect(g.pickGroup(0)).toBeNull();
    expect(g.canPick(0)).toBe(false);
    g.pick(1); // 第 1 列最前面那张是普通牌
    g.settle();
    expect(g.pickGroup(0)).toEqual([0, 1]);
    expect(g.canPick(0)).toBe(true);
  });

  it('needs two free slots: with only one slot and nothing else to do, it is lost', () => {
    // 第 0 列 [颜色1×2]，第 1 列 [颜色0×1, 颜色0×1]
    const lv = mk(['11', '00'], [[[1, 2]], [[0, 1], [0, 1]]]);
    const linked = link(lv, 1, [0, 0], [1, 0]);
    expect(new Game({ ...linked, slots: 2 }).canPick(0)).toBe(true);
    const g = new Game({ ...linked, slots: 1 });
    expect(g.canPick(0)).toBe(false);
    expect(g.canPick(1)).toBe(false);
    expect(g.status()).toBe('lost');
  });

  it('undo restores both tiles', () => {
    const g = new Game(link(base, 1, [0, 0], [1, 0]));
    const before = g.stateKey();
    g.pickAll(0);
    g.settle();
    g.undo();
    expect(g.stateKey()).toBe(before);
    expect(g.columns()[0][0].link).toBe(1);
    expect(g.columns()[1][0].link).toBe(1);
  });

  it('solver respects links', () => {
    const lv = link(base, 1, [0, 0], [1, 0]);
    const r = solve(lv);
    expect(r.solvable).toBe(true);
    // 回放解法必须赢，且回放中不违反绑定规则（pick 不合法会抛错）
    const g = new Game(lv);
    g.settle();
    for (const c of r.solution!) { g.pick(c); g.settle(); }
    expect(g.status()).toBe('won');
  });

  it('settleClaims replay matches settle with links', () => {
    const lv = link(base, 1, [0, 0], [1, 0]);
    const sol = solve(lv).solution!;
    const a = new Game(lv), b = new Game(lv);
    a.settle(); b.settleClaims();
    for (const c of sol) { a.pick(c); a.settle(); b.pickAll(c); b.settleClaims(); expect(b.stateKey()).toBe(a.stateKey()); }
  });
});
