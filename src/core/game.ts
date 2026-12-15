// 规则引擎（接口约定）。子代理 A 负责实现函数体；签名和语义不要改，界面和求解器都依赖它。
// 纯逻辑：不碰 DOM / three.js，不管动画时间。界面负责"什么时候"调用 claim / pickup。
//
// 规则：
// - 画板 w×h，第 h-1 行是底边，机器人只能从底边下方进入，在画板里只能走已经空掉的格子（上下左右四连通）。
// - 一个有颜色的方块"露出来"= 它在底边那一行，或者它上下左右有一个空格子能从底边走到。
// - 牌区有若干列，只能点每列最前面那张。点了之后放进第一个空槽位。
// - 槽位上的牌派机器人去拆同色的、露出来的方块，每派一个（claim）数量减 1。数量减到 0 时槽位立刻空出来，
//   已经派出去的机器人照常完成。
// - 已认领（claim）但还没拿起（pickup）的方块：仍然挡路、不能被别人认领。拿起之后才变空。
// - 赢：所有方块都拆完。
// - 输：所有槽位都满、没有机器人在路上（inFlight = 0）、并且没有一个槽位能认领到方块。
//   （可达性只增不减：拆方块只会让更多方块露出来，所以只要还有机器人在路上就还不算输。）
import type { LevelData, Tile } from './types.ts';
import { decodeCells } from './level.ts';

export type Status = 'playing' | 'won' | 'lost';

export interface SlotState {
  color: number;
  total: number; // 这张牌原本的数量
  remaining: number; // 还没认领的数量（> 0；到 0 时槽位变成 null）
}

/** 一次认领的结果：机器人要去拆哪块、站在哪、怎么走 */
export interface Claim {
  slot: number; // 哪个槽位派的
  color: number;
  cell: number; // 要拆的方块（格子下标）
  /** 站在哪个格子上拆它；-1 = 站在画板外、底边下方（目标方块在底边那一行时） */
  stand: number;
  /** 进入画板的那一列（0..w-1）：机器人先走到这一列的底边下方 */
  entryX: number;
  /** 从底边入口格到站立格（含两端）的格子序列；stand = -1 时为空数组。回程把它倒过来走 */
  path: number[];
}

// ---------------------------------------------------------------------------------------------
// 实现说明
// - 代价单位：走一格 = 40，入口列偏离 hintX = 7 × |2x - 2·hintX|（即 0.35 × 列差 × 40）。用整数避免浮点平局抖动。
// - 默认 hintX（画板中间）的"代价场"D[i]（空格子 i 从最便宜的入口走过来的代价，走不到 = Infinity）一直增量维护：
//   pickup 时从新空出来的格子做一次单源松弛（只会变小），整局开销很小。所以默认 hintX 的 claim 只需要
//   扫一遍这种颜色"露出、未认领"的块（每种颜色一个列表），取 (代价, 格子下标) 最小的。settle 也走这条路。
// - 传了别的 hintX 的 claim：现场做一次多源最短路（入口按代价排序 + FIFO 队列两路归并），
//   弹出第一个挨着目标的格子就停。最坏 O(w×h)。平局按固定顺序打破，结果确定。
// - seen[i] = 有色格子 i 已经露出（在底边那一行，或挨着可达的空格子）；露出只增不减。
// - 撤销快照按"结算后"保存：存快照时已认领的块直接当成空格子。
// ---------------------------------------------------------------------------------------------

const STEP = 40; // 走一格的代价
const INF = Infinity;

interface Snapshot {
  cells: Int16Array;
  cols: Tile[][];
  slots: (SlotState | null)[];
}

