// 机器人：把引擎算好的拆除任务"演"出来。
// 点牌时引擎用 settleClaims() 瞬间算完会拆哪些块、按什么顺序（和求解器完全一致）；
// 这里每个槽位一条任务队列，最多 PER_SLOT 个机器人领任务。
// 领任务：先挑通道已经清空（或挡路的块有机器人确定马上拿走）的；没有就挑"挡路的块都已经有机器人去搬了"的，
// 走进画面跟在后面排队，路一空就接着走。都没有就不从槽位里出来（不在出发点干站着）。
// （不会互相卡死：最早那个没派出去的任务，挡路的块一定都已经派出去或搬完了；机器人之间不互相挡路。）
//   出现（pop）→ 走到左、右或下方的入口 → 沿路径往里走，前面的块还没搬走就停在最近的空格子排队（go）
//   → 拿起（pick，画面上的块才消失）→ 原路返回、走到回收口（back）→ 沉下去（sink）。
// 画面上的方块（vis）落后于引擎：引擎已经拆掉、但机器人还没搬走的块仍然显示。
import * as THREE from 'three';
import type { Claim, Game } from '../core/game.ts';
import { crateCells } from '../core/level.ts';
import { BOT_SCALE, MAX_BOTS, Stage } from './stage.ts';

const PER_SLOT = 20; // 每个槽位最多同时在干活的机器人
const WALK = 10; // 每秒几格（1x）

const M = { Off: 0, Pop: 1, Idle: 2, Go: 3, Pick: 4, Back: 5, Sink: 6 } as const;
type Mode = (typeof M)[keyof typeof M];

interface Task { claim: Claim; taken: boolean }

/** 领任务时最多往队列后面看多少个 */
const SCAN = 64;

interface Bot {
  mode: Mode;
  x: number; z: number; yaw: number;
  phase: number; swing: number; t: number;
  slot: number; color: number;
  path: number[]; // 拉平的 x,z 路点
  pi: number;
  entryLen: number; // 从槽位绕到画板外侧的路点数
  inLen: number; // 进去那段路有几个路点（回程倒着走）
  claim: Claim | null; clear: boolean; // clear = 通道已经确认没有挡路的块
  waitCell: number; // 正在排队等的格子（-1 = 没在排队），别的机器人排队时会让开这个格子
  stopped: boolean; // 这一帧停着在等
  targetX: number; targetZ: number;
  carry: boolean; scale: number; drop: number;
  homeX: number; homeZ: number; moving: boolean;
}

export interface CrewEvents {
  onPickup(cell: number): void;
  /** 画面上拿到了第 k 把钥匙 */
  onKey(k: number): void;
  /** 画面上第 k 个木箱还差几块（0 = 刚刚开了） */
  onCrate(k: number, left: number): void;
}

/** 槽位在画面上显示的内容 */
/** num = 0：这张已经拆完，在等同组的其他牌；group = 属于第几组绑定牌（-1 = 没绑；同组的槽位一定挨着） */
export interface SlotView { color: number; num: number; group: number }

export class Crew {
  private bots: Bot[] = [];
  private used = 0; // 实例下标上限（之后的都没用）
  speed = 1;

  // ---- 画面上的槽位（V）和引擎槽位（L）的对应关系
  /** 引擎槽位 L 现在对应哪个画面槽位 */
  private bind = new Int32Array(5).fill(-1);
  /** 画面槽位 V 绑定的引擎槽位（-1 = 没有） */
  private vLogical = new Int32Array(5).fill(-1);
  private vColor = new Int32Array(5).fill(-1);
  /** 画面槽位属于第几组绑定牌（linkHold），-1 = 没绑。整组都搬完才一起空出来 */
  private vGroup = new Int32Array(5).fill(-1);
  private groups = 0;
  /** 每个画面槽位的任务队列（可以不按顺序领），qHead 之前的都已经派出去了 */
  private queues: Task[][] = [[], [], [], [], []];
  private qHead = new Int32Array(5);
  private untaken = new Int32Array(5);
  /** 画面槽位从什么时候开始派机器人：牌飞过去的动画结束后 */
  readonly slotReadyAt = new Float64Array(5);

