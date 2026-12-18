// 3D 性能测试：方块画板 + 机器人从左、右、下三边进入，只拆露出来的方块拆方块。
// URL 参数：?w=32&h=28&bots=300&dpr=2&aa=1
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { entrySide } from './core/game.ts';

const params = new URLSearchParams(location.search);
const W = clampInt(params.get('w'), 8, 64, 32);
const H = clampInt(params.get('h'), 8, 64, 28);
let botTarget = clampInt(params.get('bots'), 10, 1000, 300);
let dpr = Math.min(window.devicePixelRatio || 1, Number(params.get('dpr')) || 2);
const antialias = params.get('aa') !== '0';
let speedMul = 1;

function clampInt(v: string | null, lo: number, hi: number, def: number) {
  const n = v == null ? NaN : parseInt(v, 10);
  return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : def;
}

// ---------------------------------------------------------------- 画板逻辑层
const EMPTY = 0, FILLED = 1, RESERVED = 2;
const N = W * H;
const cellColor = new Int16Array(N);
const cellState = new Uint8Array(N);
const reach = new Int32Array(N); // 空格子到外部的 BFS 距离，-1 = 走不到
const parent = new Int32Array(N); // 朝外走的下一个格子，-1 = 直接到外部
const exposedVia = new Int32Array(N); // 露出的方块：机器人站在哪个格子拆它，-1 = 站在画板外
const exposedDist = new Int32Array(N);
let exposed: number[] = [];
let filledCount = 0;
let bfsDirty = true;
const idx = (x: number, y: number) => y * W + x; // y=0 是离玩家最近的底边
// 性能页的行顺序与游戏关卡相反。
// 性能测试只模拟下、左、右三边进场（顶边入口的绕行路线在游戏里，这里不需要）
const sideAt = (x: number, y: number) => { const s = entrySide(idx(x, H - 1 - y), W, H); return s === 'top' ? null : s; };

const PALETTE = ['#5ec8e8', '#e8f6fb', '#6dbb4a', '#8a5a3b', '#e2394f', '#b8213a', '#f6c445', '#ffffff', '#6b3f2a', '#b04fd6'];
const paletteColors = PALETTE.map((c) => new THREE.Color(c));

function makePicture() {
  // 程序生成一幅图：天空、云带、太阳、房子、草地、泥土
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      let c = 0;
      const cloud = Math.abs(y - H * 0.62 - Math.sin(x * 0.45) * 1.2) < 1.2;
      if (cloud) c = 1;
      const sx = x - W * 0.78, sy = y - H * 0.82;
      if (sx * sx + sy * sy < 12) c = 6;
      if (y < 2) c = 3;
      else if (y < 4) c = 2;
      const hx0 = Math.floor(W * 0.16), hx1 = Math.floor(W * 0.5);
      if (x >= hx0 && x <= hx1 && y >= 4 && y < 12) c = 4;
      const mid = (hx0 + hx1) / 2, half = (hx1 - hx0) / 2 + 2;
      if (y >= 12 && y < 12 + half && Math.abs(x - mid) <= half - (y - 12)) c = 5;
      if (x >= mid - 1 && x <= mid + 1 && y >= 4 && y < 9) c = 8;
      if ((x === hx0 + 2 || x === hx0 + 3 || x === hx1 - 3 || x === hx1 - 2) && y >= 8 && y < 10) c = 7;
      if (x >= W * 0.62 && x < W * 0.62 + 3 && y >= 4 && y < 7) c = 9;
      cellColor[idx(x, y)] = c;
      cellState[idx(x, y)] = FILLED;
    }
  }
  filledCount = N;
  bfsDirty = true;
}

