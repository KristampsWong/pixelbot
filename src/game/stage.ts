// 3D 场景：画板方块（一个 InstancedMesh）、墙、回收口、5 个槽位底座、机器人的实例网格、相机取景。
// 坐标：x 向右；画板底边在 z = 0，第 r 行（0 = 最上面）的中心 z = r - h + 0.5；底边下方一格 z = 0.5。
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import type { Crate, Key } from '../core/types.ts';

export const MAX_BOTS = 256;
export const BOT_SCALE = 1.55;
const TILT = 66; // 镜头俯角（90 = 正上方）
const BLOCK_H = 0.62; // 方块高度
const BG = '#fbdcae'; // 和 game.html 的 --bg 一样
const POP_TIME = 0.45; // 木箱打开 / 钥匙被拿走的动画时长

/** 画板上的木箱或钥匙 */
interface Prop { obj: THREE.Group; x: number; z: number; gone: number } // gone：0 = 还在，0..1 = 正在消失，1 = 没了

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(16, 1, 10, 900) /* 视角窄 = 近大远小很弱，方块看起来是正的 */;

  w = 1;
  h = 1;
  slotCount = 5;
  holeX = 0;
  holeZ = 3;
  slotZ = 8;
  /** 画布底部留给槽位格子的高度（CSS 像素）。格子是 HTML 画的，和牌一样大；这里只管机器人从哪出来 */
  seatRoom = 90;
  /** 每个槽位的 x（机器人从那里出来），由 placeSlots 按格子在屏幕上的位置反推 */
  slotX: number[] = [];

  private cubeMesh: THREE.InstancedMesh | null = null;
  private wallMesh: THREE.InstancedMesh | null = null;
  private crates: Prop[] = [];
  private keys: Prop[] = [];
  private clock = 0;
  private shadeMesh: THREE.InstancedMesh | null = null; // 方块落在底板上的影子
  private frame: THREE.Group | null = null;
  private hole: THREE.Group;
  private palette: THREE.Color[] = [];
  private keyCells = new Set<number>();

  // 机器人
  readonly tintMesh: THREE.InstancedMesh;
  readonly fixedMesh: THREE.InstancedMesh;
  readonly legL: THREE.InstancedMesh;
  readonly legR: THREE.InstancedMesh;
  readonly shadowMesh: THREE.InstancedMesh;
  readonly carryMesh: THREE.InstancedMesh;
  readonly botMeshes: THREE.InstancedMesh[];

  private viewW = 1;
  private viewH = 1;
  private readonly m4 = new THREE.Matrix4();
  static readonly zeroM4 = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly v3 = new THREE.Vector3();

  private readonly stone = new THREE.Color();

  constructor(canvasHost: HTMLElement) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(dpr);
    canvasHost.prepend(this.renderer.domElement);

    const scene = this.scene;
    scene.background = new THREE.Color(BG);
    scene.add(new THREE.HemisphereLight(0xffffff, 0xd8b48c, 1.55));
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(6, 14, 9);
    scene.add(sun);

    const floor = new THREE.Mesh(new THREE.PlaneGeometry(600, 600), new THREE.MeshBasicMaterial({ color: BG }));
    floor.rotation.x = -Math.PI / 2;
    floor.position.y = -0.02;
    scene.add(floor);

    // 回收口：深色洞 + 一圈木色边
    this.hole = new THREE.Group();
    const holeIn = new THREE.Mesh(new THREE.CircleGeometry(0.9, 40), new THREE.MeshBasicMaterial({ color: '#3a2214' }));
    holeIn.rotation.x = -Math.PI / 2;
    holeIn.position.y = 0.012;
    const rim = new THREE.Mesh(new THREE.TorusGeometry(1.0, 0.14, 8, 40), new THREE.MeshLambertMaterial({ color: '#c8935c' }));
    rim.rotation.x = -Math.PI / 2;
    rim.position.y = 0.04;
    this.hole.add(holeIn, rim);
    scene.add(this.hole);

    // 机器人：染色部分、固定颜色部分、左右腿、影子、头顶搬运的方块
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
    const inst = (geo: THREE.BufferGeometry, mat: THREE.Material) => {
      const m = new THREE.InstancedMesh(geo, mat, MAX_BOTS);
      m.frustumCulled = false;
      m.count = 0;
      scene.add(m);
      return m;
    };
    this.tintMesh = inst(tintGeo, new THREE.MeshLambertMaterial());
    this.fixedMesh = inst(fixedGeo, new THREE.MeshLambertMaterial({ vertexColors: true }));
    const legMat = new THREE.MeshLambertMaterial({ color: '#56606c' });
    this.legL = inst(legGeo, legMat);
    this.legR = inst(legGeo, legMat);
    this.shadowMesh = inst(
      new THREE.CircleGeometry(0.3, 16).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.18, depthWrite: false }),
    );
    this.carryMesh = inst(new RoundedBoxGeometry(0.4, 0.4, 0.4, 1, 0.06), glossy(0.4));
    this.botMeshes = [this.tintMesh, this.fixedMesh, this.legL, this.legR, this.shadowMesh, this.carryMesh];
    const white = new THREE.Color(1, 1, 1);
    for (let k = 0; k < MAX_BOTS; k++) { this.tintMesh.setColorAt(k, white); this.carryMesh.setColorAt(k, white); }
  }

  wx(col: number) { return col - this.w / 2 + 0.5; }
  wz(row: number) { return row - this.h + 0.5; }
  /** 世界 x → 最近的画板列 */
  colAt(x: number) { return Math.max(0, Math.min(this.w - 1, Math.round(x + this.w / 2 - 0.5))); }
  paletteColor(c: number) { return this.palette[c]; }

  /** 换关：重建方块网格、摆放回收口和槽位 */
  setLevel(w: number, h: number, palette: string[], slotCount: number, crates: Crate[] = [], keys: Key[] = []) {
    const sizeChanged = w !== this.w || h !== this.h || !this.cubeMesh;
    this.w = w;
    this.h = h;
    this.slotCount = Math.min(5, slotCount);
    this.palette = palette.map((c) => new THREE.Color(c));

    if (sizeChanged) {
      // 换尺寸：旧网格的几何体 / 材质都要释放，否则每换一关显存就漏一点（iPad 上久玩会被系统回收 WebGL）
      if (this.cubeMesh) { this.scene.remove(this.cubeMesh); disposeMesh(this.cubeMesh); }
      const cubeGeo = new RoundedBoxGeometry(0.97, BLOCK_H, 0.97, 2, 0.13);
      this.cubeMesh = new THREE.InstancedMesh(cubeGeo, glossy(1), w * h);
      this.cubeMesh.frustumCulled = false;
      this.scene.add(this.cubeMesh);
      if (this.shadeMesh) { this.scene.remove(this.shadeMesh); disposeMesh(this.shadeMesh); }
      this.shadeMesh = new THREE.InstancedMesh(new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: '#8a5a34', transparent: true, opacity: 0.3, depthWrite: false }), w * h);
      this.shadeMesh.frustumCulled = false;
      this.scene.add(this.shadeMesh);
      // 墙：比方块高一截的灰色石块，一眼能看出"拆不掉"
      if (this.wallMesh) { this.scene.remove(this.wallMesh); disposeMesh(this.wallMesh); }
      const wallGeo = new RoundedBoxGeometry(1, 0.72, 1, 1, 0.05);
      this.wallMesh = new THREE.InstancedMesh(wallGeo, new THREE.MeshLambertMaterial(), w * h);
      this.wallMesh.frustumCulled = false;
      this.scene.add(this.wallMesh);

      if (this.frame) { this.scene.remove(this.frame); this.frame.traverse((o) => { if (o instanceof THREE.Mesh) disposeMesh(o); }); }
      this.frame = trayModel(w, h);
      this.frame.position.set(0, 0, -h / 2);
      this.scene.add(this.frame);
    }

    for (const p of [...this.crates, ...this.keys]) { this.scene.remove(p.obj); p.obj.traverse((o) => { if (o instanceof THREE.Mesh) disposeMesh(o); }); }
    this.crates = crates.map((b) => this.addProp(crateModel(b, this.palette[b.color]), this.wx(b.x) + (b.w - 1) / 2, this.wz(b.y) + (b.h - 1) / 2));
    this.keys = keys.map((key) => {
      let x = 0, z = 0;
      for (const c of key.cells) { x += this.wx(c % w); z += this.wz((c / w) | 0); }
      return this.addProp(keyModel(key.hex), x / key.cells.length, z / key.cells.length);
    });
    const keyCells = new Set(keys.flatMap((key) => key.cells));
    this.keyCells = keyCells;

    // 画板下方：回收口，再往下是槽位（位置见 placeSlots）
    const gap = Math.max(2.2, Math.min(4, w * 0.12));
    this.holeZ = 0.8 + gap;
    this.hole.position.set(this.holeX, 0, this.holeZ);
    this.slotZ = this.holeZ + gap;
    this.slotX = Array.from({ length: 5 }, (_, s) => (s - 2) * 4);
    this.fit();
  }

  /** 按引擎状态重画整个画板（换关、撤销、重来时） */
  syncCubes(cell: (i: number) => number) {
    const mesh = this.cubeMesh!, walls = this.wallMesh!, shade = this.shadeMesh!;
    const { w, h, m4 } = this;
    const stone = this.stone;
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      const i = r * w + c;
      const v = cell(i);
      if (v === -2 && !this.keyCells.has(i)) {
        m4.makeTranslation(this.wx(c), 0.36, this.wz(r));
        walls.setMatrixAt(i, m4);
        // 每块石头深浅略有不同
        const k = ((c * 73856093) ^ (r * 19349663)) >>> 0;
        walls.setColorAt(i, stone.setRGB(0.42, 0.45, 0.5).multiplyScalar(0.9 + (k % 7) * 0.035));
      } else walls.setMatrixAt(i, Stage.zeroM4);
      if (v < 0) { mesh.setMatrixAt(i, Stage.zeroM4); shade.setMatrixAt(i, Stage.zeroM4); }
      else {
        m4.makeTranslation(this.wx(c), BLOCK_H / 2, this.wz(r));
        mesh.setMatrixAt(i, m4);
        shade.setMatrixAt(i, m4.makeTranslation(this.wx(c) + 0.14, 0.02, this.wz(r) + 0.26));
        mesh.setColorAt(i, this.palette[v]);
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    shade.instanceMatrix.needsUpdate = true;
    walls.instanceMatrix.needsUpdate = true;
    if (walls.instanceColor) walls.instanceColor.needsUpdate = true;
  }

  private addProp(obj: THREE.Group, x: number, z: number): Prop {
    obj.position.set(x, 0, z);
    this.scene.add(obj);
    return { obj, x, z, gone: 0 };
  }
  /** 换关、撤销后：哪些木箱和钥匙还在 */
  syncProps(crateShut: (k: number) => boolean, keyWaiting: (k: number) => boolean) {
    this.crates.forEach((p, k) => { p.gone = crateShut(k) ? 0 : 1; });
    this.keys.forEach((p, k) => { p.gone = keyWaiting(k) ? 0 : 1; });
    this.poseProps();
  }
  openCrate(k: number) { this.crates[k].gone = Math.max(this.crates[k].gone, 1e-3); }
  takeKey(k: number) { this.keys[k].gone = Math.max(this.keys[k].gone, 1e-3); }
  cratePos(k: number) { return this.crates[k]; }
  keyPos(k: number) { return this.keys[k]; }
  update(dt: number) {
    if (!this.crates.length && !this.keys.length) return;
    this.clock += dt;
    for (const p of [...this.crates, ...this.keys]) if (p.gone > 0 && p.gone < 1) p.gone = Math.min(1, p.gone + dt / POP_TIME);
    this.poseProps();
  }
  private poseProps() {
    for (const p of this.crates) {
      p.obj.visible = p.gone < 1;
      p.obj.scale.setScalar(Math.max(0.001, 1 - p.gone));
      p.obj.position.y = p.gone * 3;
    }
    this.keys.forEach((p, k) => {
      p.obj.visible = p.gone < 1;
      p.obj.scale.setScalar(Math.max(0.001, 1 - p.gone) * (1 + p.gone));
      p.obj.position.y = 0.75 + Math.sin(this.clock * 2.4 + k) * 0.12 + p.gone * 4;
      p.obj.rotation.y = Math.sin(this.clock * 1.3 + k * 2) * 0.25;
    });
  }

  hideCube(i: number) {
    const mesh = this.cubeMesh!;
    mesh.setMatrixAt(i, Stage.zeroM4);
    mesh.instanceMatrix.needsUpdate = true;
    this.shadeMesh!.setMatrixAt(i, Stage.zeroM4);
    this.shadeMesh!.instanceMatrix.needsUpdate = true;
  }

  resize(width: number, height: number) {
    this.viewW = Math.max(1, width);
    this.viewH = Math.max(1, height);
    this.renderer.setSize(this.viewW, this.viewH);
    this.fit();
  }

  /** 让画板 + 回收口刚好装进画布里槽位格子上方的地方：按关键点的实际投影迭代调整距离和注视点 */
  fit() {
    const cam = this.camera;
    cam.aspect = this.viewW / this.viewH;
    const tilt = THREE.MathUtils.degToRad(TILT);
    const zMin = -this.h - RIM - 0.2, zMax = this.holeZ + 2.2;
    const halfW = this.w / 2 + RIM + 0.1;
    const pts = [
      [-halfW, 0.45, zMin], [halfW, 0.45, zMin], [-halfW, 0.45, 0.8], [halfW, 0.45, 0.8],
      [-halfW, 0, zMax], [halfW, 0, zMax],
    ];
    const tanV = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
    let d = Math.max((zMax - zMin) * 0.5 / tanV, halfW / (tanV * cam.aspect)) + 4;
    let cz = (zMin + zMax) / 2;
    const target = new THREE.Vector3();
    const v = this.v3;
    // 上边留一点给画框阴影，下边空出槽位格子
    const marginX = 0.94, top = 0.95, bottom = -1 + (2 * this.seatRoom) / this.viewH;
    for (let it = 0; it < 24; it++) {
      target.set(0, 0, cz);
      cam.position.set(0, Math.sin(tilt) * d, cz + Math.cos(tilt) * d);
      cam.lookAt(target);
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
      let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
      for (const p of pts) {
        v.set(p[0], p[1], p[2]).project(cam);
        minX = Math.min(minX, v.x); maxX = Math.max(maxX, v.x);
        minY = Math.min(minY, v.y); maxY = Math.max(maxY, v.y);
      }
      // 把内容在竖直方向居中，再按需要的缩放调距离
      const midY = (maxY + minY) / 2 - (top + bottom) / 2;
      cz += -midY * (zMax - zMin) / Math.max(0.1, maxY - minY) * 0.9;
      const need = Math.max(maxX / marginX, -minX / marginX, (maxY - minY) / Math.max(0.2, top - bottom));
      d *= 0.35 + 0.65 * need;
    }
  }

  /** 格子在画布里的位置定了以后：反推机器人出来的地方（格子上沿 y、每格中心 xs，CSS 像素） */
  placeSlots(xs: number[], y: number) {
    const p = { x: 0, y: 0 };
    let lo = this.holeZ, hi = this.holeZ + 60;
    for (let k = 0; k < 30; k++) { const mid = (lo + hi) / 2; this.project(0, 0, mid, p); if (p.y < y) lo = mid; else hi = mid; }
    this.slotZ = lo;
    const x0 = this.project(0, 0, lo, p).x, perUnit = this.project(1, 0, lo, p).x - x0;
    this.slotX = xs.map((x) => (x - x0) / perUnit);
  }

  /** 世界坐标 → 画布内的 CSS 像素 */
  project(x: number, y: number, z: number, out: { x: number; y: number }) {
    const v = this.v3.set(x, y, z).project(this.camera);
    out.x = (v.x * 0.5 + 0.5) * this.viewW;
    out.y = (-v.y * 0.5 + 0.5) * this.viewH;
    return out;
  }

  render() { this.renderer.render(this.scene, this.camera); }
}

