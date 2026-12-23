import { describe, expect, it } from 'vitest';
import { validateLevel } from '../../src/core/level.ts';
import { Game } from '../../src/core/game.ts';
import { rng } from '../../tools/pixelize.mjs';
import { buildSolution, deal, dealLevel, nudge } from '../../tools/tight-order.ts';
import type { Base } from '../../tools/tight-order.ts';

/** 28×28、6 色、棋盘格混在一起的画板，中间一把钥匙、角上一个木箱 */
function board(seed: number): Base {
  const rand = rng(seed), w = 28;
  const cells = Array.from({ length: w * w }, (_, i) => {
    const s = (i % w) + Math.floor(i / w);
    return String((Math.floor(s / 7) + (s % 2) + (rand() < 0.1 ? 1 : 0)) % 6);
  });
  const key = [405, 406, 433, 434];
  for (const c of key) cells[c] = '#';
  return {
    id: seed, name: 'test', w, h: w, palette: ['#f00000', '#00f000', '#0000f0', '#f0f000', '#00f0f0', '#f000f0'], cells: cells.join(''),
    slots: 5, linkHold: true, keys: [{ cells: key, hex: '#ffffff' }], crates: [{ x: 1, y: 1, w: 5, h: 4, color: 3, need: 10 }],
  };
}

describe('tight-order', () => {
  it('造出来的关卡数据自洽，而且照着解法一定能过', () => {
    let checked = 0;
    for (let seed = 1; seed <= 30; seed++) {
      const base = board(seed), rand = rng(seed * 7);
      const sol = buildSolution(base, 50, rand);
      if (!sol) continue;
      const made = dealLevel(base, sol, nudge(deal(sol.seq.length, 5, rand), rand), 4, rand);
      if (!made) continue;
      expect(validateLevel(made.level)).toEqual([]);
      const g = new Game(made.level);
      g.settle();
      for (const col of made.solution) { g.pick(col); g.settle(); }
      expect(g.status()).toBe('won');
      checked++;
    }
    expect(checked).toBeGreaterThan(5);
  });

  it('挪牌以后每张牌还在，每列里的先后不变', () => {
    const rand = rng(5);
    let at = deal(60, 5, rand);
    for (let k = 0; k < 50; k++) at = nudge(at, rand);
    expect(at.flat().sort((a, b) => a - b)).toEqual(Array.from({ length: 60 }, (_, i) => i));
    for (const c of at) expect(c).toEqual([...c].sort((a, b) => a - b));
  });
});
