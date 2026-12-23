// 游戏界面：顶栏、3D 画板 + 回收口 + 槽位、底部牌区、结算弹窗、选关。
import { Game } from '../core/game.ts';
import type { LevelData, Tile } from '../core/types.ts';
import { buildDevLevels, type SamplesFile } from './devLevels.ts';
import { Stage } from './stage.ts';
import { Crew } from './crew.ts';
import { deep, vividPalette } from './color.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const stageEl = $('stage'), tagsEl = $('tags'), trayEl = $('tray'), flyEl = $('fly');
const overlayEl = $('overlay'), pickerEl = $('picker'), gridEl = $('grid'), msgEl = $('msg');
const undoBtn = $<HTMLButtonElement>('undo'), speedBtn = $<HTMLButtonElement>('speed');

const FLY_TIME = 0.32;
/** 每列露出几排牌：竖屏 3 排；横屏右边高，放得下就多露几排（layoutTray） */
let rowsShown = 3;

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
const crew = new Crew(stage, {
  onPickup: () => updateLeft(),
  onKey: (k) => { stage.takeKey(k); openLock(k); },
  onCrate: (k, left) => { setCrateTag(k, left); if (left === 0) stage.openCrate(k); },
});

// 木箱上的数字：还要搬走几块这种颜色
const crateTags: HTMLDivElement[] = [];
function clearCrateTags() { for (const el of crateTags) el.remove(); crateTags.length = 0; }
function buildCrateTags() {
  clearCrateTags();
  game?.level.crates?.forEach((crate, k) => {
    const el = document.createElement('div');
    el.className = 'crate-tag';
    const hex = game!.palette[crate.color];
    el.style.background = hex;
    el.style.color = textColor(hex);
    tagsEl.appendChild(el);
    crateTags.push(el);
    setCrateTag(k, game!.crateLeft(k));
  });
  placeCrateTags();
}
function setCrateTag(k: number, left: number) {
  crateTags[k].textContent = String(left);
  crateTags[k].hidden = left <= 0;
}
function placeCrateTags() {
  crateTags.forEach((el, k) => {
    const p = stage.cratePos(k);
    stage.project(p.x, 1, p.z, tmpPt);
    el.style.left = `${tmpPt.x.toFixed(1)}px`;
    el.style.top = `${tmpPt.y.toFixed(1)}px`;
  });
}
const tmpPt = { x: 0, y: 0 };
/** 每个槽位里的牌该放在哪（窗口坐标，中心点 + 大小） */
interface Box { x: number; y: number; w: number; h: number }
const seatBox: Box[] = [];
/** 空槽位的格子：和牌一样的形状，比牌大一圈，牌放进去正好露出一圈边 */
const seatEls = Array.from({ length: 5 }, () => {
  const el = document.createElement('div');
  el.className = 'seat';
  tagsEl.appendChild(el);
  return el;
});
const SEAT_RIM = 4, SEAT_GAP = 14;
let tileSize = { w: 0, h: 0, col: 0 }; // 牌都用完时没法量，用上次的
/** 摆槽位格子：大小 = 牌区里的牌；牌区在下面时和 5 列一一对齐，在右边时在画板下方居中排开 */
function placeTags() {
  const r = stageEl.getBoundingClientRect(), tile = tileEls.find((_, c) => shown[c].length)?.[0];
  if (tile) tileSize = { w: tile.offsetWidth, h: tile.offsetHeight, col: colEls.find((el) => el.offsetWidth)!.offsetWidth };
  if (!tileSize.w || !r.width) return;
  const { w, h, col } = tileSize, n = stage.slotCount;
  stage.seatRoom = h + SEAT_RIM + SEAT_GAP + 10;
  stage.fit();
  const y = r.height - SEAT_GAP - SEAT_RIM - h / 2;
  const below = trayEl.getBoundingClientRect().top >= r.bottom - 2;
  const xs = Array.from({ length: 5 }, (_, v) => {
    if (below) return r.width / 2 + (v - (n - 1) / 2) * (col + 12); // 和 5 列都在时一一对齐；牌列收拢后格子不动
    return r.width / 2 + (v - (n - 1) / 2) * Math.min(w * 1.28, (r.width - 24) / n);
  });
  stage.placeSlots(xs, y - h / 2);
  seatEls.forEach((el, v) => {
    seatBox[v] = { x: r.left + xs[v], y: r.top + y, w, h };
    el.hidden = v >= n;
    el.style.left = `${xs[v] - w / 2 - SEAT_RIM}px`;
    el.style.top = `${y - h / 2 - SEAT_RIM}px`;
    el.style.width = `${w + SEAT_RIM * 2}px`;
    el.style.height = `${h + SEAT_RIM * 2}px`;
  });
  placeCrateTags();
}