  // ---- 画面上的方块
  private vis = new Uint8Array(0);
  /** 负责这块的机器人已经确认通道畅通（之后不会再停） */
  private committed = new Uint8Array(0);
  /** 这块的任务已经派出去了 */
  private takenCell = new Uint8Array(0);
  /** 每个格子有几个机器人在排队（排队的人尽量各占一格） */
  private waitAt = new Uint8Array(0);
  /** 画面上还被木箱盖着的格子：下面的块先不派人去搬 */
  private covered = new Uint8Array(0);
  /** 画面上每个木箱还差几块。跟着机器人实际拿起的块走，比引擎晚开 */
  private crateLeft: number[] = [];
  private visLeft = 0;
  get blocksLeft() { return this.visLeft; }

  private idleCount = new Int32Array(5);
  private liveCount = new Int32Array(5);
  private spawnCd = new Float64Array(5);
  private clock = 0;
  get now() { return this.clock; }

  // 写实例用的临时对象
  private readonly pos = new THREE.Vector3();
  private readonly quat = new THREE.Quaternion();
  private readonly scl = new THREE.Vector3();
  private readonly yAxis = new THREE.Vector3(0, 1, 0);
  private readonly base = new THREE.Matrix4();
  private readonly tmp = new THREE.Matrix4();
  private readonly rot = new THREE.Matrix4();
  private readonly m4 = new THREE.Matrix4();

  // 画板外的互相避让（纯视觉）
  private hashHead = new Int32Array(1);
  private hashNext = new Int32Array(MAX_BOTS);
  private hx0 = 0; private hz0 = 0; private hcols = 1; private hrows = 1;
  private readonly HASH = 0.6;

  private readonly stage: Stage;
  private readonly events: CrewEvents;
  game: Game | null = null;

  constructor(stage: Stage, events: CrewEvents) {
    this.stage = stage;
    this.events = events;
    for (let k = 0; k < MAX_BOTS; k++) {
      this.bots.push({ mode: M.Off, x: 0, z: 0, yaw: Math.PI, phase: 0, swing: 0, t: 0, slot: 0, color: -1,
        path: [], pi: 0, entryLen: 0, inLen: 0, claim: null, clear: false, waitCell: -1, stopped: false, targetX: 0, targetZ: 0, carry: false, scale: 0, drop: 0,
        homeX: 0, homeZ: 0, moving: false });
    }
  }

  /** 换关 / 撤销 / 重来：清掉所有机器人，画面按引擎状态重建（引擎这时一定已经结算完、没有在路上的） */
  reset(game: Game) {
    this.game = game;
    // b.color 是"上次染的颜色下标"缓存；换关后调色板变了，同一个下标可能是另一种颜色，必须重新染
    for (const b of this.bots) { b.mode = M.Off; b.carry = false; b.claim = null; b.waitCell = -1; b.color = -1; }
    this.used = 0;
    const n = game.w * game.h;
    this.vis = new Uint8Array(n);
    this.committed = new Uint8Array(n);
    this.takenCell = new Uint8Array(n);
    this.waitAt = new Uint8Array(n);
    this.visLeft = 0;
    for (let i = 0; i < n; i++) if (game.cell(i) >= 0) { this.vis[i] = 1; this.visLeft++; }
    this.bind.fill(-1);
    this.vLogical.fill(-1);
    this.vColor.fill(-1);
    this.vGroup.fill(-1);
    // 没拿到的钥匙算挡路（vis = 1），拿到时再清掉
    game.level.keys?.forEach((key, k) => { if (game.keyWaiting(k)) for (const c of key.cells) this.vis[c] = 1; });
    this.covered = new Uint8Array(n);
    this.crateLeft = (game.level.crates ?? []).map((b, k) => {
      const left = game.crateLeft(k);
      if (left > 0) for (const c of crateCells(b, game.w)) this.covered[c] = 1;
      return left;
    });
    this.qHead.fill(0);
    this.untaken.fill(0);
    this.queues = [[], [], [], [], []];
    const slots = game.slots();
    for (let s = 0; s < 5; s++) { this.slotReadyAt[s] = this.clock; this.spawnCd[s] = 0; }
    // 同组的绑定牌挨着放；其余按引擎槽位的顺序从左往右
    const first = (l: number) => { const link = slots[l]!.link; return link === undefined ? l : slots.findIndex((o) => o?.link === link); };
    slots.map((_, l) => l).filter((l) => slots[l]).sort((a, b) => first(a) - first(b) || a - b).forEach((l, v) => {
      const sl = slots[l]!;
      this.bind[l] = v; this.vLogical[v] = l; this.vColor[v] = sl.color;
      if (sl.link !== undefined) this.vGroup[v] = sl.link;
    });
    this.groups = 1000; // 新的一组从这里往上编号，不和关卡里的编号撞
    const st = this.stage;
    this.hx0 = -Math.max(st.w / 2, Math.abs(st.slotX[0] ?? 0) + 2) - 8; // 多留一些：转屏后槽位会挪
    this.hz0 = -2;
    this.hcols = Math.ceil((-this.hx0 * 2) / this.HASH);
    this.hrows = Math.ceil((st.slotZ + 20 - this.hz0) / this.HASH);
    this.hashHead = new Int32Array(this.hcols * this.hrows);
    this.writeInstances();
  }

