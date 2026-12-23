// 关卡数据的编解码小工具（已实现，各方共用）
import type { Crate, LevelData, Tile } from './types.ts';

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
    if (t.lock !== undefined) continue;
    if (t.color < 0 || t.color >= level.palette.length) errors.push(`牌的颜色 ${t.color} 越界`);
    else tiles[t.color] += t.count;
    if (!(t.count > 0)) errors.push(`牌的数量 ${t.count} 不合法`);
  }
  counts.forEach((n, c) => { if (n !== tiles[c]) errors.push(`颜色 ${c}：方块 ${n} 块，牌合计 ${tiles[c]}`); });
  // 绑定：每组 2~3 张；同一列里要上下相连，跨列要相邻
  const links = new Map<number, [number, number][]>();
  level.columns.forEach((col, c) => col.forEach((t, k) => { if (t.link !== undefined) links.set(t.link, [...(links.get(t.link) ?? []), [c, k]]); }));
  for (const [id, at] of links) {
    if (at.length < 2 || at.length > 3) errors.push(`绑定 ${id}：有 ${at.length} 张牌，应该是 2~3 张`);
    for (let k = 1; k < at.length; k++) {
      const [c0, r0] = at[k - 1], [c1, r1] = at[k];
      if (c1 === c0 ? r1 !== r0 + 1 : c1 !== c0 + 1) errors.push(`绑定 ${id}：第 ${c0} 列第 ${r0} 张和第 ${c1} 列第 ${r1} 张不相邻`);
    }
  }
  // 锁和钥匙一一对应
  const locks = level.columns.flat().filter((t) => t.lock !== undefined).map((t) => t.lock!).sort((a, b) => a - b);
  if (locks.join() !== (level.keys ?? []).map((_, k) => k).join()) errors.push(`锁 [${locks}] 和 ${level.keys?.length ?? 0} 把钥匙对不上`);
  const taken = new Set<number>();
  for (const [k, key] of (level.keys ?? []).entries()) {
    if (!key.cells.length) errors.push(`钥匙 ${k}：没有格子`);
    for (const c of key.cells) {
      if (level.cells[c] !== '#') errors.push(`钥匙 ${k}：格子 ${c} 不是 '#'`);
      if (taken.has(c)) errors.push(`钥匙 ${k}：格子 ${c} 重复`);
      taken.add(c);
    }
  }
  // 木箱：在画板里、不重叠、下面都是方块；要的数量只靠箱子外面的方块就够
  const outside = counts.slice();
  for (const [k, b] of (level.crates ?? []).entries()) {
    if (b.x < 0 || b.y < 0 || b.w < 1 || b.h < 1 || b.x + b.w > level.w || b.y + b.h > level.h) { errors.push(`木箱 ${k}：超出画板`); continue; }
    for (const c of crateCells(b, level.w)) {
      const v = parseInt(level.cells[c], 36);
      if (!(v >= 0)) errors.push(`木箱 ${k}：格子 ${c} 下面不是方块`);
      else outside[v]--;
      if (taken.has(c)) errors.push(`木箱 ${k}：格子 ${c} 重复`);
      taken.add(c);
    }
  }
  for (const [k, b] of (level.crates ?? []).entries()) if (!(b.need >= 1 && b.need <= outside[b.color])) errors.push(`木箱 ${k}：要 ${b.need} 块，箱子外面只有 ${outside[b.color]} 块`);
  return errors;
}

/** 木箱盖住的格子 */
export function crateCells(b: Crate, boardW: number): number[] {
  const out: number[] = [];
  for (let y = b.y; y < b.y + b.h; y++) for (let x = b.x; x < b.x + b.w; x++) out.push(y * boardW + x);
  return out;
}