const queue = new Int32Array(N);
function recomputeReach() {
  reach.fill(-1);
  let head = 0, tail = 0;
  for (let i = 0; i < N; i++) {
    if (cellState[i] === EMPTY && sideAt(i % W, Math.floor(i / W))) {
      reach[i] = 0; parent[i] = -1; queue[tail++] = i;
    }
  }
  while (head < tail) {
    const i = queue[head++];
    const x = i % W, y = (i / W) | 0;
    const d = reach[i] + 1;
    if (x > 0) visit(i - 1); if (x < W - 1) visit(i + 1);
    if (y > 0) visit(i - W); if (y < H - 1) visit(i + W);
    function visit(j: number) {
      if (cellState[j] === EMPTY && reach[j] < 0) { reach[j] = d; parent[j] = i; queue[tail++] = j; }
    }
  }
  exposed = [];
  for (let i = 0; i < N; i++) {
    if (cellState[i] !== FILLED) continue;
    const x = i % W, y = (i / W) | 0;
    let best = -2, bestD = 1e9;
    if (sideAt(x, y)) { best = -1; bestD = 0; }
    const tryN = (j: number) => { if (reach[j] >= 0 && reach[j] + 1 < bestD) { best = j; bestD = reach[j] + 1; } };
    if (x > 0) tryN(i - 1); if (x < W - 1) tryN(i + 1);
    if (y > 0) tryN(i - W); if (y < H - 1) tryN(i + W);
    if (best !== -2) { exposedVia[i] = best; exposedDist[i] = bestD; exposed.push(i); }
  }
  bfsDirty = false;
}

// ---------------------------------------------------------------- 世界坐标
const wx = (x: number) => x - W / 2 + 0.5;
const wz = (y: number) => -(y + 0.5);
const HOLE = new THREE.Vector2(0, 4.2);
const SLOT_Z = 8.5;
const slotX = [-2, -1, 0, 1, 2].map((k) => k * Math.min(4, (W + 2) / 5));
const slotColor = [0, 2, 4, 1, 3]; // 每个槽位负责的颜色（性能测试里优先拆这个颜色）
const BOT_SCALE = 1.25;

// ---------------------------------------------------------------- three.js 场景
const renderer = new THREE.WebGLRenderer({ antialias, powerPreference: 'high-performance' });
renderer.setPixelRatio(dpr);
renderer.setSize(window.innerWidth, window.innerHeight);
document.body.prepend(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color('#f3d6ae');
const camera = new THREE.PerspectiveCamera(32, 1, 1, 400);
scene.add(new THREE.HemisphereLight(0xffffff, 0xc9a27a, 1.25));
const sun = new THREE.DirectionalLight(0xffffff, 1.7);
sun.position.set(6, 14, 9);
scene.add(sun);

// 地面、画框、回收口、槽位
const floor = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.MeshLambertMaterial({ color: '#f3d6ae' }));
floor.rotation.x = -Math.PI / 2;
floor.position.y = -0.02;
scene.add(floor);
const boardFrame = new THREE.Mesh(new RoundedBoxGeometry(W + 1.6, 0.2, H + 1.6, 2, 0.4), new THREE.MeshLambertMaterial({ color: '#f7e6cc' }));
boardFrame.position.set(0, -0.1, -H / 2);
scene.add(boardFrame);
const hole = new THREE.Mesh(new THREE.CircleGeometry(0.85, 32), new THREE.MeshBasicMaterial({ color: '#3a2214' }));
hole.rotation.x = -Math.PI / 2;
hole.position.set(HOLE.x, 0.01, HOLE.y);
scene.add(hole);
const holeRim = new THREE.Mesh(new THREE.RingGeometry(0.85, 1.05, 32), new THREE.MeshLambertMaterial({ color: '#c8935c' }));
holeRim.rotation.x = -Math.PI / 2;
holeRim.position.set(HOLE.x, 0.012, HOLE.y);
scene.add(holeRim);
for (const sx of slotX) {
  const pad = new THREE.Mesh(new RoundedBoxGeometry(1.5, 0.3, 1.5, 2, 0.2), new THREE.MeshLambertMaterial({ color: '#fffaf2' }));
  pad.position.set(sx, 0.15, SLOT_Z + 1.4);
  scene.add(pad);
}

