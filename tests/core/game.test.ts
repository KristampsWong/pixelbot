import { describe, it, expect } from 'vitest';
import { Game, type Claim } from '../../src/core/game.ts';
import { validateLevel } from '../../src/core/level.ts';
import { mk, randomLevel, rng } from './helpers.ts';

function exposedMap(g: Game): string {
  let s = '';
  for (let y = 0; y < g.h; y++) {
    for (let x = 0; x < g.w; x++) {
      const v = g.cell(y * g.w + x);
      s += g.isExposed(y * g.w + x) ? 'E' : v === -2 ? 'W' : v < 0 ? '.' : '#';
    }
    s += '\n';
  }
  return s;
}

/** 检查一次认领的路径是否合法（在认领之后、拿起之前调用） */
function checkClaim(g: Game, c: Claim) {
  const { w, h } = g;
  expect(g.isReserved(c.cell)).toBe(true);
  expect(g.cell(c.cell)).toBe(c.color);
  const ty = Math.floor(c.cell / w);
  const entry = c.path[0] ?? c.cell;
  expect(entry % w).toBe(c.entryX);
  if (c.entrySide === 'bottom') expect(Math.floor(entry / w)).toBe(h - 1);
  else if (c.entrySide === 'top') expect(Math.floor(entry / w)).toBe(0);
  else expect(entry % w).toBe(c.entrySide === 'left' ? 0 : w - 1);
  if (c.stand === -1) {
    expect(c.path).toEqual([]);
    return;
  }
  expect(c.path.length).toBeGreaterThan(0);
  expect(c.path[c.path.length - 1]).toBe(c.stand);
  for (const p of c.path) expect(g.cell(p)).toBe(-1); // 只走空格子
  for (let k = 1; k < c.path.length; k++) {
    const a = c.path[k - 1], b = c.path[k];
    const d = Math.abs((a % w) - (b % w)) + Math.abs(Math.floor(a / w) - Math.floor(b / w));
    expect(d).toBe(1); // 四连通
  }
  const d = Math.abs((c.stand % w) - (c.cell % w)) + Math.abs(Math.floor(c.stand / w) - ty);
  expect(d).toBe(1); // 站立格挨着目标
}

describe('exposure', () => {
  it('all four edges are exposed; the centre is buried', () => {
    const g = new Game(mk(['000', '000', '000'], [[[0, 9]]]));
    expect(exposedMap(g)).toBe('EEE\nE#E\nEEE\n');
    expect(g.remainingBlocks()).toBe(9);
  });

  it('a sealed empty pocket does not expose its neighbours', () => {
    const g = new Game(mk(['00000', '00000', '00.00', '00000', '00000'], [[[0, 24]]]));
    expect(exposedMap(g)).toBe('EEEEE\nE###E\nE#.#E\nE###E\nEEEEE\n');
  });

  it('walls are not blocks, not entries, and cannot be walked through', () => {
    const g = new Game(mk(['#####', '#000#', '#0.0#', '#0.0#', '##.##'], [[[0, 7]]]));
    expect(g.remainingBlocks()).toBe(7);
    // 只有底边中间的空格是入口；墙后面的方块要等通道打开
    expect(exposedMap(g)).toBe('WWWWW\nW#E#W\nWE.EW\nWE.EW\nWW.WW\n');
    g.pick(0);
    g.settle();
    expect(g.status()).toBe('won');
  });

  it('blocks sealed behind walls are never exposed', () => {
    const g = new Game(mk(['.....', '.###.', '.#0#.', '.###.', '.....'], [[[0, 1]]]));
    expect(g.isExposed(12)).toBe(false);
    g.pick(0);
    g.settle();
    expect(g.status()).toBe('lost');
  });

  it('the top edge is an entry', () => {
    const g = new Game(mk(['1.1', '101', '111'], [[[0, 1]], [[1, 7]]], 1));
    g.pick(0);
    const c = g.claim(0)!;
    expect(c).toMatchObject({ cell: 4, entrySide: 'top', stand: 1, path: [1] });
    checkClaim(g, c);
  });

  it('an empty channel from the bottom exposes the cells around it', () => {
    const g = new Game(mk(['000', '0.0', '0.0'], [[[0, 7]]]));
    expect(exposedMap(g)).toBe('EEE\nE.E\nE.E\n');
  });

  it('removing a block exposes what was behind it, and opens sealed pockets', () => {
    // 顶上一排墙：顶边不是入口
    const g = new Game(mk(['####', '1111', '1..1', '1011', '1011'], [[[0, 2]], [[1, 12]]], 1));
    g.pick(0);
    // 底边 x=1 那块 → 然后它上面那块 → 打通空洞
    let c = g.claim(0, 1)!;
    expect(c.cell).toBe(17);
    g.pickup(c.cell);
    expect(g.isExposed(13)).toBe(true);
    c = g.claim(0)!;
    expect(c.cell).toBe(13);
    expect(c.path).toEqual([17]);
    expect(c.stand).toBe(17);
    expect(g.isExposed(5)).toBe(false);
    g.pickup(13);
    // 空洞 9,10 现在可达：它们上面的 5,6 露出来了
    expect(g.isExposed(5)).toBe(true);
    expect(g.isExposed(6)).toBe(true);
    expect(g.isExposed(8)).toBe(true);
  });
});