const RIM = 2.1; // 画板四周露出的底板 + 木边有多宽（机器人在这上面绕着走）
/** 底板：奶油色圆角托盘 + 一圈木色边，平铺在地上，机器人直接走过去 */
function trayModel(w: number, h: number): THREE.Group {
  const g = new THREE.Group();
  const plate = (grow: number, radius: number, y: number, z: number, color: string) => {
    const W = w / 2 + grow, H = h / 2 + grow, s = new THREE.Shape();
    s.moveTo(-W + radius, -H).lineTo(W - radius, -H).quadraticCurveTo(W, -H, W, -H + radius).lineTo(W, H - radius).quadraticCurveTo(W, H, W - radius, H)
      .lineTo(-W + radius, H).quadraticCurveTo(-W, H, -W, H - radius).lineTo(-W, -H + radius).quadraticCurveTo(-W, -H, -W + radius, -H);
    const m = new THREE.Mesh(new THREE.ShapeGeometry(s, 8).rotateX(-Math.PI / 2), new THREE.MeshBasicMaterial({ color }));
    m.position.set(0, y, z);
    g.add(m);
  };
  plate(RIM, 2.2, -0.016, 0.45, '#dba973'); // 下沿的厚边
  plate(RIM, 2.2, -0.012, 0, '#efc998');
  plate(RIM - 0.75, 1.5, -0.008, -0.12, '#dcb07c'); // 内沿的阴影
  plate(RIM - 0.85, 1.4, -0.004, 0, '#fbeedd');
  return g;
}