// ---------------------------------------------------------------- 绑定牌之间的连接
/**
 * 每张牌中间一个圆钮，伸出一根和自己同色的杆子，和另一张牌的杆子在两张牌的缝隙中间接上。
 * 杆子是牌的子元素，牌怎么动它就怎么动；这里只管每根杆子朝哪、多长（vx, vy = 牌自己坐标里的终点）。
 */
const ARM = 0.27; // 杆子粗细（占牌高）
function setArms(el: HTMLElement, ends: { vx: number; vy: number; stub?: boolean }[], thick: number) {
  const arms = el.querySelectorAll<HTMLElement>(':scope > .arm');
  for (let k = arms.length; k < ends.length; k++) { const a = document.createElement('i'); a.className = 'arm'; el.prepend(a); }
  const list = el.querySelectorAll<HTMLElement>(':scope > .arm');
  list.forEach((a, k) => {
    a.hidden = k >= ends.length;
    if (a.hidden) return;
    const { vx, vy, stub } = ends[k];
    a.classList.toggle('stub', !!stub);
    a.style.width = `${(Math.hypot(vx, vy) + 0.5).toFixed(1)}px`;
    a.style.height = `${thick.toFixed(1)}px`;
    a.style.marginTop = `${(-thick / 2).toFixed(1)}px`;
    a.style.transform = `rotate(${Math.atan2(vy, vx).toFixed(4)}rad)`;
  });
  let knob = el.querySelector<HTMLElement>(':scope > .knob');
  if (!knob) { knob = document.createElement('i'); knob.className = 'knob'; el.querySelector(':scope > .num')?.before(knob); }
  knob.style.width = knob.style.height = `${(thick * 1.75).toFixed(1)}px`;
}
/** 从 a 的中心走向 b 的中心，走到两张牌之间缝隙的中点时占全程的比例 */
function meetAt(a: Box, b: Box) {
  const dx = Math.abs(b.x - a.x) || 1e-6, dy = Math.abs(b.y - a.y) || 1e-6;
  const leave = Math.min(1, a.w / 2 / dx, a.h / 2 / dy), enter = 1 - Math.min(1, b.w / 2 / dx, b.h / 2 / dy);
  return (leave + enter) / 2;
}

// ---------------------------------------------------------------- 槽位里的牌
/**
 * 点了牌以后，牌自己从牌区飞进槽位，并一直留在那里，直到拆完弹走。
 * 绑定牌连着杆子一起飞、一起待着、一起弹走；先拆完的没有数字，但还占着位置。
 */
