// 游戏界面与求解器共用同一套规则。
// 纯逻辑：不碰 DOM / three.js，不管动画时间。界面负责"什么时候"调用 claim / pickup。
//
// 规则：
// - 画板 w×h，第 h-1 行是底边，机器人可以从上、下、左、右四边进入，在画板里只能走已经空掉的格子（上下左右四连通）。
// - 墙（-2）：拆不掉、不算在剩余方块里、不能走、也不算入口。
// - 一个有颜色的方块"露出来"= 它贴着入口边，或者它上下左右有一个空格子能从入口走到。
// - 牌区有若干列，只能点每列最前面那张。点了之后放进第一个空槽位。
// - 槽位上的牌派机器人去拆同色的、露出来的方块，每派一个（claim）数量减 1。数量减到 0 时槽位立刻空出来，
//   已经派出去的机器人照常完成。
// - 已认领（claim）但还没拿起（pickup）的方块：仍然挡路、不能被别人认领。拿起之后才变空。
// - 绑定牌 + level.linkHold：先减到 0 的那张继续占着槽位（remaining = 0），等整组都减到 0，槽位一起空出来。
// - 钥匙（level.keys）：像墙一样挡路；旁边有能走到的空格时就拿到，格子变空，牌列里同编号的锁（不管排在第几个）消失。
// - 木箱（level.crates）：盖住的方块不算露出来、不能走；这种颜色从开局起一共拿起 need 块后打开。
// - 赢：所有方块都拆完。
// - 输：所有槽位都满、没有机器人在路上（inFlight = 0）、并且没有一个槽位能认领到方块。
//   （可达性只增不减：拆方块只会让更多方块露出来，所以只要还有机器人在路上就还不算输。）
import type { LevelData, Tile } from './types.ts';
import { crateCells, decodeCells, EMPTY } from './level.ts';

export type Status = 'playing' | 'won' | 'lost';
export type EntrySide = 'bottom' | 'left' | 'right' | 'top';

export function entrySide(cell: number, w: number, h: number): EntrySide | null {
  if (cell >= (h - 1) * w) return 'bottom';
  const x = cell % w;
  if (x === 0) return 'left';
  if (x === w - 1) return 'right';
  if (cell < w) return 'top';
  return null;
}

export interface SlotState {
  color: number;
  total: number; // 这张牌原本的数量
  remaining: number; // 还没认领的数量（到 0 时槽位变成 null；linkHold 的绑定牌会停在 0 等另一张）
  link?: number; // linkHold 关卡里的绑定牌才有：同编号的两个槽位一起腾空
}

/** 一次认领的结果：机器人要去拆哪块、站在哪、怎么走 */
export interface Claim {
  slot: number; // 哪个槽位派的
  color: number;
  cell: number; // 要拆的方块（格子下标）
  /** 站在哪个格子上拆它；-1 = 站在入口边外直接拆 */
  stand: number;
  /** 入口格所在列（0..w-1） */
  entryX: number;
  entrySide: EntrySide;
  /** 从入口格到站立格（含两端）的格子序列；stand = -1 时为空数组。回程把它倒过来走 */
  path: number[];
  /** settleClaims 才有：拿起这一块之后拿到了哪几把钥匙 */
  keys?: number[];
}

// ---------------------------------------------------------------------------------------------
// 实现说明
// - 每格路径代价为 40。侧边 / 顶边入口还计入从底部沿画板外侧绕过去的距离，横向偏移按 0.35 倍计算。
// - 默认 hintX（画板中间）的"代价场"D[i]（空格子 i 从最便宜的入口走过来的代价，走不到 = Infinity）一直增量维护：
//   pickup 时从新空出来的格子做一次单源松弛（只会变小），整局开销很小。所以默认 hintX 的 claim 只需要
//   扫一遍这种颜色"露出、未认领"的块（每种颜色一个列表），取 (代价, 格子下标) 最小的。settle 也走这条路。
// - 传了别的 hintX 的 claim 时，临时重算代价场。
// - seen[i] = 有色格子 i 已经露出（在入口边上，或挨着可达的空格子）；露出只增不减。
// - 撤销快照按"结算后"保存：存快照时已认领的块直接当成空格子。
// ---------------------------------------------------------------------------------------------

const STEP = 40; // 走一格的代价
const ENTRY_X_COST = STEP * 0.35;
const INF = Infinity;