  // ---------------------------------------------------------------- 槽位
  private pending(v: number) { return this.untaken[v]; }
  /** 画面槽位 V 还连着引擎里一张没拆完的牌 */
  private holdsLogical(v: number) {
    const l = this.vLogical[v];
    return l >= 0 && this.bind[l] === v && (this.game!.slots()[l]?.remaining ?? 0) > 0;
  }
  /** 画面槽位是否被占着：牌还在飞、还有任务没派出去、或者引擎里这张牌还没认领完 */
  private busySlot(v: number) {
    if (this.working(v)) return true;
    const g = this.vGroup[v];
    if (g >= 0) for (let o = 0; o < 5; o++) if (this.vGroup[o] === g && this.working(o)) return true;
    return false;
  }
  private working(v: number) {
    return this.clock < this.slotReadyAt[v] || this.pending(v) > 0 || this.holdsLogical(v);
  }
  /** 有没有空的画面槽位可以放新牌 */
  hasFreeSlot() { return this.freeSlotCount() > 0; }
  freeSlotCount() {
    let n = 0;
    for (let v = 0; v < this.stage.slotCount; v++) if (!this.busySlot(v)) n++;
    return n;
  }
  /** 画面槽位显示什么：null = 空。数字 = 还没派出去的任务 + 引擎里还没认领的数量 */
  slotView(v: number): SlotView | null {
    if (!this.busySlot(v)) return null;
    const l = this.vLogical[v];
    const extra = this.holdsLogical(v) ? this.game!.slots()[l]!.remaining : 0;
    return { color: this.vColor[v], num: this.pending(v) + extra, group: this.vGroup[v] };
  }

  /**
   * 引擎刚在这些槽位放了新牌：先把它们和旧的画面槽位都解开，再逐个 bindSlot。
   * 绑定牌一次放两张，不先一起解开的话，第二张会让旧的画面槽位（以及和它绑着的那个）看起来还占着。
   */
  release(engineSlots: number[]) { for (const l of engineSlots) this.bind[l] = -1; }

  /**
   * 给 n 张牌挑空的画面槽位（从左往右）。together = 绑在一起，必须挨着：没有连着的空位时，
   * 已有的牌往左挪拢，空位就都到右边了。moved[新位置] = 原来的位置（没挪过 = null）。
   */
  seat(n: number, together: boolean): { seats: number[]; moved: number[] | null } {
    const free: number[] = [];
    for (let v = 0; v < this.stage.slotCount; v++) if (!this.busySlot(v)) free.push(v);
    if (free.length < n) throw new Error('No free slot on screen');
    if (!together) return { seats: free.slice(0, n), moved: null };
    const at = free.findIndex((v, i) => free[i + n - 1] === v + n - 1);
    if (at >= 0) return { seats: free.slice(at, at + n), moved: null };
    const moved = this.packLeft(free);
    const start = this.stage.slotCount - free.length;
    return { seats: free.map((_, i) => start + i).slice(0, n), moved };
  }
  private packLeft(free: number[]): number[] {
    const from: number[] = [];
    for (let v = 0; v < 5; v++) if (!free.includes(v) && v < this.stage.slotCount) from.push(v);
    from.push(...free);
    for (let v = this.stage.slotCount; v < 5; v++) from.push(v);
    const to = from.map((_, v) => from.indexOf(v));
    for (const a of [this.vLogical, this.vColor, this.vGroup, this.qHead, this.untaken, this.slotReadyAt, this.spawnCd]) {
      const old = Array.from(a);
      from.forEach((o, v) => { a[v] = old[o]; });
    }
    const queues = this.queues;
    this.queues = from.map((o) => queues[o]);
    for (let l = 0; l < 5; l++) if (this.bind[l] >= 0) this.bind[l] = to[this.bind[l]];
    for (let k = 0; k < this.used; k++) {
      const b = this.bots[k];
      if (b.mode === M.Off) continue;
      const v = to[b.slot];
      if (v !== b.slot && (b.mode === M.Pop || b.mode === M.Idle)) b.x += this.stage.slotX[v] - this.stage.slotX[b.slot];
      b.slot = v;
    }
    return from;
  }

