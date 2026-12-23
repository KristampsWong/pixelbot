// 开发用关卡：public/levels.json 还没生成时，用 public/samples/levels.json 的样图凑出能玩的关卡。
// 做法：从底边开始一层层"剥"画板（每一轮拆掉所有露出来的方块），得到每块的拆除先后；
// 每种颜色按先后切成 ≤40 的牌，所有牌按"最后一块的先后"排序，轮流发进 5 列（每列 [0] 在最前面）。
import { encodeCells } from '../core/level.ts';
import type { LevelData, Tile } from '../core/types.ts';

export interface SampleLevel { w: number; h: number; palette: string[]; cells: number[]; bgStyle?: string }
export interface SamplesFile { samples: { name: string; level: SampleLevel }[] }

const MAX_TILE = 40;
const COLUMNS = 5;

/** 每块方块的拆除先后（越小越早），空格子 = -1 */
export function peelOrder(w: number, h: number, cells: ArrayLike<number>): Int32Array {
  const n = w * h;
  const order = new Int32Array(n).fill(-1);
  const filled = new Uint8Array(n);
  for (let i = 0; i < n; i++) filled[i] = cells[i] >= 0 ? 1 : 0;
  const reach = new Uint8Array(n);
  const queue = new Int32Array(n);
  let next = 0;
  for (;;) {
    // 从底边下方能走到的空格子
    reach.fill(0);
    let head = 0, tail = 0;
    for (let x = 0; x < w; x++) {
      const i = (h - 1) * w + x;
      if (!filled[i]) { reach[i] = 1; queue[tail++] = i; }
    }
    while (head < tail) {
      const i = queue[head++], x = i % w, y = (i / w) | 0;
      const visit = (j: number) => { if (!filled[j] && !reach[j]) { reach[j] = 1; queue[tail++] = j; } };
      if (x > 0) visit(i - 1);
      if (x < w - 1) visit(i + 1);
      if (y > 0) visit(i - w);
      if (y < h - 1) visit(i + w);
    }
    const layer: number[] = [];
    for (let i = 0; i < n; i++) {
      if (!filled[i]) continue;
      const x = i % w, y = (i / w) | 0;
      if (y === h - 1 || (x > 0 && reach[i - 1]) || (x < w - 1 && reach[i + 1]) || (y > 0 && reach[i - w]) || (y < h - 1 && reach[i + w])) {
        layer.push(i);
      }
    }
    if (layer.length === 0) break;
    for (const i of layer) { order[i] = next++; filled[i] = 0; }
  }
  return order;
}

export function sampleToLevel(name: string, s: SampleLevel, id: number): LevelData {
  const { w, h, palette, cells } = s;
  const order = peelOrder(w, h, cells);
  const byColor: number[][] = palette.map(() => []);
  for (let i = 0; i < w * h; i++) if (cells[i] >= 0) byColor[cells[i]].push(i);
  const tiles: { tile: Tile; key: number }[] = [];
  byColor.forEach((list, color) => {
    if (list.length === 0) return;
    list.sort((a, b) => order[a] - order[b]);
    const parts = Math.ceil(list.length / MAX_TILE);
    let start = 0;
    for (let p = 0; p < parts; p++) {
      const end = Math.round(((p + 1) * list.length) / parts);
      tiles.push({ tile: { color, count: end - start }, key: order[list[end - 1]] });
      start = end;
    }
  });
  tiles.sort((a, b) => a.key - b.key);
  const columns: Tile[][] = Array.from({ length: COLUMNS }, () => []);
  tiles.forEach((t, k) => columns[k % COLUMNS].push(t.tile));
  return {
    id, name, w, h, palette: palette.slice(), cells: encodeCells(cells), columns, slots: 5, difficulty: 0, tags: ['dev'],
  };
}

export function buildDevLevels(file: SamplesFile): LevelData[] {
  return file.samples.map((s, k) => sampleToLevel(s.name, s.level, k + 1));
}
