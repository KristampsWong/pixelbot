// 游戏界面：顶栏、3D 画板 + 回收口 + 槽位、底部牌区、结算弹窗、选关。
import { Game } from '../core/game.ts';
import type { LevelData, Tile } from '../core/types.ts';
import { buildDevLevels, type SamplesFile } from './devLevels.ts';
import { Stage } from './stage.ts';
import { Crew } from './crew.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const stageEl = $('stage'), tagsEl = $('tags'), trayEl = $('tray'), flyEl = $('fly');
const overlayEl = $('overlay'), pickerEl = $('picker'), gridEl = $('grid'), msgEl = $('msg');
const undoBtn = $<HTMLButtonElement>('undo'), speedBtn = $<HTMLButtonElement>('speed');

const FLY_TIME = 0.32;
const COLS_SHOWN = 3;

// ---------------------------------------------------------------- 进度
const PROGRESS_KEY = 'pixelbot.progress';
interface Progress { current: number; maxUnlocked: number }
function loadProgress(): Progress {
  try {
    const p = JSON.parse(localStorage.getItem(PROGRESS_KEY) || '');
    if (p && Number.isFinite(p.current) && Number.isFinite(p.maxUnlocked)) return { current: p.current, maxUnlocked: p.maxUnlocked };
  } catch { /* 没存过 */ }
  return { current: 1, maxUnlocked: 1 };
}
function saveProgress() { try { localStorage.setItem(PROGRESS_KEY, JSON.stringify(progress)); } catch { /* 隐私模式 */ } }
const progress = loadProgress();

// ---------------------------------------------------------------- 状态
let levels: LevelData[] = [];
let devMode = false;
let levelNo = 1;
let game: Game | null = null;
let speed = 1;
let clock = 0; // 界面时间（秒，受 __step 驱动）
let endAt = -1; // 什么时候弹结算
let endShown = false;

const stage = new Stage(stageEl);
const crew = new Crew(stage, { onPickup: () => updateLeft() });

// 槽位标签（HTML，按投影位置摆在底座前沿）
const tags: HTMLDivElement[] = [];
const tagColor = new Int32Array(5).fill(-2);
const tagNum = new Int32Array(5).fill(-2);
for (let s = 0; s < 5; s++) {
  const el = document.createElement('div');
  el.className = 'tag';
  el.hidden = true;
  tagsEl.appendChild(el);
  tags.push(el);
}
const tmpPt = { x: 0, y: 0 };
function placeTags() {
  for (let s = 0; s < 5; s++) {
    stage.project(stage.slotX[s] ?? 0, 0.32, stage.slotZ + 0.9 + stage.padSize * 0.12, tmpPt);
    tags[s].style.left = `${tmpPt.x.toFixed(1)}px`;
    tags[s].style.top = `${tmpPt.y.toFixed(1)}px`;
  }
}
function slotScreenPos(s: number) {
  const r = stageEl.getBoundingClientRect();
  stage.project(stage.slotX[s], 0.3, stage.slotZ + 0.9, tmpPt);
  return { x: r.left + tmpPt.x, y: r.top + tmpPt.y };
}

/** 槽位显示（画面槽位，跟着机器人出发往下减）：牌飞到之前保持原样；只改有变化的那一个 */
function refreshSlots() {
  if (!game) return;
  for (let s = 0; s < 5; s++) {
    if (crew.now < crew.slotReadyAt[s]) continue;
    const view = s < stage.slotCount ? crew.slotView(s) : null;
    const color = view ? view.color : -1, num = view ? view.num : -1;
    if (color !== tagColor[s]) {
      tagColor[s] = color;
      stage.setPadColor(s, color);
      tags[s].hidden = color < 0;
      if (color >= 0) { const hex = game.palette[color]; tags[s].style.background = hex; tags[s].style.color = textColor(hex); }
    }
    if (num !== tagNum[s]) {
      const bump = tagNum[s] >= 0 && num >= 0;
      tagNum[s] = num;
      if (num >= 0) tags[s].textContent = String(num);
      if (bump) { tags[s].classList.add('bump'); setTimeout(() => tags[s].classList.remove('bump'), 120); }
    }
  }
}
function resetSlotCache() { tagColor.fill(-2); tagNum.fill(-2); }