// 非默认 hintX 的 claim 搜索用的临时缓冲区（模块级共享：JS 单线程、claim 不会重入）
let scratchN = 0;
let sMark = new Int32Array(0); // 本轮 tentative 代价有效的标记
let sDone = new Int32Array(0); // 本轮已出队定型的标记
let sDist = new Float64Array(0);
let sPar = new Int32Array(0);
let sQNode = new Int32Array(0);
let sQCost = new Float64Array(0);
let sOrder = new Int32Array(0);
let sStamp = 0;
let sFoundStand = -1; // _search 找到的站立格
let sFoundEntry = -1; // _search 找到的入口列（站在画板外时）
function ensureScratch(n: number, w: number) {
  if (n > scratchN || w > sOrder.length) {
    const m = Math.max(n, scratchN);
    scratchN = m;
    sMark = new Int32Array(m);
    sDone = new Int32Array(m);
    sDist = new Float64Array(m);
    sPar = new Int32Array(m);
    sQNode = new Int32Array(2 * m + 4);
    sQCost = new Float64Array(2 * m + 4);
    sOrder = new Int32Array(Math.max(w, sOrder.length));
    sStamp = 0;
  }
  if (++sStamp >= 0x7fffffff) {
    sMark.fill(0);
    sDone.fill(0);
    sStamp = 1;
  }
}
// 增量松弛用的队列（同样模块级共享）
let relaxQ = new Int32Array(0);

const KEY_ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_';

export class Game {
  readonly level: LevelData;
  readonly w: number;
  readonly h: number;
  readonly palette: string[];
  /**
   * 扩展（不在原约定里，默认 true）：false 时 pick 不存撤销快照。求解器用它省掉复制开销。
   */
  recordUndo: boolean;

  private _cells!: Int16Array; // -1 = 空
  private _reserved!: Uint8Array;
  private _seen!: Uint8Array; // 有色且已露出（不管有没有被认领）
  private _D!: Float64Array; // 默认 hintX 下的代价场（只对可达的空格子有限）
  private _off!: Float64Array; // 默认 hintX 下每个入口列的代价（长度 w）
  private _exp!: number[][]; // 每种颜色：露出且未认领的格子
  private _expPos!: Int32Array; // 格子在 _exp[颜色] 里的位置，-1 = 不在
  private _cols!: Tile[][];
  private _slots!: (SlotState | null)[];
  private _remaining!: number;
  private _inFlight!: number;
  private _history!: Snapshot[];

  constructor(level: LevelData) {
    this.level = level;
    this.w = level.w;
    this.h = level.h;
    this.palette = level.palette;
    this.recordUndo = true;
    const off = new Float64Array(level.w);
    for (let x = 0; x < level.w; x++) off[x] = 7 * Math.abs(2 * x - (level.w - 1));
    this._off = off;
    this._init();
  }

  // ------------------------------------------------------------------ 内部：初始化 / 重建
  private _init() {
    const level = this.level;
    const n = this.w * this.h;
    this._cells = decodeCells(level);
    this._reserved = new Uint8Array(n);
    this._seen = new Uint8Array(n);
    this._D = new Float64Array(n);
    this._expPos = new Int32Array(n);
    let maxColor = level.palette.length;
    for (const col of level.columns) for (const t of col) if (t.color + 1 > maxColor) maxColor = t.color + 1;
    for (let i = 0; i < n; i++) if (this._cells[i] + 1 > maxColor) maxColor = this._cells[i] + 1;
    this._exp = [];
    for (let c = 0; c < maxColor; c++) this._exp.push([]);
    this._cols = level.columns.map((c) => c.slice());
    this._slots = new Array(Math.max(0, level.slots | 0)).fill(null);
    this._inFlight = 0;
    this._history = [];
    this._rebuild();
  }