describe('claim', () => {
  it('produces valid paths (handmade corridor)', () => {
    const rows = [
      '1111111',
      '1.....1',
      '1.000.1',
      '1.0.0.1',
      '1.0.0.1',
      '1...0.1',
      '11110.1',
    ];
    // 底边能进的只有 x=5（'.'），x=4 是 0
    const lv = mk(rows, [[[1, 0 + rows.join('').split('').filter((c) => c === '1').length]], [[0, rows.join('').split('').filter((c) => c === '0').length]]]);
    expect(validateLevel(lv)).toEqual([]);
    const g = new Game(lv);
    g.pick(1); // 颜色 0
    const c = g.claim(0)!;
    checkClaim(g, c);
    // 默认 hintX = 3：底边的 (4,6) 是 0，直接站在画板外拆
    expect(c.cell).toBe(6 * 7 + 4);
    expect(c.stand).toBe(-1);
    const c2 = g.claim(0)!;
    checkClaim(g, c2);
    expect(c2.stand).toBeGreaterThanOrEqual(0);
    expect(c2.entryX).toBe(5);
  });

  it('bottom row target: stand = -1, empty path, entryX = its column; hintX picks the nearest', () => {
    const g = new Game(mk(['00000', '00000'], [[[0, 10]]]));
    g.pick(0);
    const mid = g.claim(0)!;
    expect(mid).toMatchObject({ cell: 7, stand: -1, entryX: 2, path: [] });
    const left = g.claim(0, 0)!;
    expect(left).toMatchObject({ cell: 5, stand: -1, entryX: 0, path: [] });
    const right = g.claim(0, 4)!;
    expect(right).toMatchObject({ cell: 9, stand: -1, entryX: 4, path: [] });
  });

  it('claims blocks directly from both sides and walks through the left opening', () => {
    const g = new Game(mk(['###', '102', '330'], [[[1, 1]], [[2, 1]], [[0, 2]], [[3, 2]]], 2));
    g.pick(0);
    const left = g.claim(0)!;
    expect(left).toMatchObject({ cell: 3, entrySide: 'left', stand: -1, path: [] });
    g.pickup(left.cell);
    g.pick(1);
    const right = g.claim(0, 2)!;
    expect(right).toMatchObject({ cell: 5, entrySide: 'right', stand: -1, path: [] });
    // 右边机器人还在路上；上方中间的方块只能从左边的空格拆。
    g.pick(2);
    const c = g.claim(0)!;
    expect(c.entrySide).toBe('bottom');
    g.pickup(c.cell);
    const interior = g.claim(0)!;
    expect(interior).toMatchObject({ cell: 4, entrySide: 'left', stand: 3, path: [3] });
    checkClaim(g, interior);
  });

  it('reserved cells block others and cannot be re-claimed', () => {
    const g = new Game(mk(['###', '212', '202'], [[[0, 1]], [[1, 1]], [[2, 4]]], 2));
    g.pick(0);
    g.pick(1);
    const c = g.claim(0)!;
    expect(c.cell).toBe(7);
    expect(g.isReserved(7)).toBe(true);
    expect(g.isExposed(7)).toBe(false);
    expect(g.claim(0)).toBeNull(); // 槽位已经空了
    expect(g.isExposed(4)).toBe(false);
    expect(g.canClaim(1)).toBe(false);
    expect(g.claim(1)).toBeNull();
    g.pickup(7);
    expect(g.isExposed(4)).toBe(true);
    expect(g.canClaim(1)).toBe(true);
  });

  it('two slots of the same color never claim the same cell', () => {
    const g = new Game(mk(['###', '000', '000'], [[[0, 3]], [[0, 3]]], 2));
    g.pick(0);
    g.pick(1);
    const seen = new Set<number>();
    for (let k = 0; k < 3; k++) {
      for (const s of [0, 1]) {
        const c = g.claim(s);
        if (c) { expect(seen.has(c.cell)).toBe(false); seen.add(c.cell); }
      }
    }
    expect(seen.size).toBe(5); // 上边中间的格子还被挡住
  });

  it('slot is freed when remaining hits 0 while the robot is still in flight', () => {
    const g = new Game(mk(['00', '00'], [[[0, 1], [0, 3]]], 1));
    g.pick(0);
    expect(g.slots()[0]).toEqual({ color: 0, total: 1, remaining: 1 });
    expect(g.canPick(0)).toBe(false); // 没有空槽位
    const c = g.claim(0)!;
    expect(g.slots()[0]).toBeNull();
    expect(g.inFlight()).toBe(1);
    expect(g.canPick(0)).toBe(true);
    expect(g.pick(0)).toBe(0);
    g.pickup(c.cell);
    expect(g.inFlight()).toBe(0);
    expect(g.remainingBlocks()).toBe(3);
  });

  it('pickup on an unclaimed cell throws; pick on an empty column throws', () => {
    const g = new Game(mk(['0'], [[[0, 1]], []], 1));
    expect(() => g.pickup(0)).toThrow();
    expect(() => g.pick(1)).toThrow();
  });

  it('is deterministic: same state + same hintX → same claim (also across clones)', () => {
    for (let seed = 1; seed <= 5; seed++) {
      const lv = randomLevel(seed, 12, 10, 4, 0.15);
      const a = new Game(lv), b = new Game(lv);
      const r = rng(seed * 7);
      for (let step = 0; step < 400 && a.status() === 'playing'; step++) {
        const col = a.columns().findIndex((_, i) => a.canPick(i));
        if (col >= 0 && r() < 0.3) { a.pick(col); b.pick(col); }
        const s = a.slots().findIndex((x) => x !== null);
        if (s < 0) continue;
        const hint = r() < 0.5 ? undefined : r() * 12;
        const ca = a.clone().claim(s, hint);
        const cb = b.claim(s, hint);
        const ca2 = a.claim(s, hint);
        expect(cb).toEqual(ca);
        expect(ca2).toEqual(ca);
        if (ca && r() < 0.8) { a.pickup(ca.cell); b.pickup(ca.cell); }
        expect(a.stateKey()).toBe(b.stateKey());
      }
    }
  });

  it('all claims during random play have valid paths (default and custom hintX)', () => {
    for (let seed = 1; seed <= 8; seed++) {
      const lv = randomLevel(seed, 10, 12, 3, 0.2, 4, 5);
      const g = new Game(lv);
      const r = rng(seed);
      const flying: number[] = [];
      let guard = 0;
      while (g.status() === 'playing' && guard++ < 5000) {
        const cols = g.columns().map((_, i) => i).filter((i) => g.canPick(i));
        if (cols.length && r() < 0.3) g.pick(cols[Math.floor(r() * cols.length)]);
        const slots = g.slots().map((_, i) => i).filter((i) => g.canClaim(i));
        if (slots.length && r() < 0.7) {
          const s = slots[Math.floor(r() * slots.length)];
          const c = g.claim(s, r() < 0.5 ? undefined : r() * 10 - 1)!;
          expect(c).not.toBeNull();
          checkClaim(g, c);
          flying.push(c.cell);
        } else if (flying.length) {
          g.pickup(flying.splice(Math.floor(r() * flying.length), 1)[0]);
        } else if (!cols.length && !slots.length) break;
      }
      expect(['won', 'lost', 'playing']).toContain(g.status());
    }
  });
});