// 方块：一个 InstancedMesh 画完整个画板
const cubeGeo = new RoundedBoxGeometry(0.94, 0.42, 0.94, 2, 0.09);
const cubeMesh = new THREE.InstancedMesh(cubeGeo, new THREE.MeshLambertMaterial(), N);
cubeMesh.frustumCulled = false;
scene.add(cubeMesh);
const m4 = new THREE.Matrix4();
const zeroM4 = new THREE.Matrix4().makeScale(0, 0, 0);
function syncAllCubes() {
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = idx(x, y);
    m4.makeTranslation(wx(x), 0.21, wz(y));
    cubeMesh.setMatrixAt(i, cellState[i] === EMPTY ? zeroM4 : m4);
    cubeMesh.setColorAt(i, paletteColors[cellColor[i]]);
  }
  cubeMesh.instanceMatrix.needsUpdate = true;
  if (cubeMesh.instanceColor) cubeMesh.instanceColor.needsUpdate = true;
}
function hideCube(i: number) {
  cubeMesh.setMatrixAt(i, zeroM4);
  cubeMesh.instanceMatrix.needsUpdate = true;
}

// 机器人：拆成几个 InstancedMesh（染色部分、固定颜色部分、左腿、右腿、影子、搬运的方块）
function paint(g: THREE.BufferGeometry, hex: string) {
  const c = new THREE.Color(hex);
  const n = g.getAttribute('position').count;
  const arr = new Float32Array(n * 3);
  for (let k = 0; k < n; k++) { arr[k * 3] = c.r; arr[k * 3 + 1] = c.g; arr[k * 3 + 2] = c.b; }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}
function at(g: THREE.BufferGeometry, x: number, y: number, z: number) { g.translate(x, y, z); return g; }
function strip(g: THREE.BufferGeometry) {
  // mergeGeometries 需要所有几何体属性一致
  const out = g.index ? g.toNonIndexed() : g;
  for (const name of Object.keys(out.attributes)) if (!['position', 'normal', 'color'].includes(name)) out.deleteAttribute(name);
  return out;
}
const tintGeo = mergeGeometries([
  strip(at(new RoundedBoxGeometry(0.42, 0.3, 0.32, 2, 0.06), 0, 0.4, 0)),
  strip(at(new THREE.SphereGeometry(0.055, 10, 8), 0, 0.98, 0)),
])!;
const fixedGeo = mergeGeometries([
  strip(paint(at(new RoundedBoxGeometry(0.5, 0.32, 0.4, 2, 0.08), 0, 0.7, 0), '#eef1f5')),
  strip(paint(at(new THREE.BoxGeometry(0.36, 0.13, 0.03), 0, 0.71, 0.2), '#1e2a3a')),
  strip(paint(at(new THREE.BoxGeometry(0.07, 0.06, 0.02), -0.08, 0.72, 0.22), '#6ff3ff')),
  strip(paint(at(new THREE.BoxGeometry(0.07, 0.06, 0.02), 0.08, 0.72, 0.22), '#6ff3ff')),
  strip(paint(at(new THREE.CylinderGeometry(0.018, 0.018, 0.14, 6), 0, 0.91, 0), '#9aa4b0')),
  strip(paint(at(new THREE.BoxGeometry(0.08, 0.16, 0.12), -0.25, 0.42, 0), '#c5ccd5')),
  strip(paint(at(new THREE.BoxGeometry(0.08, 0.16, 0.12), 0.25, 0.42, 0), '#c5ccd5')),
])!;
const legGeo = new THREE.BoxGeometry(0.12, 0.26, 0.15).translate(0, -0.13, 0);
const MAX_BOTS = 1000;
function inst(geo: THREE.BufferGeometry, mat: THREE.Material) {
  const m = new THREE.InstancedMesh(geo, mat, MAX_BOTS);
  m.frustumCulled = false;
  m.count = 0;
  scene.add(m);
  return m;
}
const tintMesh = inst(tintGeo, new THREE.MeshLambertMaterial());
const fixedMesh = inst(fixedGeo, new THREE.MeshLambertMaterial({ vertexColors: true }));
const legMat = new THREE.MeshLambertMaterial({ color: '#56606c' });
const legL = inst(legGeo, legMat);
const legR = inst(legGeo, legMat);
const shadowMesh = inst(
  new THREE.CircleGeometry(0.3, 16).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.18, depthWrite: false }),
);
const carryMesh = inst(new RoundedBoxGeometry(0.4, 0.4, 0.4, 1, 0.06), new THREE.MeshLambertMaterial());
const white = new THREE.Color(1, 1, 1);
for (let k = 0; k < MAX_BOTS; k++) { tintMesh.setColorAt(k, white); carryMesh.setColorAt(k, white); }