// ---------------------------------------------------------------- 牌区
function textColor(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const l = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return l > 0.62 ? '#4a2f1b' : '#ffffff';
}
function styleTile(el: HTMLElement, t: Tile) {
  const hex = game!.palette[t.color];
  el.style.background = hex;
  el.style.color = textColor(hex);
  el.textContent = String(t.count);
}
const colEls: HTMLDivElement[] = [];
const colFront: (HTMLDivElement | null)[] = [];
const colLen: number[] = [];
const pickable: boolean[] = [];
/** 显示出来的牌：tileEls[列][第几张] */
const tileEls: HTMLDivElement[][] = [];
function renderTray(enterCols: number[] = []) {
  if (!game) return;
  const cols = game.columns();
  trayEl.textContent = '';
  colEls.length = 0;
  colFront.length = 0;
  pickable.length = 0;
  tileEls.length = 0;
  cols.forEach((col, c) => {
    const el = document.createElement('div');
    el.className = 'col';
    el.dataset.col = String(c);
    const shown: HTMLDivElement[] = [];
    for (let k = 0; k < COLS_SHOWN; k++) {
      const t = document.createElement('div');
      const tile = col[k];
      t.className = `tile ${k === 0 ? 'front' : `back b${k}`}`;
      if (tile && tile.hidden && k > 0) {
        // 隐藏牌：排到最前面之前看不到颜色和数量
        t.classList.add('mystery');
        t.textContent = '?';
      } else if (tile) styleTile(t, tile);
      if (tile) {
        if (tile.link !== undefined) {
          t.classList.add('linked');
          const b = document.createElement('span');
          b.className = 'badge';
          b.textContent = '🔗';
          t.appendChild(b);
        }
        // 绑定牌的另一张还没排到最前面：锁住；若它还压在很远的下面，标出方向和距离
        if (k === 0 && tile.link !== undefined && !game!.pickGroup(c)) {
          t.classList.add('locked');
          const p = findLinkPartner(c);
          if (p && p.depth >= COLS_SHOWN) {
            const right = p.col > c;
            const hint = document.createElement('span');
            hint.className = `link-hint ${right ? 'right' : 'left'}`;
            hint.innerHTML = right
              ? `${p.depth}<span class="arw">→</span>`
              : `<span class="arw">←</span>${p.depth}`;
            t.appendChild(hint);
          }
        }
      } else t.classList.add('empty');
      if (k === 0 && enterCols.includes(c) && tile) t.classList.add(tile.hidden ? 'reveal' : 'enter');
      el.appendChild(t);
      shown.push(t);
      if (k === 0) colFront.push(tile ? t : null);
    }
    trayEl.appendChild(el);
    colEls.push(el);
    tileEls.push(shown);
    colLen.push(col.length);
    pickable.push(true);
  });
  refreshPickable(true);
  requestAnimationFrame(placeLinkBars);
}

/** 相邻两列的绑定牌之间画链条（两张都显示出来时；不在同一排就斜着连） */
function placeLinkBars() {
  if (!game) return;
  for (const old of trayEl.querySelectorAll('.link-bar')) old.remove();
  const cols = game.columns();
  const tr = trayEl.getBoundingClientRect();
  for (let c = 0; c + 1 < cols.length; c++) {
    for (let i = 0; i < COLS_SHOWN; i++) {
      const a = cols[c][i];
      if (!a || a.link === undefined) continue;
      const j = cols[c + 1].slice(0, COLS_SHOWN).findIndex((t) => t.link === a.link);
      if (j < 0) continue;
      const ra = tileEls[c]?.[i]?.getBoundingClientRect(), rb = tileEls[c + 1]?.[j]?.getBoundingClientRect();
      if (!ra || !rb) continue;
      const inset = Math.min(18, ra.width * 0.18);
      const x0 = ra.right - inset - tr.left, y0 = (ra.top + ra.bottom) / 2 - tr.top;
      const x1 = rb.left + inset - tr.left, y1 = (rb.top + rb.bottom) / 2 - tr.top;
      const bar = document.createElement('div');
      bar.className = `link-bar${i > 0 && j > 0 ? ' back' : ''}`;
      bar.style.left = `${x0}px`;
      bar.style.top = `${y0}px`;
      bar.style.width = `${Math.hypot(x1 - x0, y1 - y0)}px`;
      bar.style.transformOrigin = '0 50%';
      bar.style.transform = `rotate(${Math.atan2(y1 - y0, x1 - x0)}rad)`;
      trayEl.appendChild(bar);
    }
  }
}