/** 从每个入口独立做 BFS，验证所选路线的代价。 */
function bruteMinCost(g: Game, color: number, hint: number): number {
  const { w, h } = g;
  const n = w * h;
  let best = Infinity;
  for (let b = 0; b < n; b++) {
    const ex = b % w, row = Math.floor(b / w);
    const side = ex === 0 || ex === w - 1;
    if (row !== h - 1 && !side && row !== 0) continue;
    const depth = row === h - 1 || side ? h - 1 - row : h; // 顶边：绕到画板上方
    const off = depth + Math.abs(ex - hint) * 0.35;
    if (g.cell(b) === color && !g.isReserved(b)) best = Math.min(best, off);
    if (g.cell(b) !== -1) continue;
    const dist = new Array(n).fill(-1);
    dist[b] = 1;
    const q = [b];
    while (q.length) {
      const i = q.shift()!;
      const x = i % w;
      for (const j of [i - w, x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i + w]) {
        if (j < 0 || j >= n) continue;
        if (g.cell(j) === color && !g.isReserved(j)) best = Math.min(best, dist[i] + off);
        if (g.cell(j) === -1 && dist[j] < 0) { dist[j] = dist[i] + 1; q.push(j); }
      }
    }
  }
  return best;
}

describe('claim picks the cheapest target', () => {
  it('matches a brute-force search (default and custom hintX)', () => {
    const fuzz = Number(process.env.FUZZ ?? 0);
    for (let seed = 1; seed <= 6 + fuzz; seed++) {
      const lv = randomLevel(seed, 11 + (seed % 5), 9 + (seed % 7), 3 + (seed % 3), 0.1 + (seed % 4) * 0.08);
      const g = new Game(lv);
      const r = rng(seed + 100);
      let guard = 0;
      while (g.status() === 'playing' && guard++ < 3000) {
        const col = g.columns().findIndex((_, i) => g.canPick(i));
        if (col >= 0) g.pick(col);
        const s = g.slots().findIndex((_, i) => g.canClaim(i));
        if (s < 0) { if (col < 0) break; continue; }
        const hint = r() < 0.5 ? (g.w - 1) / 2 : r() * 12 - 1;
        const expected = bruteMinCost(g, g.slots()[s]!.color, hint);
        const c = g.claim(s, hint)!;
        const entry = c.path[0] ?? c.cell;
        const depth = c.entrySide === 'top' ? g.h : g.h - 1 - Math.floor(entry / g.w);
        const cost = depth + c.path.length + Math.abs(c.entryX - hint) * 0.35;
        expect(cost).toBeCloseTo(expected, 9);
        g.pickup(c.cell);
      }
      expect(g.status()).not.toBe('playing');
    }
  });
});

