import { describe, expect, it } from 'vitest';
import { Game } from '../../src/core/game.ts';
import { validateLevel } from '../../src/core/level.ts';
import { solve } from '../../src/core/solver.ts';
import type { LevelData, Tile } from '../../src/core/types.ts';
import { mk } from './helpers.ts';

const lock = (k: number): Tile => ({ color: 0, count: 0, lock: k });

/** 5×5：0 在外圈，1 在里圈，正中间是钥匙。第 0 列：锁挡着 1×8；第 1 列：0×16 */
function keyLevel(): LevelData {
  const l = mk(['00000', '01110', '01#10', '01110', '00000'], [[[1, 4], [1, 4]], [[0, 16]]]);
  l.keys = [{ cells: [12], hex: '#ffcc00' }];
  l.columns[0].splice(1, 0, lock(0));
  return l;
}

describe('locks and keys', () => {
  it('a lock blocks its column until its key can be reached', () => {
    const g = new Game(keyLevel());
    expect(validateLevel(g.level)).toEqual([]);
    g.pick(1); g.settle();
    expect(g.keyWaiting(0)).toBe(true);
    g.pick(0);
    expect(g.columns()[0][0].lock).toBe(0);
    expect(g.canPick(0)).toBe(false);
    const claims = g.settleClaims();
    expect(claims.flatMap((c) => c.keys ?? [])).toEqual([0]);
    expect(g.keyWaiting(0)).toBe(false);
    expect(g.cell(12)).toBe(-1);
    expect(g.columns()[0].map((t) => t.count)).toEqual([4]);
    g.pick(0); g.settle();
    expect(g.status()).toBe('won');
  });

  it('undo puts the lock and the key back', () => {
    const g = new Game(keyLevel());
    g.pick(1); g.settle();
    const key = g.stateKey();
    g.pick(0); g.settle();
    g.undo();
    expect(g.stateKey()).toBe(key);
    expect(g.keyWaiting(0)).toBe(true);
    expect(g.columns()[0].length).toBe(3);
    g.pick(0); g.settle();
    expect(g.columns()[0].length).toBe(1);
  });

  it('is lost when every column is locked and nothing can move', () => {
    const l = keyLevel();
    l.columns = [[lock(0), { color: 0, count: 16 }], [{ color: 1, count: 8 }]];
    const g = new Game(l);
    g.pick(1); g.settle();
    expect(g.status()).toBe('lost');
    expect(solve(l).solvable).toBe(false);
  });

  it('a key several cells wide opens a way through', () => {
    const l = mk(['000000', '0####0', '0#11#0', '0#11#0', '0####0', '000000'], [[[0, 20], [1, 4]]]);
    l.keys = [{ cells: [7, 8, 9, 10, 13, 16, 19, 22, 25, 26, 27, 28], hex: '#fff000' }];
    l.columns[0].splice(1, 0, lock(0));
    const g = new Game(l);
    g.pick(0); g.settle();
    expect(g.keyWaiting(0)).toBe(false);
    g.pick(0); g.settle();
    expect(g.status()).toBe('won');
  });
});

describe('crates', () => {
  /** 左上 2×2 被木箱盖着，要 6 块 0 */
  const crateLevel = () => {
    const l = mk(['1100', '1100', '0000'], [[[0, 5], [0, 3], [1, 4]]]);
    l.crates = [{ x: 0, y: 0, w: 2, h: 2, color: 0, need: 6 }];
    return l;
  };
  it('cover their blocks, even on the board edge, until enough of a color is gone', () => {
    const g = new Game(crateLevel());
    expect(validateLevel(g.level)).toEqual([]);
    expect(g.isExposed(0)).toBe(false);
    g.pick(0); g.settle();
    expect(g.crateLeft(0)).toBe(1);
    expect(g.isCovered(0)).toBe(true);
    g.pick(0); g.settle();
    expect(g.crateLeft(0)).toBe(0);
    expect(g.isExposed(0)).toBe(true);
    g.undo();
    expect(g.crateLeft(0)).toBe(1);
    expect(g.isExposed(0)).toBe(false);
    g.pick(0); g.settle();
    g.pick(0); g.settle();
    expect(g.status()).toBe('won');
  });
  it('validateLevel rejects a crate that needs blocks hidden under it', () => {
    const l = crateLevel();
    l.crates![0].color = 1;
    l.crates![0].need = 1;
    expect(validateLevel(l).length).toBe(1);
  });
});

describe('link groups', () => {
  const linked = (columns: [number, number][][], at: [number, number][], slots = 5) => {
    const l = mk(['0011', '0011', '2222'], columns, slots);
    for (const [c, k] of at) l.columns[c][k].link = 1;
    l.linkHold = true;
    return l;
  };
  it('two tiles stacked in one column go together', () => {
    const l = linked([[[0, 4], [1, 4]], [[2, 4]]], [[0, 0], [0, 1]]);
    expect(validateLevel(l)).toEqual([]);
    const g = new Game(l);
    expect(g.pickGroup(0)).toEqual([0, 0]);
    expect(g.groupTiles(0)!.map((t) => t.color)).toEqual([0, 1]);
    expect(g.pickAll(0).map((p) => p.tile.color)).toEqual([0, 1]);
    expect(g.columns()[0].length).toBe(0);
  });
  it('three tiles need three free slots and leave together', () => {
    const at: [number, number][] = [[0, 0], [0, 1], [1, 0]];
    expect(new Game(linked([[[0, 4], [1, 4]], [[2, 4]]], at, 2)).canPick(0)).toBe(false);
    const g = new Game(linked([[[0, 4], [1, 4]], [[2, 4]]], at, 3));
    g.pick(1);
    for (let k = 0; k < 4; k++) g.pickup(g.claim(0)!.cell);
    expect(g.slots().map((s) => s?.remaining)).toEqual([0, 4, 4]);
    g.settle();
    expect(g.slots()).toEqual([null, null, null]);
    expect(g.status()).toBe('won');
  });
  it('waits until every tile of the group is at the front', () => {
    const g = new Game(linked([[[0, 4]], [[2, 4], [1, 4]]], [[0, 0], [1, 1]]));
    expect(g.canPick(0)).toBe(false);
    g.pick(1); g.settle();
    expect(g.canPick(0)).toBe(true);
  });
});

it('settleClaims, settle and clone agree with keys and crates', () => {
  const l = keyLevel();
  l.crates = [{ x: 0, y: 0, w: 1, h: 2, color: 0, need: 9 }];
  expect(validateLevel(l)).toEqual([]);
  const a = new Game(l), b = new Game(l);
  for (const col of [1, 0, 0]) {
    a.pick(col); a.settle();
    b.pick(col);
    const c = b.clone(); c.settle();
    b.settleClaims();
    expect(b.stateKey()).toBe(a.stateKey());
    expect(c.stateKey()).toBe(a.stateKey());
  }
  expect(a.status()).toBe('won');
});