interface Piece {
  el: HTMLDivElement; num: HTMLSpanElement;
  v: number; shownNum: number; group: number;
  box: Box; font: number;
  from: Box; fromFont: number; t: number; delay: number; dur: number; // 正在从 from 移到槽位；t >= dur = 已经到了
  land: number; // 落地后压一下的计时
  out: number; // 弹走的计时，-1 = 还在
}
const pieces: Piece[] = [];
const LAND_TIME = 0.16, OUT_TIME = 0.32, SLIDE_TIME = 0.24;
function pieceAt(v: number) { return pieces.find((p) => p.v === v && p.out < 0); }
function addPiece(color: number, count: number, v: number, group: number, from: { box: Box; font: number; delay: number } | null): Piece {
  const el = document.createElement('div');
  el.className = 'tile piece';
  styleTile(el, { color, count });
  flyEl.appendChild(el);
  const seat = seatBox[v], font = seat.w * 0.42;
  const p: Piece = {
    el, num: el.querySelector('.num')!, v, shownNum: count, group,
    box: { ...(from?.box ?? seat) }, font: from?.font ?? font, from: from?.box ?? seat, fromFont: from?.font ?? font,
    t: from ? 0 : 1, delay: from?.delay ?? 0, dur: from ? FLY_TIME : 0, land: LAND_TIME, out: -1,
  };
  pieces.push(p);
  return p;
}
function clearPieces() { for (const p of pieces) p.el.remove(); pieces.length = 0; for (const b of flyEl.querySelectorAll('.burst')) b.remove(); }
function movePiece(p: Piece, v: number) {
  p.v = v;
  p.from = { ...p.box }; p.fromFont = p.font; p.t = 0; p.delay = 0; p.dur = SLIDE_TIME;
}
/** 数字和去留跟着 crew 的槽位走 */
function syncPieces() {
  if (!game) return;
  for (let v = 0; v < stage.slotCount; v++) {
    const view = crew.slotView(v);
    let p = pieceAt(v);
    if (!view) {
      if (p) { p.out = 0; p.num.hidden = true; burst(p); }
      continue;
    }
    p ??= addPiece(view.color, view.num, v, view.group, null);
    p.group = view.group;
    if (view.num !== p.shownNum) { p.shownNum = view.num; p.num.textContent = String(view.num); }
    p.num.hidden = view.num === 0 && view.group >= 0;
  }
}
function burst(p: Piece) {
  const b = document.createElement('div');
  b.className = 'burst';
  b.style.left = `${p.box.x}px`;
  b.style.top = `${p.box.y - p.box.h * 0.45}px`;
  for (let k = 0; k < 6; k++) {
    const s = document.createElement('i'), a = (k / 6) * Math.PI * 2 + 0.4;
    s.style.setProperty('--dx', `${(Math.cos(a) * p.box.w * 0.85).toFixed(0)}px`);
    s.style.setProperty('--dy', `${(Math.sin(a) * p.box.h * 0.7).toFixed(0)}px`);
    b.appendChild(s);
  }
  flyEl.appendChild(b);
  setTimeout(() => b.remove(), 520);
}
const easeInOut = (u: number) => (u < 0.5 ? 2 * u * u : 1 - 2 * (1 - u) * (1 - u));
function updatePieces(dt: number) {
  for (let k = pieces.length - 1; k >= 0; k--) {
    const p = pieces[k], seat = seatBox[p.v];
    if (p.out >= 0) {
      p.out += dt;
      const u = p.out / OUT_TIME;
      if (u >= 1) { p.el.remove(); pieces.splice(k, 1); continue; }
      p.el.style.opacity = String(Math.min(1, 2 - 2 * u));
      drawPiece(p, -p.box.h * 0.55 * Math.sin((u * Math.PI) / 2), 1 + 0.1 * u, 1 + 0.1 * u);
      continue;
    }
    if (p.t < p.dur) {
      p.t += dt;
      const e = easeInOut(Math.max(0, Math.min(1, (p.t - p.delay) / (p.dur - p.delay))));
      const mix = (a: number, b: number) => a + (b - a) * e;
      p.box = { x: mix(p.from.x, seat.x), y: mix(p.from.y, seat.y), w: mix(p.from.w, seat.w), h: mix(p.from.h, seat.h) };
      p.font = mix(p.fromFont, seat.w * 0.42);
      if (p.t >= p.dur && p.dur === FLY_TIME) p.land = 0;
    } else { p.box = { ...seat }; p.font = seat.w * 0.42; }
    let sq = 0;
    if (p.land < LAND_TIME) { p.land += dt; sq = Math.sin(Math.min(1, p.land / LAND_TIME) * Math.PI) * 0.08; }
    drawPiece(p, sq * p.box.h * 0.5, 1 + sq * 0.6, 1 - sq);
  }
  // 杆子：同组相邻两张互相连着，跟着两张牌现在的位置走
  for (const p of pieces) {
    if (p.group < 0 || p.out >= 0) continue;
    const ends = [-1, 1].flatMap((d) => {
      const o = pieces.find((q) => q.v === p.v + d && q.group === p.group && q.out < 0);
      if (!o) return [];
      const m = meetAt(p.box, o.box);
      return [{ vx: (o.box.x - p.box.x) * m, vy: (o.box.y - p.box.y) * m }];
    });
    setArms(p.el, ends, p.box.h * ARM);
  }
}
function drawPiece(p: Piece, dy: number, sx: number, sy: number) {
  const { x, y, w, h } = p.box, st = p.el.style;
  st.width = `${w.toFixed(1)}px`;
  st.height = `${h.toFixed(1)}px`;
  st.fontSize = `${p.font.toFixed(1)}px`;
  st.transform = `translate(${(x - w / 2).toFixed(1)}px, ${(y - h / 2 + dy).toFixed(1)}px) scale(${sx.toFixed(3)}, ${sy.toFixed(3)})`;
}

