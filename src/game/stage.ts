// 3D 场景：画板方块（一个 InstancedMesh）、墙、回收口、5 个槽位底座、机器人的实例网格、相机取景。
// 坐标：x 向右；画板底边在 z = 0，第 r 行（0 = 最上面）的中心 z = r - h + 0.5；底边下方一格 z = 0.5。
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

export const MAX_BOTS = 256;
export const BOT_SCALE = 1.25;
const BG = '#f4dcb8';

export class Stage {
  readonly renderer: THREE.WebGLRenderer;
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(32, 1, 1, 500);

  w = 1;
  h = 1;
  slotCount = 5;
  holeX = 0;
  holeZ = 3;
  slotZ = 8;
  padSize = 1.6;
  slotX: number[] = [];

  private cubeMesh: THREE.InstancedMesh | null = null;
  private wallMesh: THREE.InstancedMesh | null = null;
  private frame: THREE.Mesh | null = null;
  private edge: THREE.Mesh | null = null;
  private pads: THREE.Mesh[] = [];
  private padMats: THREE.MeshLambertMaterial[] = [];
  private hole: THREE.Group;
  private palette: THREE.Color[] = [];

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
  private readonly padEmpty = new THREE.Color('#fff6e8');
  private readonly stone = new THREE.Color();

