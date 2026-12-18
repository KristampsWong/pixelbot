// 关卡数据的编解码小工具（已实现，各方共用）
import type { LevelData, Tile } from './types.ts';

export const EMPTY = -1;
/** 墙：拆不掉、不用拆、机器人穿不过去。cells 字符串里写 '#' */
export const WALL = -2;

/** cells 字符串 → Int16Array（-1 = 空，-2 = 墙，>=0 = palette 下标） */
export function decodeCells(level: Pick<LevelData, 'cells' | 'w' | 'h'>): Int16Array {
  const { cells, w, h } = level;
  if (cells.length !== w * h) throw new Error(`cells 长度 ${cells.length} ≠ ${w}×${h}`);
  const out = new Int16Array(w * h);
  for (let i = 0; i < cells.length; i++) {
    const ch = cells[i];
    out[i] = ch === '.' ? EMPTY : ch === '#' ? WALL : parseInt(ch, 36);
  }
  return out;
}

/** Int16Array / number[] → cells 字符串 */
export function encodeCells(cells: ArrayLike<number>): string {
  let s = '';
  for (let i = 0; i < cells.length; i++) {
    const v = cells[i];
    if (v > 35) throw new Error('最多 36 种颜色');
    s += v === WALL ? '#' : v < 0 ? '.' : v.toString(36);
  }
  return s;
}

/** 每种颜色有多少块 */
export function colorCounts(level: LevelData): number[] {
  const counts = new Array(level.palette.length).fill(0);
  for (const v of decodeCells(level)) if (v >= 0) counts[v]++;
  return counts;
}

/** 检查关卡数据自洽：每种颜色的牌加起来 = 这种颜色的方块数 */
export function validateLevel(level: LevelData): string[] {
  const errors: string[] = [];
  const counts = colorCounts(level);
  const tiles = new Array(level.palette.length).fill(0);
  for (const col of level.columns) for (const t of col as Tile[]) {
    if (t.color < 0 || t.color >= level.palette.length) errors.push(`牌的颜色 ${t.color} 越界`);
    else tiles[t.color] += t.count;
    if (!(t.count > 0)) errors.push(`牌的数量 ${t.count} 不合法`);
  }
  counts.forEach((n, c) => { if (n !== tiles[c]) errors.push(`颜色 ${c}：方块 ${n} 块，牌合计 ${tiles[c]}`); });
  // 绑定：每个编号正好两张，在相邻两列
  const links = new Map<number, number[]>();
  level.columns.forEach((col, c) => { for (const t of col as Tile[]) if (t.link !== undefined) { const a = links.get(t.link) ?? []; a.push(c); links.set(t.link, a); } });
  for (const [id, cols] of links) {
    if (cols.length !== 2) errors.push(`绑定 ${id}：有 ${cols.length} 张牌，应该正好 2 张`);
    else if (Math.abs(cols[0] - cols[1]) !== 1) errors.push(`绑定 ${id}：两张牌在第 ${cols[0]} 和第 ${cols[1]} 列，不相邻`);
  }
  return errors;
}