  /** 引擎刚把一张牌放进槽位 L，画面上放在 v（seat 挑的）：delay 秒后（牌飞到位）开始派人 */
  bindSlot(l: number, v: number, color: number, delay: number) {
    // 这个画面槽位上还在等活的旧机器人先散掉
    for (let k = 0; k < this.used; k++) {
      const b = this.bots[k];
      if (b.slot === v && (b.mode === M.Idle || b.mode === M.Pop)) { b.mode = M.Sink; b.t = 0; }
    }
    // 这个槽位空着 = 它原来那一整组都搬完了，整组一起解散
    const old = this.vGroup[v];
    if (old >= 0) for (let o = 0; o < 5; o++) if (this.vGroup[o] === old) this.vGroup[o] = -1;
    this.bind[l] = v;
    this.vLogical[v] = l;
    this.vColor[v] = color;
    this.queues[v] = [];
    this.qHead[v] = 0;
    this.untaken[v] = 0;
    this.slotReadyAt[v] = this.clock + delay;
  }

  /** 刚放进来的一组绑定牌：这几个画面槽位绑在一起 */
  linkSlots(seats: number[]) { this.groups++; for (const v of seats) this.vGroup[v] = this.groups; }

  /** settleClaims() 的结果：按引擎槽位分到对应画面槽位的队列 */
  enqueue(claims: Claim[]) {
    for (const c of claims) {
      const v = this.bind[c.slot];
      if (v < 0) throw new Error(`Engine slot ${c.slot} has no slot on screen`);
      this.queues[v].push({ claim: c, taken: false });
      this.untaken[v]++;
    }
  }

  /** 画面演完了：没有待派的任务、没有机器人在搬 */
  quiet() {
    for (let v = 0; v < 5; v++) if (this.pending(v) > 0) return false;
    return !this.busy();
  }

  /** 还有机器人在搬方块（含正在回程的） */
  busy() {
    for (let k = 0; k < this.used; k++) {
      const m = this.bots[k].mode;
      if (m === M.Go || m === M.Pick || m === M.Back || (m === M.Sink && this.bots[k].carry)) return true;
    }
    return false;
  }

  /** 调试：各状态的机器人数，waitingAtEntry = 走到入口但通道还没清空、在干等的 */
  debugStats() {
    const o = { idle: 0, walking: 0, waitingAtEntry: 0, waitingInside: 0, carrying: 0 };
    for (let k = 0; k < this.used; k++) {
      const b = this.bots[k];
      if (b.mode === M.Idle || b.mode === M.Pop) o.idle++;
      else if (b.mode === M.Go) { if (!b.stopped) o.walking++; else if (b.pi <= 2) o.waitingAtEntry++; else o.waitingInside++; }
      else if (b.mode === M.Pick || b.mode === M.Back) o.carrying++;
    }
    return o;
  }

  activeCount() {
    let n = 0;
    for (let k = 0; k < this.used; k++) if (this.bots[k].mode !== M.Off) n++;
    return n;
  }