// ---------------------------------------------------------------- 机器人行为
type Mode = 'idle' | 'go' | 'pick' | 'back' | 'sink' | 'pop';
interface Bot {
  x: number; z: number; yaw: number; phase: number; swing: number;
  mode: Mode; t: number; path: THREE.Vector2[]; pi: number; inPath: THREE.Vector2[];
  target: number; color: THREE.Color; carry: boolean; slot: number; scale: number; drop: number;
  home: THREE.Vector2; moving: boolean;
}
let bots: Bot[] = [];

function homeFor(slot: number) {
  const a = Math.random() * Math.PI * 2, r = Math.sqrt(Math.random()) * 1.9;
  return new THREE.Vector2(slotX[slot] + Math.cos(a) * r, SLOT_Z + 0.2 + Math.sin(a) * r * 0.75);
}
function makeBots(n: number) {
  bots = [];
  for (let k = 0; k < n; k++) {
    const slot = k % 5;
    const home = homeFor(slot);
    bots.push({ x: home.x, z: home.y, yaw: Math.PI, phase: Math.random() * 10, swing: 0, mode: 'idle',
      t: (k / n) * 2.5, path: [], pi: 0, inPath: [], target: -1, color: paletteColors[slotColor[slot]].clone(),
      carry: false, slot, scale: 1, drop: 0, home, moving: false });
  }
}

function tryAssign(b: Bot): boolean {
  if (bfsDirty) recomputeReach();
  const gx = b.x + W / 2 - 0.5;
  let best = -1, bestScore = 1e9;
  for (const i of exposed) {
    if (cellState[i] !== FILLED) continue;
    const score = exposedDist[i] + Math.abs((i % W) - gx) * 0.35 + Math.random() * 0.8 + (cellColor[i] === slotColor[b.slot] ? 0 : 1000);
    if (score < bestScore) { bestScore = score; best = i; }
  }
  if (best < 0) return false;
  cellState[best] = RESERVED;
  // 从站立格回溯到入口，再接上绕过画板底角的外侧路段。
  const out: THREE.Vector2[] = [];
  let entry = best;
  for (let c = exposedVia[best]; c !== -1; c = parent[c]) {
    out.push(new THREE.Vector2(wx(c % W), wz(Math.floor(c / W))));
    entry = c;
  }
  const x = entry % W, y = Math.floor(entry / W);
  const side = sideAt(x, y);
  if (side === 'bottom') out.push(new THREE.Vector2(wx(x), 0.5));
  else {
    const dir = side === 'left' ? -1 : 1;
    const outerX = dir * (W / 2 + 1.25);
    const z = wz(y);
    out.push(new THREE.Vector2(dir * (W / 2 + 0.5), z), new THREE.Vector2(outerX, z), new THREE.Vector2(outerX, 1.4));
  }
  const inPath = out.slice().reverse();
  b.inPath = inPath;
  b.path = inPath;
  b.pi = 0;
  b.target = best;
  b.color.copy(paletteColors[cellColor[best]]);
  b.mode = 'go';
  return true;
}

