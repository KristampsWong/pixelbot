import type { LevelData, Tile } from '../../src/core/types.ts';
import { encodeCells } from '../../src/core/level.ts';

/** rows：从上到下，每行一个字符串，'.' = 空，'#' = 墙，'0'..'9' = 颜色 */
export function mk(rows: string[], columns: [number, number][][], slots = 5): LevelData {
  const h = rows.length, w = rows[0].length;
  const cells = rows.join('');
  let maxC = 0;
  for (const ch of cells) if (ch !== '.' && ch !== '#') maxC = Math.max(maxC, parseInt(ch, 36));
  for (const col of columns) for (const [c] of col) maxC = Math.max(maxC, c);
  const palette = Array.from({ length: maxC + 1 }, (_, i) => '#' + (i * 0x1f3a5b % 0xffffff).toString(16).padStart(6, '0'));
  return {
    id: 1, name: 'test', w, h, palette, cells,
    columns: columns.map((col) => col.map(([color, count]): Tile => ({ color, count }))),
    slots, difficulty: 0,
  };
}

/** 简单的确定性随机数 */
export function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 0x100000000;
  };
}

/** 随机关卡：随机颜色的画板（可带空洞），每种颜色切成几张牌，随机发到 nCols 列 */
export function randomLevel(seed: number, w: number, h: number, colors: number, holes = 0.1, nCols = 4, slots = 5): LevelData {
  const r = rng(seed);
  const cells: number[] = [];
  for (let i = 0; i < w * h; i++) cells.push(r() < holes ? -1 : Math.floor(r() * colors));
  const counts = new Array(colors).fill(0);
  for (const v of cells) if (v >= 0) counts[v]++;
  const tiles: Tile[] = [];
  counts.forEach((n, c) => {
    while (n > 0) { const k = Math.min(n, 1 + Math.floor(r() * 6)); tiles.push({ color: c, count: k }); n -= k; }
  });
  for (let i = tiles.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [tiles[i], tiles[j]] = [tiles[j], tiles[i]]; }
  const columns: Tile[][] = Array.from({ length: nCols }, () => []);
  tiles.forEach((t, i) => columns[i % nCols].push(t));
  return {
    id: 1, name: 'rand', w, h,
    palette: Array.from({ length: colors }, (_, i) => '#' + (i * 0x2a1b3c % 0xffffff).toString(16).padStart(6, '0')),
    cells: encodeCells(cells), columns, slots, difficulty: 0,
  };
}