describe('status', () => {
  it('wins when every block is removed', () => {
    const g = new Game(mk(['01', '10'], [[[0, 2]], [[1, 2]]], 2));
    g.pick(0);
    g.pick(1);
    g.settle();
    expect(g.remainingBlocks()).toBe(0);
    expect(g.status()).toBe('won');
    expect(g.canPick(0)).toBe(false);
  });

  it('loses when all slots are full, nothing is claimable and nothing is in flight', () => {
    const g = new Game(mk(['###', '323', '313', '303'], [[[2, 1]], [[1, 1]], [[0, 1]], [[3, 6]]], 2));
    g.pick(0);
    expect(g.status()).toBe('playing');
    g.pick(1);
    expect(g.status()).toBe('lost');
    expect(g.canPick(2)).toBe(false);
  });

  it('is NOT lost while a robot is in flight', () => {
    const g = new Game(mk(['###', '323', '313', '303'], [[[2, 1]], [[1, 1]], [[0, 1]], [[3, 6]]], 2));
    g.pick(2);
    const c = g.claim(0)!; // 0 被认领，槽位空出来
    g.pick(0);
    g.pick(1); // 槽位全满；1 被认领中的 0 挡着
    expect(g.canClaim(0)).toBe(false);
    expect(g.canClaim(1)).toBe(false);
    expect(g.inFlight()).toBe(1);
    expect(g.status()).toBe('playing');
    g.pickup(c.cell);
    expect(g.status()).toBe('playing');
    g.settle();
    g.pick(3);
    g.settle();
    expect(g.status()).toBe('won');
  });
});