/** 木箱：棕色箱盖 + 一圈要的颜色的边 + 十字条，正好盖住那块格子 */
function crateModel(b: Crate, color: THREE.Color): THREE.Group {
  const g = new THREE.Group();
  const add = (w: number, h: number, d: number, x: number, y: number, z: number, c: THREE.ColorRepresentation) => {
    const m = new THREE.Mesh(new RoundedBoxGeometry(w, h, d, 2, Math.min(w, h, d) * 0.2), new THREE.MeshLambertMaterial({ color: c }));
    m.position.set(x, y, z);
    g.add(m);
  };
  const W = b.w, D = b.h, H = 0.9, t = 0.32;
  add(W, H, D, 0, H / 2, 0, '#9a6238');
  for (let k = 1; k < Math.floor(W / 2); k++) add(0.08, 0.06, D - 0.8, -W / 2 + (k * W) / Math.floor(W / 2), H, 0, '#7c4a26'); // 木板缝
  for (const s of [-1, 1]) {
    add(W - 0.3, 0.2, t, 0, H, s * (D / 2 - 0.35), color);
    add(t, 0.2, D - 0.3, s * (W / 2 - 0.35), H, 0, color);
  }
  add(W - 0.6, 0.16, t * 0.8, 0, H, 0, color);
  add(t * 0.8, 0.16, D - 0.6, 0, H, 0, color);
  return g;
}