/** 锁住的绑定牌：它的另一张在相邻哪一列、还压着几张（depth）。两张绑定牌永远在相邻列。 */
function findLinkPartner(c: number): { col: number; depth: number } | null {
  if (!game) return null;
  const cols = game.columns();
  const col = cols[c];
  if (!col || !col.length) return null;
  const link = col[0].link;
  if (link === undefined) return null;
  for (const o of [c - 1, c + 1]) {
    const oc = cols[o];
    if (!oc) continue;
    const depth = oc.findIndex((t) => t.link === link);
    if (depth >= 0) return { col: o, depth };
  }
  return null;
}

/** 能点：引擎允许，并且画面上的空槽位够（上一张牌的数字减到 0 才空出来；绑定牌要 2 个） */
function canTap(c: number) {
  if (!game || !game.canPick(c)) return false;
  return crew.freeSlotCount() >= (game.pickGroup(c)?.length ?? 1);
}
function refreshPickable(force = false) {
  if (!game) return;
  for (let c = 0; c < colFront.length; c++) {
    const ok = canTap(c);
    if (!force && ok === pickable[c]) continue;
    pickable[c] = ok;
    colFront[c]?.classList.toggle('off', !ok);
  }
}

// 牌飞向槽位（界面时间驱动，__step 时也会动）
interface Flyer { el: HTMLDivElement; x0: number; y0: number; x1: number; y1: number; t: number; w: number; h: number }
const flyers: Flyer[] = [];
function launchFlyer(from: HTMLElement, tile: Tile, slot: number) {
  const r = from.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'tile front';
  styleTile(el, tile);
  el.style.width = `${r.width}px`;
  el.style.height = `${r.height}px`;
  flyEl.appendChild(el);
  const to = slotScreenPos(slot);
  const f: Flyer = { el, x0: r.left, y0: r.top, x1: to.x - r.width / 2, y1: to.y - r.height / 2, t: 0, w: r.width, h: r.height };
  flyers.push(f);
  moveFlyer(f);
}
function moveFlyer(f: Flyer) {
  const u = Math.min(1, f.t / FLY_TIME);
  const e = 1 - (1 - u) * (1 - u);
  const x = f.x0 + (f.x1 - f.x0) * e;
  const y = f.y0 + (f.y1 - f.y0) * e - Math.sin(u * Math.PI) * 50;
  const s = 1 - 0.55 * e;
  f.el.style.transform = `translate(${x.toFixed(1)}px, ${y.toFixed(1)}px) scale(${s.toFixed(3)})`;
}
function updateFlyers(dt: number) {
  for (let k = flyers.length - 1; k >= 0; k--) {
    const f = flyers[k];
    f.t += dt;
    moveFlyer(f);
    if (f.t >= FLY_TIME) { f.el.remove(); flyers.splice(k, 1); }
  }
}
function clearFlyers() { for (const f of flyers) f.el.remove(); flyers.length = 0; }

function tapColumn(c: number) {
  if (!game || endShown) return false;
  const front = colFront[c];
  if (!canTap(c)) {
    if (front) { front.classList.remove('shake'); void front.offsetWidth; front.classList.add('shake'); }
    return false;
  }
  // 逻辑瞬间算完（和求解器完全一致），机器人再按顺序把这些拆除演出来。绑定牌两张一起走
  const placed = game.pickAll(c);
  try {
    for (const p of placed) {
      const slot = crew.bindSlot(p.slot, p.tile.color, FLY_TIME);
      const from = colFront[p.col];
      if (from) launchFlyer(from, p.tile, slot);
    }
    crew.enqueue(game.settleClaims());
  } catch (err) {
    // 引擎和画面对不上了：退回点之前（pickAll 已经存了快照），按引擎状态重建，不留半截状态
    reportError(err);
    game.undo();
    rebuild();
    return false;
  }
  renderTray(placed.map((p) => p.col));
  updateUndo();
  return true;
}
trayEl.addEventListener('pointerdown', (e) => {
  const tile = (e.target as HTMLElement).closest('.tile.front');
  const col = tile?.parentElement?.dataset.col;
  if (!tile || col == null) return;
  e.preventDefault();
  safely(() => tapColumn(Number(col)));
});