  /** 从 _cells / _reserved 重新算代价场、露出状态、剩余块数 */
  private _rebuild() {
    const { w, h } = this;
    const n = w * h;
    const cells = this._cells, D = this._D;
    this._seen.fill(0);
    this._expPos.fill(-1);
    for (const e of this._exp) e.length = 0;
    D.fill(INF);
    let remaining = 0;
    for (let i = 0; i < n; i++) if (cells[i] >= 0) remaining++;
    this._remaining = remaining;
    // 多源最短路：入口代价不是 STEP 的整数倍，所以用标号修正（SPFA，环形队列）。只在开局 / 撤销时跑
    if (relaxQ.length < n + 1) relaxQ = new Int32Array(n + 1);
    const q = relaxQ, cap = n + 1;
    const inQ = new Uint8Array(n);
    const off = this._off;
    const base = (h - 1) * w;
    let head = 0, tail = 0;
    for (let x = 0; x < w; x++) {
      const b = base + x;
      if (cells[b] < 0) { D[b] = off[x] + STEP; q[tail++] = b; inQ[b] = 1; }
    }
    while (head !== tail) {
      const i = q[head];
      head = head + 1 === cap ? 0 : head + 1;
      inQ[i] = 0;
      const x = i % w, nd = D[i] + STEP;
      for (let k = 0; k < 4; k++) {
        const j = k === 0 ? (i >= w ? i - w : -1) : k === 1 ? (x > 0 ? i - 1 : -1) : k === 2 ? (x < w - 1 ? i + 1 : -1) : (i + w < n ? i + w : -1);
        if (j < 0 || cells[j] >= 0 || nd >= D[j]) continue;
        D[j] = nd;
        if (!inQ[j]) { inQ[j] = 1; q[tail] = j; tail = tail + 1 === cap ? 0 : tail + 1; }
      }
    }
    // 露出：底边那一行的块 + 挨着可达空格子的块
    for (let x = 0; x < w; x++) if (cells[base + x] >= 0) this._markSeen(base + x);
    for (let i = 0; i < n; i++) if (D[i] !== INF) this._seeAround(i);
  }

  private _markSeen(i: number) {
    if (this._seen[i]) return;
    this._seen[i] = 1;
    if (!this._reserved[i]) {
      const list = this._exp[this._cells[i]];
      this._expPos[i] = list.length;
      list.push(i);
    }
  }

  /** 可达空格子 i 周围的有色格子都算露出 */
  private _seeAround(i: number) {
    const { w } = this;
    const cells = this._cells, seen = this._seen;
    const x = i % w;
    if (i >= w && cells[i - w] >= 0 && !seen[i - w]) this._markSeen(i - w);
    if (x > 0 && cells[i - 1] >= 0 && !seen[i - 1]) this._markSeen(i - 1);
    if (x < w - 1 && cells[i + 1] >= 0 && !seen[i + 1]) this._markSeen(i + 1);
    if (i + w < cells.length && cells[i + w] >= 0 && !seen[i + w]) this._markSeen(i + w);
  }

  /** 格子 cell 刚空出来（它一定可达）：算它的代价，再向外松弛（代价只会变小），顺便标记新露出的块 */
  private _open(cell: number) {
    const { w, h } = this;
    const n = w * h;
    const D = this._D, cells = this._cells;
    const x0 = cell % w;
    let d = cell >= (h - 1) * w ? this._off[x0] + STEP : INF;
    if (cell >= w && D[cell - w] + STEP < d) d = D[cell - w] + STEP;
    if (x0 > 0 && D[cell - 1] + STEP < d) d = D[cell - 1] + STEP;
    if (x0 < w - 1 && D[cell + 1] + STEP < d) d = D[cell + 1] + STEP;
    if (cell + w < n && D[cell + w] + STEP < d) d = D[cell + w] + STEP;
    D[cell] = d;
    if (relaxQ.length < n) relaxQ = new Int32Array(n);
    const q = relaxQ;
    let head = 0, tail = 0;
    q[tail++] = cell;
    while (head < tail) {
      const i = q[head++];
      this._seeAround(i);
      const x = i % w, nd = D[i] + STEP;
      if (i >= w && cells[i - w] < 0 && nd < D[i - w]) { D[i - w] = nd; q[tail++] = i - w; }
      if (x > 0 && cells[i - 1] < 0 && nd < D[i - 1]) { D[i - 1] = nd; q[tail++] = i - 1; }
      if (x < w - 1 && cells[i + 1] < 0 && nd < D[i + 1]) { D[i + 1] = nd; q[tail++] = i + 1; }
      if (i + w < n && cells[i + w] < 0 && nd < D[i + w]) { D[i + w] = nd; q[tail++] = i + w; }
    }
  }

  // ------------------------------------------------------------------ 查询
  /** 格子当前颜色：-1 = 空（包括已经被拿起的），>= 0 = 颜色。已认领未拿起的方块仍返回颜色 */
  cell(i: number): number { return this._cells[i]; }
  /** 已认领、还没被拿起 */
  isReserved(i: number): boolean { return this._reserved[i] === 1; }
  /** 是否露出来（可以被认领；已认领的返回 false） */
  isExposed(i: number): boolean {
    return this._cells[i] >= 0 && this._reserved[i] === 0 && this._seen[i] === 1;
  }
  /** 还剩多少块方块没拿起（含已认领未拿起的） */
  remainingBlocks(): number { return this._remaining; }
  /** 正在路上的机器人数（已认领、未拿起） */
  inFlight(): number { return this._inFlight; }