describe('undo / restart', () => {
  it('undo restores the settled view before the last pick', () => {
    const lv = mk(['11', '00'], [[[0, 2]], [[1, 2]]], 2);
    const g = new Game(lv);
    expect(g.canUndo()).toBe(false);
    g.pick(0);
    const c = g.claim(0)!; // 认领了一块 0，还没拿起
    expect(g.inFlight()).toBe(1);
    g.pick(1); // 快照：c.cell 视为已经拆掉
    g.claim(0);
    expect(g.canUndo()).toBe(true);
    g.undo();
    expect(g.inFlight()).toBe(0);
    expect(g.cell(c.cell)).toBe(-1);
    expect(g.isReserved(c.cell)).toBe(false);
    expect(g.remainingBlocks()).toBe(3);
    expect(g.columns()[1].length).toBe(1);
    expect(g.slots()[0]).toEqual({ color: 0, total: 2, remaining: 1 });
    expect(g.slots()[1]).toBeNull();
    // c.cell 空了 → 它上面那块露出来
    expect(g.isExposed(c.cell - 2)).toBe(true);
    g.undo();
    expect(g.canUndo()).toBe(false);
    expect(g.stateKey()).toBe(new Game(lv).stateKey());
    g.undo(); // 没有可撤销的：什么都不做
    expect(g.stateKey()).toBe(new Game(lv).stateKey());
  });

  it('restart goes back to the start and clears history', () => {
    const lv = mk(['11', '00'], [[[0, 2]], [[1, 2]]], 2);
    const g = new Game(lv);
    g.pick(0);
    g.settle();
    g.pick(1);
    g.claim(1);
    g.restart();
    expect(g.stateKey()).toBe(new Game(lv).stateKey());
    expect(g.canUndo()).toBe(false);
    expect(g.inFlight()).toBe(0);
    expect(g.remainingBlocks()).toBe(4);
    expect(lv.columns[0].length).toBe(1); // 关卡数据没被改
  });
});

describe('settle / clone / stateKey', () => {
  it('settle == round-robin claim() + pickup() with default hintX', () => {
    for (let seed = 1; seed <= 6; seed++) {
      const lv = randomLevel(seed, 9, 9, 3, 0.1);
      const a = new Game(lv), b = new Game(lv);
      for (let step = 0; step < 60; step++) {
        const col = a.columns().findIndex((_, i) => a.canPick(i));
        if (col < 0) break;
        a.pick(col); b.pick(col);
        a.settle();
        let progress = true;
        while (progress) {
          progress = false;
          for (let s = 0; s < b.slots().length; s++) {
            const c = b.claim(s);
            if (c) { b.pickup(c.cell); progress = true; }
          }
        }
        expect(a.stateKey()).toBe(b.stateKey());
      }
    }
  });

  it('clone is independent and drops history', () => {
    const g = new Game(mk(['00', '00'], [[[0, 4]]]));
    g.pick(0);
    const k = g.clone();
    expect(k.canUndo()).toBe(false);
    expect(k.stateKey()).toBe(g.stateKey());
    k.settle();
    expect(k.status()).toBe('won');
    expect(g.remainingBlocks()).toBe(4);
    expect(g.slots()[0]!.remaining).toBe(4);
    expect(k.stateKey()).not.toBe(g.stateKey());
  });

  it('stateKey distinguishes boards, slots, columns and in-flight claims', () => {
    const lv = mk(['000', '000'], [[[0, 3], [0, 3]]], 2);
    const g = new Game(lv);
    const k0 = g.stateKey();
    g.pick(0);
    const k1 = g.stateKey();
    const c = g.claim(0, 0)!;
    const k2 = g.stateKey();
    g.pickup(c.cell);
    const k3 = g.stateKey();
    const h = new Game(lv);
    h.pick(0);
    h.pickup(h.claim(0, 2)!.cell);
    expect(new Set([k0, k1, k2, k3, h.stateKey()]).size).toBe(5);
  });
});