/** 钥匙：平放着，圆环朝上方，约 2×3 格大 */
function keyModel(hex: string): THREE.Group {
  const g = new THREE.Group();
  const add = (geo: THREE.BufferGeometry, x: number, z: number) => {
    const m = new THREE.Mesh(geo, new THREE.MeshPhongMaterial({ color: hex, emissive: hex, emissiveIntensity: 0.25, specular: '#ffffff', shininess: 70 }));
    m.position.set(x, 0, z);
    g.add(m);
  };
  add(new THREE.TorusGeometry(0.58, 0.24, 10, 24).rotateX(Math.PI / 2), 0, -0.75);
  add(new RoundedBoxGeometry(0.38, 0.38, 1.7, 2, 0.12), 0, 0.65);
  add(new RoundedBoxGeometry(0.6, 0.34, 0.3, 2, 0.08), 0.4, 0.85);
  add(new RoundedBoxGeometry(0.6, 0.34, 0.3, 2, 0.08), 0.4, 1.35);
  return g;
}

/**
 * 方块：顶面是平的，缝是同色的深色，只有右下角一个小白亮点（对照原版放大看过，别处不加光）。
 * 亮点直接画在方块的固定位置上，不算真的反射：每块都一样亮，也不费性能。size = 方块边长。
 */