interface Snapshot {
  cells: Int16Array;
  cols: Tile[][];
  slots: (SlotState | null)[];
}

// 多源最短路和增量松弛共用队列；JS 单线程，搜索不会重入。
let relaxQ = new Int32Array(0);
let queued = new Uint8Array(0);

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
  private _off!: Float64Array; // 默认 hintX 下各格的入场代价（非入口为 Infinity）
  private _exp!: number[][]; // 每种颜色：露出且未认领的格子
  private _expPos!: Int32Array; // 格子在 _exp[颜色] 里的位置，-1 = 不在
  private _cols!: Tile[][];
  private _slots!: (SlotState | null)[];
  private _remaining!: number;
  private _total!: Int32Array; // 开局时每种颜色有多少块
  private _left!: Int32Array; // 现在每种颜色还剩多少块（含已认领未拿起的）
  private _cover!: Uint8Array; // 1 = 被还没打开的木箱盖着
  private _keyAt!: Int8Array; // 格子上是第几把钥匙（没拿到的）；-1 = 没有
  private _keyHits: number[] = []; // 刚刚够得着、还没处理的钥匙
  private _keysGot: number[] = []; // 最近一次 pickup 拿到的钥匙
  private _linkSize!: Map<number, number>; // 每组绑定牌有几张
  private _inFlight!: number;
  private _history!: Snapshot[];

  constructor(level: LevelData) {
    this.level = level;
    this.w = level.w;
    this.h = level.h;
    this.palette = level.palette;
    this.recordUndo = true;
    this._off = this._entryCosts((this.w - 1) / 2);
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
    this._total = new Int32Array(maxColor);
    this._left = new Int32Array(maxColor);
    for (let i = 0; i < n; i++) if (this._cells[i] >= 0) this._total[this._cells[i]]++;
    this._cover = new Uint8Array(n);
    this._keyAt = new Int8Array(n).fill(-1);
    this._linkSize = new Map();
    for (const t of level.columns.flat()) if (t.link !== undefined) this._linkSize.set(t.link, (this._linkSize.get(t.link) ?? 0) + 1);
    this._exp = [];
    for (let c = 0; c < maxColor; c++) this._exp.push([]);
    this._cols = level.columns.map((c) => c.slice());
    this._slots = new Array(Math.max(0, level.slots | 0)).fill(null);
    this._inFlight = 0;
    this._history = [];
    this._rebuild();
  }

  /** 从 _cells / _reserved 重新算剩余块数、木箱、钥匙、代价场、露出状态 */
  private _rebuild() {
    const cells = this._cells;
    this._seen.fill(0);
    this._expPos.fill(-1);
    for (const e of this._exp) e.length = 0;
    this._remaining = 0;
    this._left.fill(0);
    for (let i = 0; i < cells.length; i++) if (cells[i] >= 0) { this._remaining++; this._left[cells[i]]++; }
    this._cover.fill(0);
    this.level.crates?.forEach((b, k) => { if (this.crateLeft(k) > 0) for (const c of crateCells(b, this.w)) this._cover[c] = 1; });
    // 钥匙的格子还是墙（-2）= 还没拿到
    this._keyAt.fill(-1);
    this._keyHits.length = 0;
    this.level.keys?.forEach((key, k) => { for (const c of key.cells) if (cells[c] !== EMPTY) this._keyAt[c] = k; });
    this._fillDistances(this._D, this._off);
    for (let i = 0; i < cells.length; i++) {
      if (cells[i] >= 0) {
        if (this._off[i] !== INF) this._markSeen(i);
      } else if (this._D[i] !== INF) this._seeAround(i);
    }
    this._takeKeys();
  }

  /** 拿走够得着的钥匙：格子变空、锁消失；空出来的格子可能又露出新的方块或钥匙 */
  private _takeKeys() {
    while (this._keyHits.length) {
      const k = this._keyHits.pop()!;
      const cells = this.level.keys![k].cells;
      if (this._keyAt[cells[0]] !== k) continue;
      for (const c of cells) { this._keyAt[c] = -1; this._cells[c] = EMPTY; }
      this._cols = this._cols.map((col) => (col.some((t) => t.lock === k) ? col.filter((t) => t.lock !== k) : col));
      this._keysGot.push(k);
      // 至少有一格挨着能走到的地方；从它开始向其余几格松弛
      for (const c of cells) if (this._reachable(c)) this._open(c);
    }
  }
  /** 空格子 c 是入口，或者旁边有能走到的空格 */
  private _reachable(c: number): boolean {
    if (this._off[c] !== INF) return true;
    for (const j of this._neighbors(c)) if (j >= 0 && j < this._cells.length && this._D[j] !== INF) return true;
    return false;
  }

  private _entryCosts(hint: number): Float64Array {
    const { w, h } = this;
    const costs = new Float64Array(w * h).fill(INF);
    for (let i = 0; i < costs.length; i++) {
      const side = entrySide(i, w, h);
      if (!side) continue;
      // 顶边：先沿侧面绕到画板上方（比最上面一行的侧入口多走一格）
      const up = side === 'top' ? h : h - 1 - Math.floor(i / w);
      costs[i] = up * STEP + ENTRY_X_COST * Math.abs(i % w - hint);
    }
    return costs;
  }

  /** 多源最短路：从四条边上的空格出发（墙不算）。 */
  private _fillDistances(D: Float64Array, off: Float64Array) {
    const w = this.w, cells = this._cells, n = cells.length;
    if (relaxQ.length < n + 1) {
      relaxQ = new Int32Array(n + 1);
      queued = new Uint8Array(n);
    }
    const q = relaxQ, cap = n + 1;
    let head = 0, tail = 0;
    D.fill(INF);
    for (let i = 0; i < n; i++) {
      if (cells[i] === EMPTY && off[i] !== INF) {
        D[i] = off[i] + STEP;
        q[tail++] = i;
        queued[i] = 1;
      }
    }
    while (head !== tail) {
      const i = q[head];
      head = (head + 1) % cap;
      queued[i] = 0;
      const x = i % w, nd = D[i] + STEP;
      for (let k = 0; k < 4; k++) {
        const j = k === 0 ? i - w : k === 1 ? (x > 0 ? i - 1 : -1) : k === 2 ? (x < w - 1 ? i + 1 : -1) : i + w;
        if (j < 0 || j >= n || cells[j] !== EMPTY || nd >= D[j]) continue;
        D[j] = nd;
        if (!queued[j]) {
          q[tail] = j;
          tail = (tail + 1) % cap;
          queued[j] = 1;
        }
      }
    }
  }

  private _markSeen(i: number) {
    if (this._seen[i] || this._cover[i]) return;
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
    if (this.level.keys) {
      const keyAt = this._keyAt;
      for (const j of [i - w, x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1, i + w]) if (j >= 0 && j < cells.length && keyAt[j] >= 0) this._keyHits.push(keyAt[j]);
    }
  }

  /** 格子 cell 刚空出来（它一定可达）：算它的代价，再向外松弛（代价只会变小），顺便标记新露出的块 */
  private _open(cell: number) {
    const w = this.w, n = this._cells.length;
    const D = this._D, cells = this._cells;
    const x0 = cell % w;
    let d = this._off[cell] + STEP;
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
      if (i >= w && cells[i - w] === EMPTY && nd < D[i - w]) { D[i - w] = nd; q[tail++] = i - w; }
      if (x > 0 && cells[i - 1] === EMPTY && nd < D[i - 1]) { D[i - 1] = nd; q[tail++] = i - 1; }
      if (x < w - 1 && cells[i + 1] === EMPTY && nd < D[i + 1]) { D[i + 1] = nd; q[tail++] = i + 1; }
      if (i + w < n && cells[i + w] === EMPTY && nd < D[i + w]) { D[i + w] = nd; q[tail++] = i + w; }
    }
  }

  // ------------------------------------------------------------------ 查询
  /** 格子当前颜色：-1 = 空（包括已经被拿起的），-2 = 墙，>= 0 = 颜色。已认领未拿起的方块仍返回颜色 */
  cell(i: number): number { return this._cells[i]; }
  /** 已认领、还没被拿起 */
  isReserved(i: number): boolean { return this._reserved[i] === 1; }
  /** 是否露出来（可以被认领；已认领的返回 false） */
  isExposed(i: number): boolean {
    return this._cells[i] >= 0 && this._reserved[i] === 0 && this._seen[i] === 1;
  }
  /** 还剩多少块方块没拿起（含已认领未拿起的） */
  remainingBlocks(): number { return this._remaining; }
  /** 第 k 个木箱还差几块才开；0 = 已经开了 */
  crateLeft(k: number): number {
    const b = this.level.crates![k];
    return Math.max(0, b.need - (this._total[b.color] - this._left[b.color]));
  }
  /** 被还没打开的木箱盖着 */
  isCovered(i: number): boolean { return this._cover[i] === 1; }
  /** 第 k 把钥匙还在画板上 */
  keyWaiting(k: number): boolean { return this._keyAt[this.level.keys![k].cells[0]] === k; }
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
   * 点这一列会带走哪几列的牌（从左到右，一张一项）：普通牌 = [col]；左右绑定 = [左列, 右列]；上下绑定 = [col, col]。
   * 绑定牌还有同组的没排到前面时返回 null。列为空、最前面是锁也返回 null。
   */
  pickGroup(col: number): number[] | null {
    const c = this._cols[col];
    if (!c || c.length === 0) return null;
    if (c[0].lock !== undefined) return null;
    const link = c[0].link;
    if (link === undefined) return [col];
    const out: number[] = [];
    for (let o = 0; o < this._cols.length; o++) {
      const oc = this._cols[o];
      for (let k = 0; k < oc.length && oc[k].link === link; k++) out.push(o);
    }
    return out.length === this._linkSize.get(link) ? out : null;
  }

  /** pickGroup 对应的牌；不能点时返回 null */
  groupTiles(col: number): Tile[] | null {
    const g = this.pickGroup(col);
    return g && g.map((c, k) => this._cols[c][k - g.indexOf(c)]);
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

  /** 把这一列最前面的牌放进第一个空槽位，返回槽位下标（绑定牌会整组一起放，见 pickAll）。不合法时抛错。调用前自动存一个撤销快照 */
  pick(col: number): number {
    return this.pickAll(col).find((p) => p.col === col)!.slot;
  }

  /** 和 pick 一样，但返回这次放进槽位的所有牌（绑定牌是整组，左边的、前面的先放） */
  pickAll(col: number): { col: number; slot: number; tile: Tile }[] {
    if (!this.canPick(col)) throw new Error(`不能点第 ${col} 列`);
    if (this.recordUndo) this._history.push(this._snapshot());
    const out: { col: number; slot: number; tile: Tile }[] = [];
    for (const c of this.pickGroup(col)!) {
      const tile = this._cols[c].shift()!;
      const slot = this._freeSlot();
      this._slots[slot] = { color: tile.color, total: tile.count, remaining: tile.count };
      if (this.level.linkHold && tile.link !== undefined) this._slots[slot]!.link = tile.link;
      out.push({ col: c, slot, tile });
    }
    return out;
  }

  /** 这个槽位现在能不能认领到方块 */
  canClaim(slot: number): boolean {
    const s = this._slots[slot];
    return !!s && s.remaining > 0 && this._exp[s.color].length > 0;
  }

  /**
   * 认领路程代价最低的同色方块。hintX 默认是画板中间。
   * 同代价的目标取下标较小的，回溯路径按上、左、右、下的顺序选择。
   */
  claim(slot: number, hintX?: number): Claim | null {
    const s = this._slots[slot];
    if (!s || !this.canClaim(slot)) return null;
    const w = this.w, center = (w - 1) / 2;
    let D = this._D, off = this._off;
    if (hintX !== undefined && Number.isFinite(hintX) && hintX !== center) {
      // 画板外的 hint 偏移对所有入口增加同一个常数。
      off = this._entryCosts(Math.max(0, Math.min(w - 1, hintX)));
      D = new Float64Array(this._cells.length);
      this._fillDistances(D, off);
    }
    const cell = this._pickTarget(s.color, D, off);
    let stand = -1;
    for (const next of this._neighbors(cell)) {
      if (D[next] < (stand < 0 ? off[cell] : D[stand])) stand = next;
    }
    const path: number[] = [];
    let entry = cell;
    for (let cur = stand; cur >= 0;) {
      path.push(cur);
      if (this._sameCost(D[cur], off[cur] + STEP)) {
        entry = cur;
        break;
      }
      const prev = cur;
      cur = this._neighbors(prev).find((i) => this._sameCost(D[i] + STEP, D[prev])) ?? -1;
      if (cur < 0) throw new Error('代价场不一致');
    }
    path.reverse();
    this._reserve(slot, cell);
    return { slot, color: s.color, cell, stand, entryX: entry % w, entrySide: entrySide(entry, w, this.h)!, path };
  }

  private _sameCost(a: number, b: number): boolean {
    return Math.abs(a - b) < 1e-8;
  }

  private _neighbors(cell: number): number[] {
    const w = this.w, x = cell % w;
    // 越界下标取到的 D 是 undefined，不参与代价比较。
    return [cell - w, x > 0 ? cell - 1 : -1, x < w - 1 ? cell + 1 : -1, cell + w];
  }

  /** 直接从边缘拆和经由空格绕行，取较低代价。 */
  private _pickTarget(color: number, D = this._D, off = this._off): number {
    const w = this.w;
    let best = -1, bestCost = INF;
    for (const t of this._exp[color]) {
      const x = t % w;
      let cost = off[t];
      if (D[t - w] < cost) cost = D[t - w];
      if (x > 0 && D[t - 1] < cost) cost = D[t - 1];
      if (x < w - 1 && D[t + 1] < cost) cost = D[t + 1];
      if (D[t + w] < cost) cost = D[t + w];
      if (cost < bestCost || (cost === bestCost && t < best)) {
        bestCost = cost;
        best = t;
      }
    }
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
    if (s.remaining > 0) return;
    if (s.link === undefined) { this._slots[slot] = null; return; }
    // 同组还有没拆完的：继续占位
    if (this._slots.some((o) => o !== null && o.link === s.link && o.remaining > 0)) return;
    for (let k = 0; k < this._slots.length; k++) if (this._slots[k]?.link === s.link) this._slots[k] = null;
  }

  /** 机器人拿起方块：格子变空、重新计算可达性、inFlight 减 1。只能对已认领的格子调用 */
  pickup(cell: number): void {
    if (!this._reserved[cell]) throw new Error(`格子 ${cell} 没有被认领`);
    const color = this._cells[cell];
    this._reserved[cell] = 0;
    this._cells[cell] = -1;
    this._remaining--;
    this._left[color]--;
    this._inFlight--;
    this._keysGot.length = 0;
    // 被认领的块一定是露出来的，所以它变空后一定可达
    this._open(cell);
    if (this._keyHits.length) this._takeKeys();
    const crates = this.level.crates;
    if (!crates) return;
    for (const b of crates) {
      if (b.color === color && this._total[color] - this._left[color] === b.need) { this._rebuild(); break; }
    }
  }

  status(): Status {
    if (this._remaining === 0) return 'won';
    if (this._inFlight > 0) return 'playing';
    let free = false;
    const s = this._slots;
    for (let i = 0; i < s.length; i++) {
      const sl = s[i];
      if (sl === null) free = true;
      else if (sl.remaining > 0 && this._exp[sl.color].length > 0) return 'playing';
    }
    if (!free) return 'lost';
    // 有空槽位：还有没有能点的牌（绑定牌要够整组用的空槽位）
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
        if (sl === null || sl.remaining === 0 || this._exp[sl.color].length === 0) continue;
        const cell = this._pickTarget(sl.color);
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
        if (sl === null || sl.remaining === 0 || this._exp[sl.color].length === 0) continue;
        const c = this.claim(s)!;
        this.pickup(c.cell);
        if (this._keysGot.length) c.keys = this._keysGot.slice();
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
    g._total = this._total;
    g._left = this._left.slice();
    g._cover = this._cover.slice();
    g._keyAt = this._keyAt.slice();
    g._keyHits = [];
    g._keysGot = [];
    g._linkSize = this._linkSize;
    g._inFlight = this._inFlight;
    g._history = [];
    return g;
  }

  /** 状态的唯一字符串（各列剩几张 + 槽位内容 + 画板），给求解器做记忆化 */
  stateKey(): string {
    let k = '';
    for (const c of this._cols) k += c.length + ',';
    k += '|';
    for (const s of this._slots) k += s ? s.color + ':' + s.remaining + (s.link === undefined ? ',' : `~${s.link},`) : '-,';
    k += '|';
    // 画板：每格 1 位（空 / 非空），6 位一个字符。格子颜色是固定的，所以这样就够了（木箱、钥匙的状态由剩下的方块决定）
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