  update(dt: number) {
    const game = this.game;
    if (!game) return;
    this.clock += dt;
    const st = this.stage;
    const speed = WALK * this.speed;

    // 统计每个画面槽位的机器人（拿到方块在回程的不算"在干活"）
    this.idleCount.fill(0);
    this.liveCount.fill(0);
    for (let k = 0; k < this.used; k++) {
      const b = this.bots[k];
      if (b.mode === M.Off || b.mode === M.Sink || b.mode === M.Back) continue;
      this.liveCount[b.slot]++;
      if (b.mode === M.Idle || b.mode === M.Pop) this.idleCount[b.slot]++;
    }
    // 补人：只在有能领的任务时才出来（不在出发点干站着），干活的不超过 PER_SLOT 个
    for (let v = 0; v < st.slotCount; v++) {
      this.spawnCd[v] -= dt;
      if (this.clock < this.slotReadyAt[v] || this.spawnCd[v] > 0) continue;
      if (this.pending(v) > 0 && this.liveCount[v] < PER_SLOT && this.idleCount[v] < this.takeable(v, this.idleCount[v] + 1)) {
        if (this.spawn(v, this.vColor[v])) this.spawnCd[v] = 0.05 / this.speed;
      }
    }

    for (let k = 0; k < this.used; k++) {
      const b = this.bots[k];
      b.moving = false;
      switch (b.mode) {
        case M.Off: continue;
        case M.Pop:
          b.t += dt * this.speed;
          b.scale = Math.min(1, b.t / 0.25);
          if (b.t >= 0.25) { b.mode = M.Idle; b.scale = 1; b.t = 0; }
          break;
        case M.Idle:
          b.yaw = turn(b.yaw, Math.PI, dt * 4);
          b.t += dt * this.speed;
          if (this.pending(b.slot) > 0) this.takeTask(b);
          if (b.mode !== M.Idle) break;
          // 没活可领：稍等一下还没有就沉回去，需要时再出来
          if (!this.busySlot(b.slot) || b.t > 0.6) { b.mode = M.Sink; b.t = 0; }
          break;
        case M.Go: {
          // 往里走到前面第一个还没搬走的块之前，在那里排队；通道全空了就一路走到底
          let limit = b.path.length / 2 - 1;
          if (!b.clear) {
            const j = this.firstBlocked(b);
            if (j < 0) {
              b.clear = true;
              this.committed[b.claim!.cell] = 1;
              this.setWait(b, -1);
            } else limit = this.queueSpot(b, j - 1);
          }
          const before = b.pi;
          const arrived = this.moveAlong(b, dt, speed, limit);
          b.stopped = !arrived && b.pi > limit;
          b.moving = !b.stopped || b.pi !== before;
          if (b.stopped) b.yaw = turn(b.yaw, Math.atan2(b.path[Math.min(b.pi, b.path.length / 2 - 1) * 2] - b.x, b.path[Math.min(b.pi, b.path.length / 2 - 1) * 2 + 1] - b.z), dt * 8);
          if (arrived) {
            b.mode = M.Pick;
            b.t = 0.15;
            b.yaw = Math.atan2(b.targetX - b.x, b.targetZ - b.z);
            const cell = b.claim!.cell;
            this.vis[cell] = 0;
            this.visLeft--;
            st.hideCube(cell);
            b.carry = true;
            this.events.onPickup(cell);
            this.feedCrates(b.claim!.color);
            for (const key of b.claim!.keys ?? []) {
              for (const c of game.level.keys![key].cells) this.vis[c] = 0;
              this.events.onKey(key);
            }
          }
          break;
        }
        case M.Pick:
          b.t -= dt * this.speed;
          if (b.t <= 0) {
            b.mode = M.Back;
            // 回程：把进去的路倒过来，最后走到回收口
            const p = b.path, n = b.inLen;
            p.length = n * 2;
            for (let q = n - 1; q >= 0; q--) p.push(p[q * 2], p[q * 2 + 1]);
            const a = Math.random() * Math.PI * 2, r = Math.random() * 0.35;
            p.push(st.holeX + Math.cos(a) * r, st.holeZ + Math.sin(a) * r);
            b.pi = n;
          }
          break;
        case M.Back:
          b.moving = true;
          if (this.moveAlong(b, dt, speed, b.path.length / 2 - 1)) { b.mode = M.Sink; b.t = 0; }
          break;
        case M.Sink:
          b.t += dt * this.speed;
          b.scale = Math.max(0, 1 - b.t / 0.3);
          if (b.carry) b.drop = b.t * 1.5;
          if (b.t >= 0.3) { b.mode = M.Off; b.carry = false; b.claim = null; b.drop = 0; }
          break;
      }
      b.phase += dt * (b.moving ? speed * 2.8 : 0); // 走快了腿别甩得太快
      b.swing += ((b.moving ? Math.sin(b.phase) * 0.7 : 0) - b.swing) * Math.min(1, dt * 12);
    }
    while (this.used > 0 && this.bots[this.used - 1].mode === M.Off) this.used--;
    this.separate(dt);
  }