// 只在画板外做的互相避让（纯视觉）
const HASH_CELL = 0.6;
const hx0 = -W / 2 - 8, hz0 = -2, hcols = Math.ceil((W + 16) / HASH_CELL), hrows = Math.ceil(16 / HASH_CELL);
const hashHead = new Int32Array(hcols * hrows);
const hashNext = new Int32Array(MAX_BOTS);
function separate(dt: number) {
  hashHead.fill(-1);
  for (let k = 0; k < bots.length; k++) {
    const b = bots[k];
    if (b.z < 0.3 || b.mode === 'sink' || b.mode === 'pop') continue;
    const cx = Math.floor((b.x - hx0) / HASH_CELL), cz = Math.floor((b.z - hz0) / HASH_CELL);
    if (cx < 0 || cz < 0 || cx >= hcols || cz >= hrows) continue;
    const h = cz * hcols + cx;
    hashNext[k] = hashHead[h];
    hashHead[h] = k;
  }
  const R = 0.62;
  for (let k = 0; k < bots.length; k++) {
    const b = bots[k];
    if (b.z < 0.3 || b.mode === 'sink' || b.mode === 'pop') continue;
    const cx = Math.floor((b.x - hx0) / HASH_CELL), cz = Math.floor((b.z - hz0) / HASH_CELL);
    let px = 0, pz = 0;
    for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) {
      const x = cx + dx, z = cz + dz;
      if (x < 0 || z < 0 || x >= hcols || z >= hrows) continue;
      for (let j = hashHead[z * hcols + x]; j !== -1; j = hashNext[j]) {
        if (j === k) continue;
        const o = bots[j];
        const ex = b.x - o.x, ez = b.z - o.z;
        const d2 = ex * ex + ez * ez;
        if (d2 < R * R && d2 > 1e-6) { const d = Math.sqrt(d2); const f = (R - d) / d; px += ex * f; pz += ez * f; }
      }
    }
    b.x += px * Math.min(1, dt * 6);
    b.z += pz * Math.min(1, dt * 6);
    if (b.z < 0.3) b.z = 0.3;
  }
}

function moveAlong(b: Bot, dt: number, speed: number): boolean {
  let step = speed * dt;
  while (step > 0 && b.pi < b.path.length) {
    const p = b.path[b.pi];
    const dx = p.x - b.x, dz = p.y - b.z;
    const d = Math.hypot(dx, dz);
    if (d < 1e-4) { b.pi++; continue; }
    b.yaw = turn(b.yaw, Math.atan2(dx, dz), dt * 14);
    if (d <= step) { b.x = p.x; b.z = p.y; step -= d; b.pi++; } else { b.x += (dx / d) * step; b.z += (dz / d) * step; step = 0; }
  }
  return b.pi >= b.path.length;
}
function turn(a: number, target: number, k: number) {
  let d = target - a;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return a + d * Math.min(1, k);
}

let resetTimer = -1;
function update(dt: number) {
  const speed = 3.4 * speedMul;
  if (bfsDirty) recomputeReach();
  for (const b of bots) {
    b.moving = false;
    switch (b.mode) {
      case 'idle':
        b.t -= dt;
        if (b.t <= 0 && !tryAssign(b)) b.t = 0.15 + Math.random() * 0.2;
        break;
      case 'go': {
        b.moving = true;
        if (moveAlong(b, dt, speed)) {
          b.mode = 'pick'; b.t = 0.18 / speedMul;
          const tx = b.target % W, ty = (b.target / W) | 0;
          b.yaw = Math.atan2(wx(tx) - b.x, wz(ty) - b.z);
          cellState[b.target] = EMPTY;
          filledCount--;
          hideCube(b.target);
          bfsDirty = true;
          b.carry = true;
        }
        break;
      }
      case 'pick':
        b.t -= dt;
        if (b.t <= 0) {
          b.mode = 'back';
          b.path = b.inPath.slice().reverse();
          b.path.push(new THREE.Vector2(HOLE.x + (Math.random() - 0.5) * 0.6, HOLE.y + (Math.random() - 0.5) * 0.4));
          b.pi = 0;
        }
        break;
      case 'back':
        b.moving = true;
        if (moveAlong(b, dt, speed)) { b.mode = 'sink'; b.t = 0; }
        break;
      case 'sink':
        b.t += dt * speedMul;
        b.scale = Math.max(0, 1 - b.t / 0.3);
        b.drop = b.t * 1.5;
        if (b.t >= 0.3) {
          b.carry = false; b.mode = 'pop'; b.t = 0;
          b.home = homeFor(b.slot); b.x = b.home.x; b.z = b.home.y; b.yaw = Math.PI; b.drop = 0;
          b.color.copy(paletteColors[slotColor[b.slot]]);
        }
        break;
      case 'pop':
        b.t += dt * speedMul;
        b.scale = Math.min(1, b.t / 0.25);
        if (b.t >= 0.25) { b.mode = 'idle'; b.t = Math.random() * 0.3; b.scale = 1; }
        break;
    }
    b.phase += dt * (b.moving ? speed * 4.2 : 0);
    b.swing += ((b.moving ? Math.sin(b.phase) * 0.7 : 0) - b.swing) * Math.min(1, dt * 12);
  }
  separate(dt);

  if (filledCount === 0 && resetTimer < 0 && bots.every((b) => !b.carry)) resetTimer = 1.2;
  if (resetTimer >= 0) {
    resetTimer -= dt;
    if (resetTimer < 0) resetBoard();
  }
}

