// 关卡体检：node tools/level-stats.ts [levels.json] [--ids 1,2,3] [--board] [--slots 3,4,5] [--n 40]
// 每关报告：牌数、墙数、求解器分数，以及不同槽位数下"能拆就拆"贪心玩家和随机乱点玩家的胜率。
import fs from 'node:fs';
import { Game } from '../src/core/game.ts';
import { decodeCells } from '../src/core/level.ts';
import type { LevelData, LevelsFile } from '../src/core/types.ts';
import { rng } from './pixelize.mjs';

const argv = process.argv.slice(2);
const argVal = (name: string) => { const k = argv.indexOf(name); return k >= 0 ? argv[k + 1] : undefined; };
const file = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'public/levels.json';
const N = Number(argVal('--n') ?? 40);
const slotList = (argVal('--slots') ?? '').split(',').filter(Boolean).map(Number);
const ids = argVal('--ids')?.split(',').map(Number);
const levels = (JSON.parse(fs.readFileSync(file, 'utf8')) as LevelsFile).levels.filter((l) => !ids || ids.includes(l.id));

/** eps = 随便点的概率（1 = 完全随机）；返回是否赢 */
function play(level: LevelData, rand: () => number, eps: number): boolean {
  const g = new Game(level);
  g.recordUndo = false;
  g.settle();
  while (g.status() === 'playing') {
    const options = g.columns().map((_, c) => c).filter((c) => g.canPick(c));
    const active = options.filter((c) => g.pickGroup(c)!.some((col) => {
      const color = g.columns()[col][0].color;
      for (let i = 0; i < g.w * g.h; i++) if (g.cell(i) === color && g.isExposed(i)) return true;
      return false;
    }));
    const pool = active.length > 0 && rand() >= eps ? active : options;
    g.pick(pool[Math.floor(rand() * pool.length)]);
    g.settle();
  }
  return g.status() === 'won';
}

const pct = (x: number) => `${Math.round(x * 100)}%`.padStart(4);
const agg: Record<string, number[]> = {};
for (const L of levels) {
  const cells = decodeCells(L);
  const walls = cells.filter((v) => v === -2).length;
  const tiles = L.columns.flat();
  let line = `#${String(L.id).padStart(3)} ${L.name.padEnd(18)} ${L.w}×${L.h} 墙${String(walls).padStart(4)} 牌${String(tiles.length).padStart(3)} 均${(tiles.reduce((a, t) => a + t.count, 0) / tiles.length).toFixed(1).padStart(5)} 分${L.difficulty.toFixed(2)}`;
  for (const s of slotList.length ? slotList : [L.slots]) {
    const lv = { ...L, slots: s };
    const r = rng(L.id * 977 + s);
    let greedy = 0, random = 0;
    for (let k = 0; k < N; k++) { if (play(lv, r, 0)) greedy++; if (play(lv, r, 1)) random++; }
    line += ` | ${s}槽 贪心${pct(greedy / N)} 乱点${pct(random / N)}`;
    (agg[`${s}g`] ??= []).push(greedy / N);
    (agg[`${s}r`] ??= []).push(random / N);
  }
  console.log(line);
  if (argv.includes('--board')) {
    for (let y = 0; y < L.h; y++) {
      let row = '';
      for (let x = 0; x < L.w; x++) { const v = cells[y * L.w + x]; row += v === -2 ? '█' : v < 0 ? ' ' : v.toString(36); }
      console.log('   ' + row);
    }
  }
}
const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / a.length;
console.log('平均：' + Object.entries(agg).map(([k, v]) => `${k.replace('g', '槽贪心').replace('r', '槽乱点')} ${pct(avg(v))}`).join('  '));