  /** 牌区剩余的牌，每列 [0] 是最前面那张 */
  columns(): readonly (readonly Tile[])[] { return this._cols; }
  /** 槽位，null = 空 */
  slots(): readonly (SlotState | null)[] { return this._slots; }

  private _freeSlot(): number {
    const s = this._slots;
    for (let i = 0; i < s.length; i++) if (s[i] === null) return i;
    return -1;
  }

  /**
   * 点这一列会带走哪几列的牌（从左到右）：普通牌 = [col]；绑定牌 = [左列, 右列]。
   * 绑定牌的另一张还没排到最前面时返回 null（锁住）。列为空也返回 null。
   */
  pickGroup(col: number): number[] | null {
    const c = this._cols[col];
    if (!c || c.length === 0) return null;
    const link = c[0].link;
    if (link === undefined) return [col];
    for (const o of [col - 1, col + 1]) {
      const oc = this._cols[o];
      if (oc && oc.length > 0 && oc[0].link === link) return o < col ? [o, col] : [col, o];
    }
    return null;
  }

  private _freeCount(): number {
    let n = 0;
    for (const s of this._slots) if (s === null) n++;
    return n;
  }

  /** 这一列能不能点：有牌、（绑定牌）另一张也在最前面、空槽位够、游戏没结束 */
  canPick(col: number): boolean {
    const g = this.pickGroup(col);
    if (!g) return false;
    if (this._freeCount() < g.length) return false;
    return this.status() === 'playing';
  }

  /** 把这一列最前面的牌放进第一个空槽位，返回槽位下标（绑定牌会两张一起放，见 pickAll）。不合法时抛错。调用前自动存一个撤销快照 */
  pick(col: number): number {
    return this.pickAll(col).find((p) => p.col === col)!.slot;
  }

  /** 和 pick 一样，但返回这次放进槽位的所有牌（绑定牌是两张，左边那张先放） */
  pickAll(col: number): { col: number; slot: number; tile: Tile }[] {
    if (!this.canPick(col)) throw new Error(`不能点第 ${col} 列`);
    if (this.recordUndo) this._history.push(this._snapshot());
    const out: { col: number; slot: number; tile: Tile }[] = [];
    for (const c of this.pickGroup(col)!) {
      const tile = this._cols[c].shift()!;
      const slot = this._freeSlot();
      this._slots[slot] = { color: tile.color, total: tile.count, remaining: tile.count };
      out.push({ col: c, slot, tile });
    }
    return out;
  }

  /** 这个槽位现在能不能认领到方块 */
  canClaim(slot: number): boolean {
    const s = this._slots[slot];
    return !!s && this._exp[s.color].length > 0;
  }

  /**
   * 给这个槽位认领一个露出来的同色方块。没有可认领的返回 null。
   * 选法：在露出来的同色方块里，选"走进去的格子数 + |入口列 - hintX| × 0.35"最小的；hintX 默认画板中间。
   * 结果是确定的（同样的状态、同样的 hintX → 同样的结果），求解器依赖这一点。
   * 平局：默认 hintX 时取格子下标最小的；站立格 / 路径按邻居顺序 上、左、右、下 取第一个。
   */
  claim(slot: number, hintX?: number): Claim | null {
    const s = this._slots[slot];
    if (!s || this._exp[s.color].length === 0) return null;
    const color = s.color;
    const { w, h } = this;
    const def = (w - 1) / 2;
    const hint = hintX === undefined || !Number.isFinite(hintX) ? def : hintX;
    let cell: number, stand: number, entryX: number;
    const path: number[] = [];
    if (hint === def) {
      cell = this._pickDefault(color);
      if (cell < 0) return null;
      stand = this._standFor(cell);
      if (stand < 0) entryX = cell % w;
      else {
        // 沿代价场往下走回入口
        const D = this._D, cells = this._cells, base = (h - 1) * w, n = w * h;
        let cur = stand;
        for (;;) {
          path.push(cur);
          const x = cur % w, want = D[cur] - STEP;
          if (cur >= base && D[cur] === this._off[x] + STEP) break;
          if (cur >= w && cells[cur - w] < 0 && D[cur - w] === want) cur -= w;
          else if (x > 0 && cells[cur - 1] < 0 && D[cur - 1] === want) cur -= 1;
          else if (x < w - 1 && cells[cur + 1] < 0 && D[cur + 1] === want) cur += 1;
          else if (cur + w < n && cells[cur + w] < 0 && D[cur + w] === want) cur += w;
          else throw new Error('代价场不一致');
        }
        path.reverse();
        entryX = path[0] % w;
      }
    } else {
      cell = this._search(color, hint);
      if (cell < 0) return null;
      stand = sFoundStand;
      if (stand < 0) entryX = sFoundEntry;
      else {
        for (let i = stand; i >= 0; i = sPar[i]) path.push(i);
        path.reverse();
        entryX = path[0] % w;
      }
    }
    this._reserve(slot, cell);
    return { slot, color, cell, stand, entryX, path };
  }