  /** 搬走了一块这种颜色：对应的木箱少一块，够了就开 */
  private feedCrates(color: number) {
    this.game!.level.crates?.forEach((crate, k) => {
      if (crate.color !== color || this.crateLeft[k] <= 0) return;
      const left = --this.crateLeft[k];
      if (left === 0) for (const c of crateCells(crate, this.game!.w)) this.covered[c] = 0;
      this.events.onCrate(k, left);
    });
  }

  /** 从机器人前面开始，第一个还没被搬走的块所在的路点下标；全空返回 -1 */
  private firstBlocked(b: Bot) {
    const path = b.claim!.path, vis = this.vis;
    for (let i = Math.max(b.entryLen, b.pi); i < path.length + b.entryLen; i++) if (vis[path[i - b.entryLen]]) return i;
    return -1;
  }

  /** 在 ≤ want 的路点里挑一个没人排队的格子停（不往回退）；挑不到就停在 want */
  private queueSpot(b: Bot, want: number) {
    const lo = Math.max(b.entryLen, b.pi - 1);
    for (let i = want; i >= lo; i--) {
      const c = b.claim!.path[i - b.entryLen];
      if (c === b.waitCell || this.waitAt[c] === 0) { this.setWait(b, c); return i; }
    }
    this.setWait(b, -1);
    return want;
  }

  private setWait(b: Bot, cell: number) {
    if (b.waitCell === cell) return;
    if (b.waitCell >= 0) this.waitAt[b.waitCell]--;
    b.waitCell = cell;
    if (cell >= 0) this.waitAt[cell]++;
  }

  private spawn(v: number, color: number) {
    let k = 0;
    while (k < MAX_BOTS && this.bots[k].mode !== M.Off) k++;
    if (k >= MAX_BOTS) return false;
    const st = this.stage;
    const b = this.bots[k];
    const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * 0.9;
    b.homeX = st.slotX[v] + Math.cos(a) * r;
    b.homeZ = st.slotZ + 0.2 + Math.sin(a) * r * 0.6;
    b.x = b.homeX; b.z = b.homeZ; b.yaw = Math.PI;
    b.mode = M.Pop; b.t = 0; b.scale = 0; b.drop = 0; b.carry = false; b.claim = null;
    b.slot = v;
    b.phase = Math.random() * 10; b.swing = 0;
    if (b.color !== color) {
      b.color = color;
      const c = st.paletteColor(color);
      st.tintMesh.setColorAt(k, c);
      st.carryMesh.setColorAt(k, c);
      if (st.tintMesh.instanceColor) st.tintMesh.instanceColor.needsUpdate = true;
      if (st.carryMesh.instanceColor) st.carryMesh.instanceColor.needsUpdate = true;
    }
    if (k >= this.used) this.used = k + 1;
    return true;
  }

  /**
   * 2 = 一路走进去基本不用停：挡路的块要么已经搬走，要么负责它的机器人通道已经清空、马上就拿到；
   * 1 = 挡路的块都已经有机器人去搬了：走进去排队；0 = 还有挡路的块没人管，先不派。
   */
  private readiness(c: Claim) {
    if (this.covered[c.cell]) return 0; // 木箱在画面上还没打开
    const vis = this.vis, com = this.committed, tk = this.takenCell;
    let r = 2;
    for (const p of c.path) {
      if (!vis[p] || com[p]) continue;
      if (!tk[p]) return 0;
      r = 1;
    }
    return r;
  }

  /** 这个槽位现在能领的任务数（数到 cap 就停） */
  private takeable(v: number, cap: number) {
    const q = this.queues[v];
    while (this.qHead[v] < q.length && q[this.qHead[v]].taken) this.qHead[v]++;
    const end = Math.min(q.length, this.qHead[v] + SCAN);
    let n = 0;
    for (let i = this.qHead[v]; i < end && n < cap; i++) if (!q[i].taken && this.readiness(q[i].claim) > 0) n++;
    return n;
  }