// ---------------------------------------------------------------- 顶栏
function updateLeft() {
  if (!game) return;
  $('left').textContent = `${crew.blocksLeft} blocks left${devMode ? ' · dev levels' : ''}`;
}
let undoState: boolean | null = null;
function updateUndo() {
  const ok = !!game && game.canUndo();
  if (ok !== undoState) { undoState = ok; undoBtn.disabled = !ok; }
}
/**
 * 按钮：手指抬起（pointerup）就触发，不等浏览器合成的 click。
 * iPad Safari 玩久了偶尔会不再给按钮合成 click（牌区用 pointerdown，所以牌还能点、按钮却"失灵"），
 * 这里两条路都接，同一次按下只执行一次；click 留给键盘 / 辅助功能。
 */
function onTap(el: HTMLElement, run: () => void) {
  let downId = -1, lastRun = -1e9;
  el.addEventListener('pointerdown', (e) => { downId = e.pointerId; });
  el.addEventListener('pointercancel', () => { downId = -1; });
  el.addEventListener('pointerup', (e) => {
    if (e.pointerId !== downId) return;
    downId = -1;
    if ((el as HTMLButtonElement).disabled) return;
    lastRun = performance.now();
    safely(run);
  });
  el.addEventListener('click', () => {
    if (performance.now() - lastRun < 700) return; // 刚刚 pointerup 已经执行过
    safely(run);
  });
}
onTap(undoBtn, () => doUndo());
onTap($('restart'), () => doRestart());
onTap(speedBtn, () => {
  speed = speed === 1 ? 2 : 1;
  crew.speed = speed;
  speedBtn.textContent = `${speed}x`;
  speedBtn.classList.toggle('on', speed === 2);
});
onTap($('levels'), () => openPicker());
onTap($('pickerClose'), () => { pickerEl.hidden = true; });
pickerEl.addEventListener('pointerdown', (e) => { if (e.target === pickerEl) pickerEl.hidden = true; });

function openPicker() {
  gridEl.textContent = '';
  const frag = document.createDocumentFragment();
  for (let n = 1; n <= levels.length; n++) {
    const b = document.createElement('button');
    // 测试期：所有关都可直接选（不锁未解锁的关）。正式版可改回 locked = n > progress.maxUnlocked
    b.textContent = String(n);
    if (n === levelNo) b.className = 'cur';
    else if (n < progress.maxUnlocked) b.className = 'done';
    onTap(b, () => { pickerEl.hidden = true; loadLevel(n); });
    frag.appendChild(b);
  }
  gridEl.appendChild(frag);
  pickerEl.hidden = false;
  gridEl.querySelector('.cur')?.scrollIntoView({ block: 'center' });
}

// ---------------------------------------------------------------- 结算
function showOverlay(title: string, text: string, actions: { label: string; primary?: boolean; run: () => void }[]) {
  const card = overlayEl.querySelector('.card')!;
  card.querySelector('h2')!.textContent = title;
  card.querySelector('p')!.textContent = text;
  const box = card.querySelector('.actions')!;
  box.textContent = '';
  for (const a of actions) {
    const b = document.createElement('button');
    b.className = `btn${a.primary ? ' primary' : ''}`;
    b.textContent = a.label;
    onTap(b, () => a.run());
    box.appendChild(b);
  }
  overlayEl.hidden = false;
  endShown = true;
}
function hideOverlay() { overlayEl.hidden = true; endShown = false; endAt = -1; }