// ---------------------------------------------------------------- 把机器人状态写进实例矩阵
const pos = new THREE.Vector3(), quat = new THREE.Quaternion(), scl = new THREE.Vector3(), yAxis = new THREE.Vector3(0, 1, 0);
const base = new THREE.Matrix4(), tmp = new THREE.Matrix4(), rot = new THREE.Matrix4();
function writeInstances() {
  const clock = performance.now();
  let carryCount = 0;
  const n = bots.length;
  for (let k = 0; k < n; k++) {
    const b = bots[k];
    const bob = b.moving ? Math.abs(Math.sin(b.phase)) * 0.05 : Math.sin(clock / 400 + k) * 0.012;
    pos.set(b.x, bob - b.drop, b.z);
    quat.setFromAxisAngle(yAxis, b.yaw);
    scl.setScalar(b.scale * BOT_SCALE);
    base.compose(pos, quat, scl);
    tintMesh.setMatrixAt(k, base);
    tintMesh.setColorAt(k, b.color);
    fixedMesh.setMatrixAt(k, base);
    tmp.makeTranslation(-0.1, 0.26, 0).multiply(rot.makeRotationX(b.swing));
    legL.setMatrixAt(k, m4.multiplyMatrices(base, tmp));
    tmp.makeTranslation(0.1, 0.26, 0).multiply(rot.makeRotationX(-b.swing));
    legR.setMatrixAt(k, m4.multiplyMatrices(base, tmp));
    m4.makeScale(b.scale * BOT_SCALE, 1, b.scale * BOT_SCALE).setPosition(b.x, 0.005, b.z);
    shadowMesh.setMatrixAt(k, b.drop > 0 ? zeroM4 : m4);
    if (b.carry) {
      pos.set(b.x, 1.3 * BOT_SCALE * b.scale + bob - b.drop, b.z);
      scl.setScalar(b.scale);
      m4.compose(pos, quat, scl);
      carryMesh.setMatrixAt(carryCount, m4);
      carryMesh.setColorAt(carryCount, b.color);
      carryCount++;
    }
  }
  for (const m of [tintMesh, fixedMesh, legL, legR, shadowMesh]) { m.count = n; m.instanceMatrix.needsUpdate = true; }
  carryMesh.count = carryCount;
  carryMesh.instanceMatrix.needsUpdate = true;
  if (tintMesh.instanceColor) tintMesh.instanceColor.needsUpdate = true;
  if (carryMesh.instanceColor) carryMesh.instanceColor.needsUpdate = true;
}

// ---------------------------------------------------------------- 相机取景
function fitCamera() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h);
  camera.aspect = w / h;
  const tilt = THREE.MathUtils.degToRad(62);
  const zMin = -H - 1, zMax = SLOT_Z + 4.5;
  const center = new THREE.Vector3(0, 0, (zMin + zMax) / 2);
  const tanV = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2));
  const needH = ((zMax - zMin) * Math.sin(tilt)) / 2 / tanV;
  const needW = (W + 3) / 2 / (tanV * camera.aspect);
  const d = Math.max(needH, needW) * 1.12 + 4;
  camera.position.set(0, Math.sin(tilt) * d, center.z + Math.cos(tilt) * d);
  camera.lookAt(center);
  camera.updateProjectionMatrix();
}
window.addEventListener('resize', fitCamera);