  /** 先挑一路能走进去的任务，没有再挑要排队的；都没有返回 false */
  private takeTask(b: Bot): boolean {
    const v = b.slot, q = this.queues[v];
    while (this.qHead[v] < q.length && q[this.qHead[v]].taken) this.qHead[v]++;
    const end = Math.min(q.length, this.qHead[v] + SCAN);
    let task: Task | null = null, fallback: Task | null = null;
    for (let i = this.qHead[v]; i < end; i++) {
      const t = q[i];
      if (t.taken) continue;
      const r = this.readiness(t.claim);
      if (r === 2) { task = t; break; }
      if (r === 1 && !fallback) fallback = t;
    }
    task ??= fallback;
    if (!task) return false;
    task.taken = true;
    this.takenCell[task.claim.cell] = 1;
    this.untaken[v]--;
    const claim = task.claim;
    const st = this.stage;
    const w = st.w;
    const p = b.path;
    p.length = 0;
    if (claim.entrySide === 'bottom') {
      const ex = st.wx(claim.entryX);
      p.push(ex, 1.4, ex, 0.5);
    } else if (claim.entrySide === 'top') {
      // 从离入口近的那一侧绕到画板上方，再沿上沿走到入口所在列。
      const ex = st.wx(claim.entryX);
      const dir = ex < 0 ? -1 : 1;
      const outerX = dir * (w / 2 + 1 + Math.random() * 0.45);
      const topZ = st.wz(0) - 1.75, edgeZ = st.wz(0) - 1;
      p.push(outerX, 1.4, outerX, topZ, ex, topZ, ex, edgeZ);
    } else {
      const dir = claim.entrySide === 'left' ? -1 : 1;
      const outerX = dir * (w / 2 + 1 + Math.random() * 0.45); // 别都踩在同一条线上
      const entry = claim.path[0] ?? claim.cell;
      const z = st.wz(Math.floor(entry / w));
      // 先绕过底角，再沿画板外侧走到入口所在行。
      p.push(outerX, 1.4, outerX, z, dir * (w / 2 + 0.5), z);
    }
    b.entryLen = p.length / 2;
    for (const c of claim.path) p.push(st.wx(c % w), st.wz((c / w) | 0));
    b.inLen = p.length / 2;
    b.pi = 0;
    b.claim = claim;
    b.clear = false;
    b.stopped = false;
    this.setWait(b, -1);
    b.targetX = st.wx(claim.cell % w);
    b.targetZ = st.wz((claim.cell / w) | 0);
    b.mode = M.Go;
    return true;
  }

  /**
   * 抄近路：从现在的位置能直着走到更后面的路点，就跳过中间的，走斜线，不一格一格拐直角。
   * 路点是引擎给的格子路线（只走上下左右），这里只改走法，拆哪块、先后顺序都不变。
   */
  private cutCorner(b: Bot, limit: number) {
    const p = b.path, last = Math.min(limit, p.length / 2 - 1);
    for (let k = 0; k < 6 && b.pi < last; k++) {
      if (!this.openLine(b.x, b.z, p[b.pi * 2 + 2], p[b.pi * 2 + 3])) return;
      b.pi++;
    }
  }
  /** 两点之间直着走，机器人的身子会不会蹭到还在的方块、钥匙、木箱。画板外面都能走 */
  private openLine(x0: number, z0: number, x1: number, z1: number): boolean {
    const { w, h } = this.stage, vis = this.vis;
    const dx = x1 - x0, dz = z1 - z0, d = Math.hypot(dx, dz);
    if (d < 1e-4) return true;
    const n = Math.ceil(d / 0.35), sx = (-dz / d) * 0.36, sz = (dx / d) * 0.36;
    for (let i = 1; i <= n; i++) {
      const x = x0 + (dx * i) / n, z = z0 + (dz * i) / n;
      for (let side = -1; side <= 1; side++) {
        const c = Math.floor(x + sx * side + w / 2), r = Math.floor(z + sz * side + h);
        if (c >= 0 && r >= 0 && c < w && r < h && vis[r * w + c]) return false;
      }
    }
    return true;
  }

  /** 沿路点走，最多走到下标 limit 的路点；走完整条路返回 true */
  private moveAlong(b: Bot, dt: number, speed: number, limit: number): boolean {
    let step = speed * dt;
    this.cutCorner(b, limit);
    const p = b.path, n = p.length / 2;
    while (step > 0 && b.pi < n && b.pi <= limit) {
      const px = p[b.pi * 2], pz = p[b.pi * 2 + 1];
      const dx = px - b.x, dz = pz - b.z;
      const d = Math.hypot(dx, dz);
      if (d < 1e-4) { b.pi++; continue; }
      b.yaw = turn(b.yaw, Math.atan2(dx, dz), dt * 10);
      if (d <= step) { b.x = px; b.z = pz; step -= d; b.pi++; } else { b.x += (dx / d) * step; b.z += (dz / d) * step; step = 0; }
    }
    return b.pi >= n;
  }