function glossy(size: number): THREE.MeshLambertMaterial {
  const mat = new THREE.MeshLambertMaterial();
  mat.customProgramCacheKey = () => `glossy${size}`;
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vAt;\nvarying float vUp;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>\nvAt = position / ${size.toFixed(2)};\nvUp = normal.y;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vAt;\nvarying float vUp;')
      .replace('#include <opaque_fragment>', `
        float up = smoothstep(0.5, 0.9, vUp);
        float rim = smoothstep(0.41, 0.5, max(abs(vAt.x), abs(vAt.z)));
        vec3 dark = outgoingLight * outgoingLight * 0.55 + outgoingLight * 0.2;
        outgoingLight = mix(outgoingLight, dark, rim * 0.5);
        // 原版只有右下角一个小亮点，别处都是平的
        float r = length(vAt.xz - vec2(0.31, 0.29));
        float aa = fwidth(r);
        float dot1 = up * (1.0 - smoothstep(0.05 - aa * 0.5, 0.05 + aa, r));
        outgoingLight = mix(outgoingLight, vec3(1.0), dot1 * 0.5);
        #include <opaque_fragment>`);
  };
  return mat;
}

function disposeMesh(m: THREE.Mesh) {
  m.geometry.dispose();
  for (const mat of Array.isArray(m.material) ? m.material : [m.material]) mat.dispose();
  if (m instanceof THREE.InstancedMesh) m.dispose();
}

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
  const out = g.index ? g.toNonIndexed() : g;
  for (const name of Object.keys(out.attributes)) if (!['position', 'normal', 'color'].includes(name)) out.deleteAttribute(name);
  return out;
}