function checkStatus() {
  if (!game || endShown) return;
  const st = game.status();
  // 引擎比画面先知道结果：等机器人把该搬的都搬完再弹结算
  if (st === 'playing' || !crew.quiet()) { endAt = -1; return; }
  if (endAt < 0) endAt = clock + (st === 'won' ? 0.8 : 0.5);
  if (clock < endAt) return;
  if (st === 'won') {
    const last = levelNo >= levels.length;
    progress.maxUnlocked = Math.max(progress.maxUnlocked, Math.min(levels.length, levelNo + 1));
    progress.current = Math.min(levels.length, levelNo + 1);
    saveProgress();
    showOverlay('Level complete!', last ? "You've cleared every level. Amazing!" : `Level ${levelNo} cleared`, last
      ? [{ label: 'Play again', primary: true, run: () => loadLevel(levelNo) }]
      : [{ label: 'Next level', primary: true, run: () => loadLevel(levelNo + 1) }]);
  } else {
    const acts: { label: string; primary?: boolean; run: () => void }[] = [];
    if (game.canUndo()) acts.push({ label: 'Undo', primary: true, run: () => doUndo() });
    acts.push({ label: 'Restart', primary: !game.canUndo(), run: () => doRestart() });
    const free = game.slots().filter((slot) => slot === null).length;
    const pairWaiting = free === 1 && game.columns().some((_, col) => game?.pickGroup(col)?.length === 2);
    if (pairWaiting) {
      showOverlay('Linked tiles need two slots', 'One slot is free. Undo a move to leave two slots open for the pair.', acts);
    } else {
      showOverlay(free === 0 ? 'Slots are full' : 'No moves left', "The robots can't reach any more blocks with these tiles.", acts);
    }
  }
}

// ---------------------------------------------------------------- 关卡流程
function rebuild() {
  if (!game) return;
  clearFlyers();
  stage.syncCubes((i) => game!.cell(i));
  crew.reset(game);
  resetSlotCache();
  refreshSlots();
  renderTray();
  updateLeft();
  updateUndo();
  hideOverlay();
}
function doUndo() {
  if (!game || !game.canUndo()) return;
  game.undo();
  try { rebuild(); } catch (err) { reportError(err); loadLevel(levelNo); }
}
/** 重来：直接按关卡数据新建一局（不依赖当前局的任何状态，当前局坏了也能救回来） */
function doRestart() {
  if (!levels.length) return;
  loadLevel(levelNo);
}

function loadLevel(n: number) {
  n = Math.max(1, Math.min(levels.length, n));
  const level = levels[n - 1];
  try {
    game = new Game(level);
  } catch (err) {
    game = null;
    msgEl.hidden = false;
    msgEl.textContent = `Couldn't load level ${n}:\n${(err as Error).message}`;
    console.error(err);
    return;
  }
  msgEl.hidden = true;
  levelNo = n;
  progress.current = n;
  progress.maxUnlocked = Math.max(progress.maxUnlocked, n);
  saveProgress();
  $('levelName').textContent = `Level ${n}`;
  stage.setLevel(level.w, level.h, level.palette, level.slots || 5);
  placeTags();
  rebuild();
}

async function loadLevels(): Promise<void> {
  try {
    const r = await fetch('./levels.json', { cache: 'no-cache' });
    if (r.ok) {
      const j = await r.json();
      if (Array.isArray(j?.levels) && j.levels.length) {
        levels = (j.levels as LevelData[]).slice().sort((a, b) => a.id - b.id);
        devMode = false;
        return;
      }
    }
  } catch { /* 还没生成 */ }
  const r = await fetch('./samples/levels.json');
  levels = buildDevLevels((await r.json()) as SamplesFile);
  devMode = true;
}

// ---------------------------------------------------------------- 主循环
function step(dt: number) {
  clock += dt;
  if (game) {
    crew.update(dt);
    refreshSlots();
    refreshPickable();
    updateUndo();
    checkStatus();
  }
  updateFlyers(dt);
}
function draw() {
  crew.writeInstances();
  stage.render();
}
let last = performance.now();
let frameErrors = 0;
function frame(now: number) {
  // 先排下一帧：这一帧哪怕出错，循环也不会停（以前一次异常就让画面永远定住，按钮看起来全都失灵）
  requestAnimationFrame(frame);
  const dt = Math.max(0, Math.min((now - last) / 1000, 1 / 20));
  last = now;
  try {
    step(dt);
    draw();
    frameErrors = 0;
  } catch (err) {
    reportError(err);
    // 连续出错：按引擎状态重建画面，自救
    if (++frameErrors >= 3 && game) { frameErrors = 0; try { rebuild(); } catch (e2) { reportError(e2); } }
  }
}