  /** 默认 hintX：这种颜色露出的块里代价最小的（平局取下标小的） */
  private _pickDefault(color: number): number {
    const list = this._exp[color];
    const { w } = this;
    const D = this._D, off = this._off;
    const n = this._cells.length, base = n - w;
    let best = -1, bestCost = INF;
    for (let k = 0; k < list.length; k++) {
      const t = list[k];
      const x = t % w;
      let c: number;
      if (t >= base) c = off[x];
      else {
        c = t >= w ? D[t - w] : INF;
        if (x > 0 && D[t - 1] < c) c = D[t - 1];
        if (x < w - 1 && D[t + 1] < c) c = D[t + 1];
        if (D[t + w] < c) c = D[t + w];
      }
      if (c < bestCost || (c === bestCost && t < best)) { bestCost = c; best = t; }
    }
    return best;
  }

  /** 默认 hintX：目标块的站立格（-1 = 底边那一行，站在画板外） */
  private _standFor(t: number): number {
    const { w } = this;
    const n = this._cells.length;
    if (t >= n - w) return -1;
    const D = this._D;
    const x = t % w;
    let best = -1, c = INF;
    if (t >= w && D[t - w] < c) { c = D[t - w]; best = t - w; }
    if (x > 0 && D[t - 1] < c) { c = D[t - 1]; best = t - 1; }
    if (x < w - 1 && D[t + 1] < c) { c = D[t + 1]; best = t + 1; }
    if (D[t + w] < c) { c = D[t + w]; best = t + w; }
    return best;
  }

  private _reserve(slot: number, cell: number) {
    const s = this._slots[slot]!;
    this._reserved[cell] = 1;
    // 从露出列表里删掉（和最后一个交换）
    const list = this._exp[s.color];
    const p = this._expPos[cell];
    const last = list.pop()!;
    if (last !== cell) { list[p] = last; this._expPos[last] = p; }
    this._expPos[cell] = -1;
    this._inFlight++;
    s.remaining--;
    if (s.remaining <= 0) this._slots[slot] = null;
  }