// ---------------------------------------------------------------- 牌区
function textColor(hex: string) {
  const n = parseInt(hex.slice(1), 16);
  const l = (0.299 * ((n >> 16) & 255) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255;
  return l > 0.62 ? '#4a2f1b' : '#ffffff';
}
function styleTile(el: HTMLElement, t: Tile) {
  const hex = game!.palette[t.color];
  el.style.setProperty('--c', hex);
  el.style.setProperty('--d', deep(hex));
  el.style.setProperty('--dd', deep(hex, 0.62));
  const num = document.createElement('span');
  num.className = 'num';
  num.textContent = String(t.count);
  el.replaceChildren(num);
}
const colEls: HTMLDivElement[] = [];
const colFront: (HTMLDivElement | null)[] = [];
const colLen: number[] = [];
const pickable: boolean[] = [];
/**
 * 画面上的牌列。引擎点牌后瞬间算完，锁在引擎里已经没了，但要等机器人真的走到钥匙旁边才让锁消失，
 * 所以这里比引擎多留着那些"还没演到"的锁。锁后面的牌这段时间不能点。
 */
let shown: Tile[][] = [];
function openLock(k: number) {
  const c = shown.findIndex((col) => col.some((t) => t.lock === k));
  if (c < 0) return;
  slideCol(c, shown[c].findIndex((t) => t.lock === k), 1);
  shown[c] = shown[c].filter((t) => t.lock !== k);
  renderTray();
}
const LOCK_SVG = '<svg viewBox="0 0 24 28" aria-hidden="true"><path d="M6 13V9a6 6 0 0 1 12 0v4" fill="none" stroke="currentColor" stroke-width="3.6" stroke-linecap="round"/><rect x="2" y="11.5" width="20" height="15" rx="5" fill="currentColor"/><circle cx="12" cy="17.6" r="2.4" fill="#4a2f1b"/><rect x="10.9" y="18" width="2.2" height="5" rx="1.1" fill="#4a2f1b"/></svg>';
/** 显示出来的牌：tileEls[列][第几张] */
const tileEls: HTMLDivElement[][] = [];
function renderTray(revealCols: number[] = []) {
  if (!game) return;
  const cols = shown;
  trayEl.textContent = '';
  colEls.length = 0;
  colFront.length = 0;
  pickable.length = 0;
  tileEls.length = 0;
  cols.forEach((col, c) => {
    const el = document.createElement('div');
    el.className = col.length ? 'col' : 'col gone';
    el.dataset.col = String(c);
    const els: HTMLDivElement[] = [];
    for (let k = 0; k < rowsShown; k++) {
      const t = document.createElement('div');
      const tile = col[k];
      t.className = `tile ${k === 0 ? 'front' : `back b${k}`}`;
      if (tile && tile.lock !== undefined) {
        t.classList.add('lock');
        t.style.color = game!.level.keys![tile.lock].hex;
        t.innerHTML = LOCK_SVG;
      } else if (tile && tile.hidden && k > 0) {
        // 隐藏牌：排到最前面之前看不到颜色和数量
        t.classList.add('mystery');
        t.innerHTML = '<span class="num">?</span>';
      } else if (tile) styleTile(t, tile);
      if (tile) {
        if (tile.link !== undefined) {
          t.classList.add('linked');
        }
        // 绑定牌的另一张还没排到最前面：锁住；若它还压在很远的下面，标出方向和距离
        if (k === 0 && tile.link !== undefined && !groupReady(c)) {
          t.classList.add('locked');
          const p = findLinkPartner(c);
          if (p && p.depth > 1) {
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
      if (k === 0 && revealCols.includes(c) && tile?.hidden) t.classList.add('reveal');
      el.appendChild(t);
      els.push(t);
      if (k === 0) colFront.push(tile ? t : null);
    }
    trayEl.appendChild(el);
    colEls.push(el);
    tileEls.push(els);
    colLen.push(col.length);
    pickable.push(true);
  });
  refreshPickable(true);
  measureTray(true);
}

/** 牌停稳后在牌区里的位置（中心点 + 大小） */
const rest: Box[][] = [];
const rowOpacity = (k: number) => (k < rowsShown ? 1 : 0);
/** 整列往上滑：第 from 张起，每张从往后 n 张的位置滑到现在的位置 */
interface Slide { from: number; n: number; t: number }
const slides = new Map<number, Slide>();
/** 有一列用完收起来时：其余各列从原来的 x 移到新的 x */
let gather: { from: number[]; t: number } | null = null;
const GATHER_TIME = 0.32;
function slideCol(c: number, from: number, n: number) { slides.set(c, { from, n, t: 0 }); }
function measureTray(animate = false) {
  rest.length = 0;
  tileEls.forEach((els) => rest.push(els.map((el) => {
    let x = el.offsetWidth / 2, y = el.offsetHeight / 2;
    for (let n: HTMLElement | null = el; n && n !== trayEl; n = n.offsetParent as HTMLElement | null) { x += n.offsetLeft; y += n.offsetTop; }
    return { x, y, w: el.offsetWidth, h: el.offsetHeight };
  })));
  const xs = rest.map((col, c) => (shown[c].length ? col[0].x : NaN));
  const open = xs.filter((x) => !Number.isNaN(x)).length;
  if (animate && lastXs.length === xs.length && open < lastXs.filter((x) => !Number.isNaN(x)).length) {
    const e = gather ? gatherEase() : 1;
    gather = { from: lastXs.map((x, c) => (gather && !Number.isNaN(gather.from[c]) ? gather.from[c] + (x - gather.from[c]) * e : x)), t: 0 };
  } else if (!animate) gather = null;
  lastXs = xs;
  poseTray();
}
let lastXs: number[] = [];
function gatherEase() { return gather ? easeInOut(Math.min(1, gather.t / GATHER_TIME)) : 1; }
/** 第 c 列第 k 张停稳后的位置；没显示出来的往下推算 */
function restAt(c: number, k: number): Box {
  const r = rest[c], last = r.length - 1;
  return k <= last ? r[k] : { ...r[last], y: r[last].y + (k - last) * (r[last].y - r[last - 1].y) };
}
/** 牌区里的牌按滑动进度摆好，再把绑定牌的杆子接上 */
function poseTray() {
  if (!game || !rest.length) return;
  const now: Box[][] = rest.map((col, c) => col.map((r, k) => {
    const s = slides.get(c), el = tileEls[c][k];
    const dx = gather && !Number.isNaN(gather.from[c]) ? (gather.from[c] - r.x) * (1 - gatherEase()) : 0;
    if (!s || k < s.from || !shown[c][k]) {
      el.style.transform = dx ? `translateX(${dx.toFixed(1)}px)` : '';
      el.style.opacity = '';
      return dx ? { ...r, x: r.x + dx } : r;
    }
    const e = easeInOut(Math.min(1, s.t / SLIDE_TIME)), a = restAt(c, k + s.n);
    const box = { ...r, x: r.x + dx, y: a.y + (r.y - a.y) * e };
    el.style.transform = `translate(${dx.toFixed(1)}px, ${(box.y - r.y).toFixed(1)}px)`;
    const o0 = rowOpacity(k + s.n);
    el.style.opacity = (o0 + (rowOpacity(k) - o0) * e).toFixed(2);
    return box;
  }));
  const groups = new Map<number, { c: number; k: number }[]>();
  shown.forEach((col, c) => col.forEach((t, k) => { if (t.link !== undefined) groups.set(t.link, [...(groups.get(t.link) ?? []), { c, k }]); }));
  for (const at of groups.values()) at.forEach(({ c, k }, i) => {
    if (k >= rowsShown) return;
    const me = now[c][k];
    const ends = [at[i - 1], at[i + 1]].flatMap((o) => {
      if (!o) return [];
      const other = o.k < rowsShown ? now[o.c][o.k] : restAt(o.c, o.k);
      const dx = other.x - me.x, dy = other.y - me.y;
      let m = meetAt(me, other);
      // 另一张还没露出来，或者隔得远（长杆子会压住别的牌）：只伸出一小截，指着它的方向
      const far = o.k >= rowsShown || Math.abs(o.k - k) > 1;
      if (far) m = Math.min(1, me.w / 2 / (Math.abs(dx) || 1e-6), me.h / 2 / (Math.abs(dy) || 1e-6)) + (me.h * 0.22) / Math.hypot(dx, dy);
      return [{ vx: dx * m, vy: dy * m, stub: far }];
    });
    setArms(tileEls[c][k], ends, now[c][k].h * ARM);
  });
}
function updateTray(dt: number) {
  if (!slides.size && !gather) return;
  if (gather) { gather.t += dt; if (gather.t >= GATHER_TIME) gather = null; }
  for (const [c, s] of slides) { s.t += dt; if (s.t >= SLIDE_TIME) slides.delete(c); }
  poseTray();
}

/** 锁住的绑定牌：同组还没排到最前面的那张在哪一列、前面压着几张（depth）。同列的一定相连，所以只看别的列 */
function findLinkPartner(c: number): { col: number; depth: number } | null {
  const link = shown[c]?.[0]?.link;
  if (link === undefined) return null;
  for (let o = 0; o < shown.length; o++) {
    const depth = o === c ? -1 : shown[o].findIndex((t) => t.link === link);
    if (depth > 0) return { col: o, depth };
  }
  return null;
}

/** 引擎说能点，并且要拿走的牌在画面上也都露在最前面（没有被还没演完的锁挡着） */
function groupReady(c: number): boolean {
  const group = game?.pickGroup(c), tiles = game?.groupTiles(c);
  return !!group && !!tiles && group.every((o, k) => shown[o][k - group.indexOf(o)] === tiles[k]);
}

/** 能点：引擎允许，并且画面上的空槽位够（上一张牌的数字减到 0 才空出来；绑定牌要够整组用） */
function canTap(c: number) {
  if (!game || !game.canPick(c) || !groupReady(c)) return false;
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

function tapColumn(c: number) {
  if (!game || endShown) return false;
  const front = colFront[c];
  if (!canTap(c)) {
    if (front) { front.classList.remove('shake'); void front.offsetWidth; front.classList.add('shake'); }
    return false;
  }
  // 逻辑瞬间算完（和求解器完全一致），机器人再按顺序把这些拆除演出来。绑定牌两张一起走
  syncPieces(); // 刚空出来的槽位先让旧牌弹走
  const together = !!game.level.linkHold;
  const placed = game.pickAll(c);
  const taken = placed.map((p, k) => ({ ...p, el: tileEls[p.col]?.[k - placed.findIndex((o) => o.col === p.col)] }));
  const removed = new Map<number, number>();
  try {
    crew.release(placed.map((p) => p.slot));
    const { seats, moved } = crew.seat(placed.length, together);
    if (moved) {
      const at = moved.map((v) => pieceAt(v));
      at.forEach((p, v) => { if (p && p.v !== v) movePiece(p, v); });
    }
    taken.forEach((p, k) => {
      crew.bindSlot(p.slot, seats[k], p.tile.color, FLY_TIME);
      shown[p.col].shift();
      removed.set(p.col, (removed.get(p.col) ?? 0) + 1);
      const r = p.el?.getBoundingClientRect();
      const from = r && p.el ? { box: { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height }, font: parseFloat(getComputedStyle(p.el).fontSize), delay: k * 0.04 } : null;
      addPiece(p.tile.color, p.tile.count, seats[k], -1, from);
    });
    if (together && seats.length > 1) crew.linkSlots(seats);
    crew.enqueue(game.settleClaims());
    syncPieces();
    updatePieces(0);
  } catch (err) {
    // 引擎和画面对不上了：退回点之前（pickAll 已经存了快照），按引擎状态重建，不留半截状态
    reportError(err);
    game.undo();
    rebuild();
    return false;
  }
  for (const [col, n] of removed) slideCol(col, 0, n);
  renderTray([...removed.keys()]);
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
    const need = Math.min(...game.columns().map((_, col) => game!.pickGroup(col)?.length ?? Infinity));
    const pairWaiting = free > 0 && Number.isFinite(need) && need > free;
    const locked = free > 0 && game.columns().some((col) => col[0]?.lock !== undefined);
    if (pairWaiting) {
      showOverlay(`Linked tiles need ${need} slots`, `Only ${free} free. Undo a move to leave room for the whole group.`, acts);
    } else if (locked) {
      showOverlay('Locked in', 'The remaining tiles are behind a lock, and no robot can reach its key.', acts);
    } else {
      showOverlay(free === 0 ? 'Slots are full' : 'No moves left', "The robots can't reach any more blocks with these tiles.", acts);
    }
  }
}

// ---------------------------------------------------------------- 关卡流程
function rebuild() {
  if (!game) return;
  clearPieces();
  slides.clear();
  gather = null;
  lastXs = [];
  stage.syncCubes((i) => game!.cell(i));
  crew.reset(game);
  shown = game.columns().map((col) => col.slice());
  stage.syncProps((k) => game!.crateLeft(k) > 0, (k) => game!.keyWaiting(k));
  buildCrateTags();
  renderTray();
  placeTags();
  syncPieces();
  updatePieces(0);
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
  const level = { ...levels[n - 1], palette: vividPalette(levels[n - 1].palette) };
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
  clearCrateTags(); // 上一关的；rebuild 里按新关卡重建
  stage.setLevel(level.w, level.h, level.palette, level.slots || 5, level.crates, level.keys);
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
    stage.update(dt);
    syncPieces();
    refreshPickable();
    updateUndo();
    checkStatus();
  }
  updatePieces(dt);
  updateTray(dt);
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

/** 横屏：牌在右边那一块里尽量放大，再看高度放得下几排（3~5），把上下的空填匀。竖屏的大小由 CSS 定 */
const landscape = matchMedia('(min-aspect-ratio: 6/5)');
const TILE_RATIO = 0.94, MAX_TILE = 104, COLUMNS = 5; // 牌高 / 牌宽
function layoutTray() {
  let rows = 3;
  if (landscape.matches) {
    const cs = getComputedStyle(trayEl), px = (s: string) => parseFloat(s) || 0;
    const w = trayEl.clientWidth - px(cs.paddingLeft) - px(cs.paddingRight), h = trayEl.clientHeight - px(cs.paddingTop) - px(cs.paddingBottom);
    const minGap = Math.min(14, h * 0.03);
    const t = Math.floor(Math.max(30, Math.min(MAX_TILE, (w - px(cs.columnGap) * (COLUMNS - 1)) / COLUMNS, (h - minGap * 2) / 3 / TILE_RATIO)));
    const th = t * TILE_RATIO;
    rows = Math.max(3, Math.min(5, Math.floor((h + minGap) / (th + minGap))));
    trayEl.style.setProperty('--t', `${t}px`);
    trayEl.style.setProperty('--gy', `${Math.min(t * 0.36, (h - rows * th) / (rows - 1)).toFixed(1)}px`);
  } else { trayEl.style.removeProperty('--t'); trayEl.style.removeProperty('--gy'); }
  if (rows === rowsShown) return;
  rowsShown = rows;
  slides.clear();
  renderTray();
}
function resize() {
  layoutTray();
  const r = stageEl.getBoundingClientRect();
  stage.resize(r.width, r.height);
  placeTags();
  measureTray();
  if (game) draw(); // 改大小会清空画布，马上补画，免得闪一下
}
// 放到下一帧再排：排版会改牌区的高度，直接在回调里改，浏览器会报 ResizeObserver loop
let resizeQueued = 0;
new ResizeObserver(() => { clearTimeout(resizeQueued); resizeQueued = window.setTimeout(resize); }).observe(stageEl);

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