// ---------------------------------------------------------------- 出错 / 显卡被回收
const errEl = $('err');
let lastErrAt = 0;
/** 出错时在屏幕上留一条提示（iPad 上看不到控制台），并记到控制台 */
function reportError(err: unknown) {
  console.error(err);
  const now = performance.now();
  if (now - lastErrAt < 2000) return;
  lastErrAt = now;
  const msg = err instanceof Error ? err.message : String(err);
  errEl.querySelector('span')!.textContent = `Something went wrong: ${msg}`;
  errEl.hidden = false;
}
function safely(run: () => unknown) {
  try { run(); } catch (err) { reportError(err); }
}
onTap(errEl.querySelector('button')!, () => location.reload());
onTap(errEl.querySelector('.x') as HTMLElement, () => { errEl.hidden = true; });
window.addEventListener('error', (e) => reportError(e.error ?? e.message));
window.addEventListener('unhandledrejection', (e) => reportError(e.reason));

// iPad 久玩 / 切到后台时系统可能回收 WebGL：画面会定住。three.js 会在恢复时自己重新上传数据；
// 一直没恢复就提示重新载入（进度存在本地，会回到这一关）
let glLostTimer = 0;
stage.renderer.domElement.addEventListener('webglcontextlost', (e) => {
  e.preventDefault();
  console.warn('WebGL context lost');
  clearTimeout(glLostTimer);
  glLostTimer = window.setTimeout(() => {
    errEl.querySelector('span')!.textContent = 'The graphics were reset by the browser.';
    errEl.hidden = false;
  }, 2500);
});
stage.renderer.domElement.addEventListener('webglcontextrestored', () => {
  // 方块 / 机器人的实例数据都在 CPU 内存里，three.js 恢复时会整份重新上传，不用手动重建
  clearTimeout(glLostTimer);
  console.warn('WebGL context restored');
});

function resize() {
  const r = stageEl.getBoundingClientRect();
  stage.resize(r.width, r.height);
  placeTags();
  placeLinkBars();
}
new ResizeObserver(resize).observe(stageEl);

// iPad：阻止双指缩放、双击放大和页面回弹（选关列表除外）
document.addEventListener('gesturestart', (e) => e.preventDefault());
document.addEventListener('touchmove', (e) => { if (!(e.target as HTMLElement).closest('#grid')) e.preventDefault(); }, { passive: false });
document.addEventListener('dblclick', (e) => e.preventDefault());

// 调试入口：不依赖 requestAnimationFrame（面板隐藏时也能推进）
const w = window as unknown as Record<string, unknown>;
w.__step = (frames: number, dt = 1 / 60) => {
  for (let k = 0; k < frames; k++) step(dt);
  draw();
  return game ? {
    status: game.status(), left: crew.blocksLeft, logicLeft: game.remainingBlocks(), quiet: crew.quiet(), bots: crew.activeCount(),
    slots: [0, 1, 2, 3, 4].map((v) => { const sv = crew.slotView(v); return sv ? `${sv.color}:${sv.num}` : '-'; }).join(' '),
    canTap: game.columns().map((_, c) => canTap(c)), overlay: !overlayEl.hidden,
  } : null;
};
w.__tap = (c: number) => tapColumn(c);
w.__load = (n: number) => loadLevel(n);
w.__undo = () => doUndo();
w.__restart = () => doRestart();
Object.defineProperty(w, '__game', { get: () => game });
Object.defineProperty(w, '__levels', { get: () => levels });
w.__stage = stage;
w.__crew = crew;

(async () => {
  try {
    await loadLevels();
  } catch (err) {
    msgEl.textContent = `Couldn't load level data: ${(err as Error).message}`;
    return;
  }
  resize();
  loadLevel(Math.min(progress.current, progress.maxUnlocked, levels.length) || 1);
  requestAnimationFrame(frame);
})();

// 离线：正式打包后注册 service worker（开发服务器上不注册，免得缓存干扰调试）
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js').catch((err) => console.warn('service worker', err));
}