  /**
   * 任意 hintX：多源最短路找最便宜的目标块。返回格子下标（-1 = 没有），站立格写进 sFoundStand，
   * 站在画板外时入口列写进 sFoundEntry；路径通过 sPar 回溯（-1 结束）。
   */
  private _search(color: number, hint: number): number {
    const { w, h } = this;
    const n = w * h;
    ensureScratch(n, w);
    const stamp = sStamp;
    const cells = this._cells, reserved = this._reserved;
    const mark = sMark, done = sDone, dist = sDist, par = sPar, qNode = sQNode, qCost = sQCost, order = sOrder;
    // 入口列按 |x - hint| 从小到大排（平局取小的 x）
    let L = Math.floor(hint), R = L + 1, k = 0;
    while (k < w) {
      const okL = L >= 0 && L < w, okR = R >= 0 && R < w;
      if (okL && (!okR || hint - L <= R - hint)) order[k++] = L--;
      else if (okR) order[k++] = R++;
      else if (L >= w) L--;
      else R++;
    }
    const base = (h - 1) * w;
    let src = 0, head = 0, tail = 0;
    for (;;) {
      const srcCost = src < w ? 7 * Math.abs(2 * order[src] - 2 * hint) : INF;
      if (src < w && (head >= tail || srcCost <= qCost[head])) {
        const x = order[src++];
        const b = base + x;
        const v = cells[b];
        if (v === color && !reserved[b]) { sFoundStand = -1; sFoundEntry = x; return b; }
        if (v < 0) {
          const c = srcCost + STEP;
          if (mark[b] !== stamp || c < dist[b]) {
            mark[b] = stamp; dist[b] = c; par[b] = -1;
            qNode[tail] = b; qCost[tail++] = c;
          }
        }
        continue;
      }
      if (head >= tail) return -1;
      const i = qNode[head], c = qCost[head++];
      if (done[i] === stamp || c > dist[i]) continue;
      done[i] = stamp;
      const x = i % w;
      // 先看邻居里有没有目标（上、左、右、下）
      if (i >= w) { const j = i - w; if (cells[j] === color && !reserved[j]) { sFoundStand = i; return j; } }
      if (x > 0) { const j = i - 1; if (cells[j] === color && !reserved[j]) { sFoundStand = i; return j; } }
      if (x < w - 1) { const j = i + 1; if (cells[j] === color && !reserved[j]) { sFoundStand = i; return j; } }
      if (i + w < n) { const j = i + w; if (cells[j] === color && !reserved[j]) { sFoundStand = i; return j; } }
      const nc = c + STEP;
      if (i >= w) { const j = i - w; if (cells[j] < 0 && (mark[j] !== stamp || nc < dist[j])) { mark[j] = stamp; dist[j] = nc; par[j] = i; qNode[tail] = j; qCost[tail++] = nc; } }
      if (x > 0) { const j = i - 1; if (cells[j] < 0 && (mark[j] !== stamp || nc < dist[j])) { mark[j] = stamp; dist[j] = nc; par[j] = i; qNode[tail] = j; qCost[tail++] = nc; } }
      if (x < w - 1) { const j = i + 1; if (cells[j] < 0 && (mark[j] !== stamp || nc < dist[j])) { mark[j] = stamp; dist[j] = nc; par[j] = i; qNode[tail] = j; qCost[tail++] = nc; } }
      if (i + w < n) { const j = i + w; if (cells[j] < 0 && (mark[j] !== stamp || nc < dist[j])) { mark[j] = stamp; dist[j] = nc; par[j] = i; qNode[tail] = j; qCost[tail++] = nc; } }
    }
  }

  /** 机器人拿起方块：格子变空、重新计算可达性、inFlight 减 1。只能对已认领的格子调用 */
  pickup(cell: number): void {
    if (!this._reserved[cell]) throw new Error(`格子 ${cell} 没有被认领`);
    this._reserved[cell] = 0;
    this._cells[cell] = -1;
    this._remaining--;
    this._inFlight--;
    // 被认领的块一定是露出来的，所以它变空后一定可达
    this._open(cell);
  }

  status(): Status {
    if (this._remaining === 0) return 'won';
    if (this._inFlight > 0) return 'playing';
    let free = false;
    const s = this._slots;
    for (let i = 0; i < s.length; i++) {
      const sl = s[i];
      if (sl === null) free = true;
      else if (this._exp[sl.color].length > 0) return 'playing';
    }
    if (!free) return 'lost';
    // 有空槽位：还有没有能点的牌（绑定牌要 2 个空槽位、另一张也要在最前面）
    const nFree = this._freeCount();
    for (let c = 0; c < this._cols.length; c++) {
      const g = this.pickGroup(c);
      if (g && g.length <= nFree) return 'playing';
    }
    return 'lost';
  }

  canUndo(): boolean { return this._history.length > 0; }

  /**
   * 回到上一次 pick 之前。快照按"结算后"保存：存快照那一刻已认领的方块视为已经拆掉。
   * 撤销后 inFlight = 0，界面要清掉所有机器人并按引擎状态重建画面。
   * 没有可撤销的时候什么都不做。
   */
  undo(): void {
    const snap = this._history.pop();
    if (!snap) return;
    this._cells = snap.cells.slice();
    this._reserved.fill(0);
    this._cols = snap.cols.map((c) => c.slice());
    this._slots = snap.slots.map((s) => (s ? { ...s } : null));
    this._inFlight = 0;
    this._rebuild();
  }

