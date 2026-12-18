import { describe, it, expect } from 'vitest';
import { Game } from '../../src/core/game.ts';
import { solve } from '../../src/core/solver.ts';
import { randomLevel } from './helpers.ts';

// 界面用 settleClaims() 驱动动画：它必须和 settle() 走出完全相同的状态，
// 并且按返回顺序依次拿起时，每条路径在轮到它时都是通的。
describe('settleClaims', () => {
  it('reaches exactly the same state as settle() and its paths are valid in order', () => {
    for (let seed = 1; seed <= 40; seed++) {
      const lv = randomLevel(seed, 10, 9, 4, 0.08);
      const sol = solve(lv).solution;
      const a = new Game(lv);
      const b = new Game(lv);
      a.settle();
      const visual = Int8Array.from({ length: lv.w * lv.h }, (_, i) => (lv.cells[i] === '.' ? 0 : 1));
      const replay = (claims: ReturnType<Game['settleClaims']>) => {
        for (const c of claims) {
          for (const p of c.path) expect(visual[p]).toBe(0); // 路上的格子已经被前面的认领拆掉
          const entry = c.path[0] ?? c.cell;
          if (c.entrySide === 'bottom') expect(Math.floor(entry / lv.w)).toBe(lv.h - 1);
          else if (c.entrySide === 'top') expect(Math.floor(entry / lv.w)).toBe(0);
          else expect(entry % lv.w).toBe(c.entrySide === 'left' ? 0 : lv.w - 1);
          expect(visual[c.cell]).toBe(1);
          visual[c.cell] = 0;
        }
      };
      replay(b.settleClaims());
      expect(b.stateKey()).toBe(a.stateKey());
      for (const col of sol ?? []) {
        if (a.status() !== 'playing') break;
        a.pick(col); a.settle();
        b.pick(col); replay(b.settleClaims());
        expect(b.stateKey()).toBe(a.stateKey());
        expect(b.inFlight()).toBe(0);
      }
      if (sol) expect(b.status()).toBe('won');
    }
  });
});