  private separate(dt: number) {
    const { HASH, hx0, hz0, hcols, hrows, hashHead, hashNext, bots } = this;
    hashHead.fill(-1);
    for (let k = 0; k < this.used; k++) {
      const b = bots[k];
      if (b.mode === M.Off || b.mode === M.Sink || b.mode === M.Pop || b.z < 0.3) continue;
      const cx = Math.floor((b.x - hx0) / HASH), cz = Math.floor((b.z - hz0) / HASH);
      if (cx < 0 || cz < 0 || cx >= hcols || cz >= hrows) continue;
      const h = cz * hcols + cx;
      hashNext[k] = hashHead[h];
      hashHead[h] = k;
    }
    const R = 0.62, f = Math.min(1, dt * 6);
    for (let k = 0; k < this.used; k++) {
      const b = bots[k];
      if (b.mode === M.Off || b.mode === M.Sink || b.mode === M.Pop || b.z < 0.3) continue;
      const cx = Math.floor((b.x - hx0) / HASH), cz = Math.floor((b.z - hz0) / HASH);
      let px = 0, pz = 0;
      for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
        const x = cx + dx, z = cz + dz;
        if (x < 0 || z < 0 || x >= hcols || z >= hrows) continue;
        for (let j = hashHead[z * hcols + x]; j !== -1; j = hashNext[j]) {
          if (j === k) continue;
          const o = bots[j];
          const ex = b.x - o.x, ez = b.z - o.z;
          const d2 = ex * ex + ez * ez;
          if (d2 < R * R && d2 > 1e-6) { const d = Math.sqrt(d2); const q = (R - d) / d; px += ex * q; pz += ez * q; }
        }
      }
      b.x += px * f;
      b.z += pz * f;
      if (b.z < 0.3) b.z = 0.3;
    }
  }

  writeInstances() {
    const st = this.stage;
    const { pos, quat, scl, yAxis, base, tmp, rot, m4 } = this;
    const zero = Stage.zeroM4;
    const clock = this.clock;
    const n = this.used;
    for (let k = 0; k < n; k++) {
      const b = this.bots[k];
      if (b.mode === M.Off) {
        st.tintMesh.setMatrixAt(k, zero); st.fixedMesh.setMatrixAt(k, zero);
        st.legL.setMatrixAt(k, zero); st.legR.setMatrixAt(k, zero);
        st.shadowMesh.setMatrixAt(k, zero); st.carryMesh.setMatrixAt(k, zero);
        continue;
      }
      const bob = b.moving ? Math.abs(Math.sin(b.phase)) * 0.05 : Math.sin(clock * 2.5 + k) * 0.012;
      pos.set(b.x, bob - b.drop, b.z);
      quat.setFromAxisAngle(yAxis, b.yaw);
      scl.setScalar(b.scale * BOT_SCALE);
      base.compose(pos, quat, scl);
      st.tintMesh.setMatrixAt(k, base);
      st.fixedMesh.setMatrixAt(k, base);
      tmp.makeTranslation(-0.1, 0.26, 0).multiply(rot.makeRotationX(b.swing));
      st.legL.setMatrixAt(k, m4.multiplyMatrices(base, tmp));
      tmp.makeTranslation(0.1, 0.26, 0).multiply(rot.makeRotationX(-b.swing));
      st.legR.setMatrixAt(k, m4.multiplyMatrices(base, tmp));
      m4.makeScale(b.scale * BOT_SCALE, 1, b.scale * BOT_SCALE).setPosition(b.x, 0.005, b.z);
      st.shadowMesh.setMatrixAt(k, b.drop > 0 ? zero : m4);
      if (b.carry) {
        pos.set(b.x, 1.3 * BOT_SCALE * b.scale + bob - b.drop, b.z);
        scl.setScalar(b.scale);
        m4.compose(pos, quat, scl);
        st.carryMesh.setMatrixAt(k, m4);
      } else st.carryMesh.setMatrixAt(k, zero);
    }
    for (const m of st.botMeshes) {
      m.count = n;
      m.instanceMatrix.needsUpdate = true;
    }
  }
}

function turn(a: number, target: number, k: number) {
  let d = target - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * Math.min(1, k);
}