  /** 回到这一关开始（清空撤销历史） */
  restart(): void { this._init(); }

  private _snapshot(): Snapshot {
    const cells = this._cells.slice();
    if (this._inFlight > 0) {
      const r = this._reserved;
      for (let i = 0; i < cells.length; i++) if (r[i]) cells[i] = -1;
    }
    return {
      cells,
      cols: this._cols.map((c) => c.slice()),
      slots: this._slots.map((s) => (s ? { ...s } : null)),
    };
  }

  /** 瞬间模式（求解器和测试用）：反复对每个槽位 claim + 立即 pickup，直到没有槽位还能拆。
   *  固定顺序：每一轮按槽位下标依次各拆一块（轮转），hintX 用默认值（等价于 claim(s) + pickup）。 */
  settle(): void {
    const slots = this._slots;
    let progress = true;
    while (progress) {
      progress = false;
      for (let s = 0; s < slots.length; s++) {
        const sl = slots[s];
        if (sl === null || this._exp[sl.color].length === 0) continue;
        const cell = this._pickDefault(sl.color);
        this._reserve(s, cell);
        this.pickup(cell);
        progress = true;
      }
    }
  }

  /**
   * 和 settle() 完全相同的拆法和顺序，但把每一次认领（含路径）按发生顺序返回。
   * 界面用它：点牌后逻辑瞬间算完，动画再按这个顺序演出来。这样真实游戏和求解器的结果完全一致。
   * 返回的每个 Claim 的路径，在它之前的认领都拆掉之后一定是通的（之前的块按顺序拿起即可）。
   */
  settleClaims(): Claim[] {
    const out: Claim[] = [];
    const slots = this._slots;
    let progress = true;
    while (progress) {
      progress = false;
      for (let s = 0; s < slots.length; s++) {
        const sl = slots[s];
        if (sl === null || this._exp[sl.color].length === 0) continue;
        const c = this.claim(s)!;
        this.pickup(c.cell);
        out.push(c);
        progress = true;
      }
    }
    return out;
  }

  /** 深拷贝（不含撤销历史），给求解器用 */
  clone(): Game {
    const g = Object.create(Game.prototype) as Game;
    const o = g as unknown as Record<string, unknown>;
    o.level = this.level;
    o.w = this.w;
    o.h = this.h;
    o.palette = this.palette;
    g.recordUndo = this.recordUndo;
    g._cells = this._cells.slice();
    g._reserved = this._reserved.slice();
    g._seen = this._seen.slice();
    g._D = this._D.slice();
    g._off = this._off;
    g._exp = this._exp.map((e) => e.slice());
    g._expPos = this._expPos.slice();
    g._cols = this._cols.map((c) => c.slice());
    g._slots = this._slots.map((s) => (s ? { ...s } : null));
    g._remaining = this._remaining;
    g._inFlight = this._inFlight;
    g._history = [];
    return g;
  }

  /** 状态的唯一字符串（各列剩几张 + 槽位内容 + 画板），给求解器做记忆化 */
  stateKey(): string {
    let k = '';
    for (const c of this._cols) k += c.length + ',';
    k += '|';
    for (const s of this._slots) k += s ? s.color + ':' + s.remaining + ',' : '-,';
    k += '|';
    // 画板：每格 1 位（空 / 非空），6 位一个字符。格子颜色是固定的，所以这样就够了
    const cells = this._cells;
    const n = cells.length;
    const codes: number[] = [];
    for (let i = 0; i < n; i += 6) {
      let v = 0;
      const end = Math.min(n, i + 6);
      for (let j = i; j < end; j++) v = (v << 1) | (cells[j] < 0 ? 1 : 0);
      codes.push(KEY_ALPHABET.charCodeAt(v));
    }
    k += String.fromCharCode.apply(null, codes);
    if (this._inFlight > 0) {
      k += '|';
      const r = this._reserved;
      for (let i = 0; i < n; i++) if (r[i]) k += i + ',';
    }
    return k;
  }
}