// ---------------------------------------------------------------- HUD 和按钮
const hud = document.getElementById('hud')!;
const bar = document.getElementById('bar')!;
const gl = renderer.getContext();
const dbg = gl.getExtension('WEBGL_debug_renderer_info');
const gpu = dbg ? String(gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL)) : '未知';

function button(label: string, isOn: () => boolean, onTap: () => void) {
  const el = document.createElement('button');
  el.textContent = label;
  el.addEventListener('click', () => { onTap(); refreshButtons(); });
  bar.appendChild(el);
  return { el, isOn };
}
const buttons = [
  ...[100, 300, 600].map((n) => button(`${n} 个机器人`, () => botTarget === n, () => { botTarget = n; resetBoard(); })),
  button('清晰度 2x', () => dpr >= 2, () => { dpr = dpr >= 2 ? 1 : Math.min(2, window.devicePixelRatio || 1); renderer.setPixelRatio(dpr); fitCamera(); }),
  button('速度 2x', () => speedMul === 2, () => { speedMul = speedMul === 2 ? 1 : 2; }),
  button('重置', () => false, () => resetBoard()),
];
function refreshButtons() { for (const b of buttons) b.el.classList.toggle('on', b.isOn()); }

function resetBoard() {
  resetTimer = -1;
  makePicture();
  syncAllCubes();
  makeBots(botTarget);
  frameTimes.length = 0;
  worst = 0;
}

// ---------------------------------------------------------------- 主循环和测量
const frameTimes: number[] = [];
let worst = 0, last = performance.now(), hudTimer = 0, cpuMs = 0;
function frame(now: number) {
  const dtRaw = (now - last) / 1000;
  last = now;
  const dt = Math.min(dtRaw, 1 / 20);
  const t0 = performance.now();
  update(dt);
  writeInstances();
  renderer.render(scene, camera);
  cpuMs = cpuMs * 0.9 + (performance.now() - t0) * 0.1;

  frameTimes.push(dtRaw);
  while (frameTimes.length > 120) frameTimes.shift();
  if (frameTimes.length > 30) worst = Math.max(worst * 0.995, dtRaw);
  hudTimer -= dtRaw;
  if (hudTimer <= 0) {
    hudTimer = 0.4;
    const avg = frameTimes.reduce((a, b) => a + b, 0) / frameTimes.length;
    const info = renderer.info.render;
    const working = bots.filter((b) => b.mode !== 'idle').length;
    hud.innerHTML =
      `<span class="big">${(1 / avg).toFixed(0)} FPS</span>\n` +
      `最慢一帧  ${(worst * 1000).toFixed(1)} ms\n` +
      `每帧 CPU  ${cpuMs.toFixed(2)} ms\n` +
      `画板      ${W}×${H}，剩 ${filledCount} 块\n` +
      `机器人    ${bots.length}（干活中 ${working}）\n` +
      `绘制调用  ${info.calls}   三角形 ${(info.triangles / 1000).toFixed(0)}k\n` +
      `分辨率    ${dpr}x  ${renderer.domElement.width}×${renderer.domElement.height}\n` +
      `GPU       ${gpu}`;
  }
  requestAnimationFrame(frame);
}

// iPad 上阻止双指缩放和页面回弹
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('touchmove', (e) => { if (!(e.target as HTMLElement).closest('#bar')) e.preventDefault(); }, { passive: false });

// 调试入口：不依赖 requestAnimationFrame，手动推进模拟（面板隐藏时也能验证逻辑）
(window as unknown as { __step: unknown }).__step = (frames: number, dt = 1 / 60) => {
  const t0 = performance.now();
  for (let k = 0; k < frames; k++) update(dt);
  const simMs = performance.now() - t0;
  writeInstances();
  renderer.render(scene, camera);
  return { filledCount, working: bots.filter((b) => b.mode !== 'idle').length, carrying: bots.filter((b) => b.carry).length,
    msPerUpdate: +(simMs / frames).toFixed(3) };
};

fitCamera();
resetBoard();
refreshButtons();
requestAnimationFrame(frame);
