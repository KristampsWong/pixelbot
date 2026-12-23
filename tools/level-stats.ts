// 关卡体检：node tools/level-stats.ts [levels.json] [--ids 1,2,3] [--every 25] [--n 40] [--board]
// 每关报告：颜色数、牌数，以及三种模拟玩家（见 players.ts）一次过关的概率。
import fs from 'node:fs';
import { decodeCells } from '../src/core/level.ts';
import type { LevelsFile } from '../src/core/types.ts';
import { rng } from './pixelize.mjs';
import { winRate } from './players.ts';
import type { Player } from './players.ts';

const argv = process.argv.slice(2);
const argVal = (name: string) => { const k = argv.indexOf(name); return k >= 0 ? argv[k + 1] : undefined; };
const file = argv[0] && !argv[0].startsWith('--') ? argv[0] : 'public/levels.json';
const N = Number(argVal('--n') ?? 40);
const every = Number(argVal('--every') ?? 1);
const ids = argVal('--ids')?.split(',').map(Number);
const levels = (JSON.parse(fs.readFileSync(file, 'utf8')) as LevelsFile).levels.filter((l) => (ids ? ids.includes(l.id) : (l.id - 1) % every === 0));

const pct = (x: number) => `${Math.round(x * 100)}%`.padStart(4);
const PLAYERS: [Player, string][] = [['careful', '看数字'], ['ahead', '试一步'], ['deep', '看两步']];
const sum = PLAYERS.map(() => 0);
for (const L of levels) {
  const tiles = L.columns.flat().filter((t) => t.lock === undefined);
  const rand = rng(L.id * 977);
  const rates = PLAYERS.map(([who]) => winRate(L, who, N, rand).win);
  rates.forEach((r, k) => { sum[k] += r; });
  console.log(`#${String(L.id).padStart(3)} ${L.name.padEnd(18)} ${L.w}×${L.h} ${String(L.palette.length).padStart(2)}色 牌${String(tiles.length).padStart(3)} 均${(tiles.reduce((a, t) => a + t.count, 0) / tiles.length).toFixed(1).padStart(5)} | ${PLAYERS.map(([, name], k) => `${name}${pct(rates[k])}`).join('  ')}`);
  if (argv.includes('--board')) {
    const cells = decodeCells(L);
    for (let y = 0; y < L.h; y++) console.log('   ' + [...cells.slice(y * L.w, (y + 1) * L.w)].map((v) => (v === -2 ? '█' : v < 0 ? ' ' : v.toString(36))).join(''));
  }
}
console.log(`平均（${levels.length} 关）：${PLAYERS.map(([, name], k) => `${name}${pct(sum[k] / levels.length)}`).join('  ')}`);