  constructor(canvasHost: HTMLElement) {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(dpr);
    canvasHost.prepend(this.renderer.domElement);

    const scene = this.scene;
    scene.background = new THREE.Color(BG);
    scene.add(new THREE.HemisphereLight(0xffffff, 0xc9a27a, 1.25));
    const sun = new THREE.DirectionalLight(0xffffff, 1.7);
    sun.position.set(6, 14, 9);
    scene.add(sun);

    const floor = new THREE.Mesh(new THREE.PlaneGeometry(600, 600), new THREE.MeshLambertMaterial({ color: BG }));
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

    // 槽位底座（颜色随牌变）
    const padGeo = new RoundedBoxGeometry(1, 0.3, 1, 2, 0.12);
    for (let s = 0; s < 5; s++) {
      const mat = new THREE.MeshLambertMaterial({ color: this.padEmpty });
      const pad = new THREE.Mesh(padGeo, mat);
      scene.add(pad);
      this.pads.push(pad);
      this.padMats.push(mat);
    }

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
    this.carryMesh = inst(new RoundedBoxGeometry(0.4, 0.4, 0.4, 1, 0.06), new THREE.MeshLambertMaterial());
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
  setLevel(w: number, h: number, palette: string[], slotCount: number) {
    const sizeChanged = w !== this.w || h !== this.h || !this.cubeMesh;
    this.w = w;
    this.h = h;
    this.slotCount = Math.min(5, slotCount);
    this.palette = palette.map((c) => new THREE.Color(c));

    if (sizeChanged) {
      // 换尺寸：旧网格的几何体 / 材质都要释放，否则每换一关显存就漏一点（iPad 上久玩会被系统回收 WebGL）
      if (this.cubeMesh) { this.scene.remove(this.cubeMesh); disposeMesh(this.cubeMesh); }
      const cubeGeo = new RoundedBoxGeometry(0.94, 0.42, 0.94, 2, 0.09);
      this.cubeMesh = new THREE.InstancedMesh(cubeGeo, new THREE.MeshLambertMaterial(), w * h);
      this.cubeMesh.frustumCulled = false;
      this.scene.add(this.cubeMesh);
      // 墙：比方块高一截的灰色石块，一眼能看出"拆不掉"
      if (this.wallMesh) { this.scene.remove(this.wallMesh); disposeMesh(this.wallMesh); }
      const wallGeo = new RoundedBoxGeometry(1, 0.72, 1, 1, 0.05);
      this.wallMesh = new THREE.InstancedMesh(wallGeo, new THREE.MeshLambertMaterial(), w * h);
      this.wallMesh.frustumCulled = false;
      this.scene.add(this.wallMesh);

      if (this.frame) { this.scene.remove(this.frame); disposeMesh(this.frame); }
      this.frame = new THREE.Mesh(new RoundedBoxGeometry(w + 1.6, 0.2, h + 1.6, 2, 0.4), new THREE.MeshLambertMaterial({ color: '#fbefdc' }));
      this.frame.position.set(0, -0.1, -h / 2);
      this.scene.add(this.frame);
      // 底边入口：一条浅色的门槛
      if (this.edge) { this.scene.remove(this.edge); disposeMesh(this.edge); }
      this.edge = new THREE.Mesh(new THREE.BoxGeometry(w + 0.4, 0.06, 0.18), new THREE.MeshLambertMaterial({ color: '#e7c69a' }));
      this.edge.position.set(0, 0.02, 0.62);
      this.scene.add(this.edge);
    }

    // 画板下方：回收口，再往下是槽位
    const gap = Math.max(2.2, Math.min(4, w * 0.12));
    this.holeZ = 0.8 + gap;
    const spacing = Math.min(4, Math.max(2.4, (w + 2) / 5));
    this.padSize = Math.max(1.3, Math.min(2.1, spacing * 0.55));
    this.slotZ = this.holeZ + gap + 1.6;
    this.slotX = [];
    for (let s = 0; s < 5; s++) {
      const x = (s - (this.slotCount - 1) / 2) * spacing;
      this.slotX.push(x);
      const pad = this.pads[s];
      pad.visible = s < this.slotCount;
      pad.scale.set(this.padSize, 1, this.padSize);
      pad.position.set(x, 0.15, this.slotZ + 0.9);
    }
    this.hole.position.set(this.holeX, 0, this.holeZ);
    this.fit();
  }

  /** 按引擎状态重画整个画板（换关、撤销、重来时） */
  syncCubes(cell: (i: number) => number) {
    const mesh = this.cubeMesh!, walls = this.wallMesh!;
    const { w, h, m4 } = this;
    const stone = this.stone;
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      const i = r * w + c;
      const v = cell(i);
      if (v === -2) {
        m4.makeTranslation(this.wx(c), 0.36, this.wz(r));
        walls.setMatrixAt(i, m4);
        // 每块石头深浅略有不同
        const k = ((c * 73856093) ^ (r * 19349663)) >>> 0;
        walls.setColorAt(i, stone.setRGB(0.42, 0.45, 0.5).multiplyScalar(0.9 + (k % 7) * 0.035));
      } else walls.setMatrixAt(i, Stage.zeroM4);
      if (v < 0) mesh.setMatrixAt(i, Stage.zeroM4);
      else {
        m4.makeTranslation(this.wx(c), 0.21, this.wz(r));
        mesh.setMatrixAt(i, m4);
        mesh.setColorAt(i, this.palette[v]);
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    walls.instanceMatrix.needsUpdate = true;
    if (walls.instanceColor) walls.instanceColor.needsUpdate = true;
  }

  hideCube(i: number) {
    const mesh = this.cubeMesh!;
    mesh.setMatrixAt(i, Stage.zeroM4);
    mesh.instanceMatrix.needsUpdate = true;
  }

  /** 槽位底座颜色：-1 = 空 */
  setPadColor(s: number, color: number) {
    this.padMats[s].color.copy(color < 0 ? this.padEmpty : this.palette[color]);
  }

  resize(width: number, height: number) {
    this.viewW = Math.max(1, width);
    this.viewH = Math.max(1, height);
    this.renderer.setSize(this.viewW, this.viewH);
    this.fit();
  }

  /** 让画板 + 回收口 + 槽位刚好装进画布：按关键点的实际投影迭代调整距离和注视点 */
  fit() {
    const cam = this.camera;
    cam.aspect = this.viewW / this.viewH;
    const tilt = THREE.MathUtils.degToRad(60);
    const zMin = -this.h - 2.2, zMax = this.slotZ + 0.9 + this.padSize / 2 + 0.5;
    const halfW = Math.max(this.w / 2 + 1.65, (this.slotX[this.slotCount - 1] ?? 0) + this.padSize / 2 + 0.3);
    const pts = [
      [-halfW, 0.45, zMin], [halfW, 0.45, zMin], [-halfW, 0.45, 0.8], [halfW, 0.45, 0.8],
      [-halfW, 0, zMax], [halfW, 0, zMax], [0, 1.6, this.slotZ - 0.5],
    ];
    const tanV = Math.tan(THREE.MathUtils.degToRad(cam.fov / 2));
    let d = Math.max((zMax - zMin) * 0.5 / tanV, halfW / (tanV * cam.aspect)) + 4;
    let cz = (zMin + zMax) / 2;
    const target = new THREE.Vector3();
    const v = this.v3;
    // 上下留一点边（顶部给画框阴影，底部给槽位数字）
    const marginX = 0.94, marginTop = 0.95, marginBot = 0.9;
    for (let it = 0; it < 12; it++) {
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
      // 把内容在竖直方向居中（按上下留边加权），再按需要的缩放调距离
      const midY = (maxY / marginTop + minY / marginBot) / 2;
      cz += -midY * (zMax - zMin) / Math.max(0.1, maxY - minY) * 0.9;
      const need = Math.max(maxX / marginX, -minX / marginX, maxY / marginTop, -minY / marginBot);
      d *= 0.35 + 0.65 * need;
    }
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
