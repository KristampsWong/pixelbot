import { describe, expect, it } from 'vitest';
import { Game } from '../../src/core/game.ts';
import { solve } from '../../src/core/solver.ts';
import { mk } from './helpers.ts';

/** 0 在外圈（马上能拆），1 在中间（外圈拆完才露出来）。前两列最前面是一对绑定牌：0×4 和 1×1 */
function level(hold: boolean, slots = 3) {
  const l = mk(['000', '010', '000'], [[[0, 4]], [[1, 1]], [[0, 4]]], slots);
  l.columns[0][0].link = 1;
  l.columns[1][0].link = 1;
  if (hold) l.linkHold = true;
  return l;
}

describe('linkHold: linked tiles leave their slots together', () => {
  it('old rule: the finished tile frees its slot on its own', () => {
    const g = new Game(level(false));
    g.pick(0);
    for (let k = 0; k < 4; k++) g.pickup(g.claim(0)!.cell);
    expect(g.slots()[0]).toBe(null);
  });

  it('the finished tile keeps its slot until the other one is done', () => {
    const g = new Game(level(true));
    g.pick(0);
    // 中间的 1 贴着一块空格就露出来，所以只拆角上的 3 块再看
    const left = () => g.slots().map((s) => (s ? s.remaining : null));
    for (let k = 0; k < 4; k++) g.pickup(g.claim(0)!.cell);
    expect(left()).toEqual([0, 1, null]);
    expect(g.canClaim(0)).toBe(false);
    expect(g.claim(0)).toBe(null);
    g.pick(2);
    expect(left()).toEqual([0, 1, 4]);
    g.settle();
    expect(left()).toEqual([null, null, null]);
    expect(g.status()).toBe('won');
  });

  it('a waiting tile can jam the slots', () => {
    // 1 在最里面，要先拆完外面两圈；绑定的 0 早就拆完了，但还占着位置
    const mkJam = (hold: boolean) => {
      const l = mk(['22222', '23332', '23132', '23332', '22222', '.0...'], [[[0, 1], [3, 8]], [[1, 1], [2, 16]]], 2);
      l.columns[0][0].link = 1;
      l.columns[1][0].link = 1;
      if (hold) l.linkHold = true;
      return l;
    };
    const run = (hold: boolean) => { const g = new Game(mkJam(hold)); g.pick(0); g.settle(); return g; };
    expect(run(false).status()).toBe('playing');
    expect(run(true).status()).toBe('lost');
    expect(solve(mkJam(false)).solvable).toBe(true);
    expect(solve(mkJam(true)).solvable).toBe(false);
  });

  it('undo and clone keep the waiting state', () => {
    const g = new Game(level(true));
    g.pick(0);
    for (let k = 0; k < 4; k++) g.pickup(g.claim(0)!.cell);
    const key = g.stateKey();
    const c = g.clone();
    g.pick(2); g.settle();
    g.undo();
    expect(g.stateKey()).toBe(key);
    expect(c.stateKey()).toBe(key);
  });

  it('settleClaims matches settle', () => {
    const a = new Game(level(true)), b = new Game(level(true));
    for (const col of [0, 2]) {
      a.pick(col); a.settle();
      b.pick(col); b.settleClaims();
      expect(b.stateKey()).toBe(a.stateKey());
    }
    expect(a.status()).toBe('won');
  });
});
