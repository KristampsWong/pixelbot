// 关卡样图预览：读取 tools/make-samples.mjs 生成的 public/samples/levels.json
interface Level { w: number; h: number; palette: string[]; cells: number[]; bgStyle: string }
interface ColorStat { hex: string; count: number; blockers: number; tiles: number[] }
interface Stats { colors: ColorStat[]; tileCount: number }
interface Data {
  samples: { name: string; title: string; src: string; level: Level; stats: Stats }[];
  variants: { name: string; src: string; items: { label: string; level: Level; stats: Stats }[] }[];
  pool: { totalEmoji: number; candidates: number; passed: number; dupes: number; unique: number;
    byCat: Record<string, number>; colorHist: Record<string, number> };
}

const CAT_ZH: Record<string, string> = {
  'Objects': '物品', 'Travel & Places': '交通和地点', 'Animals & Nature': '动物和植物', 'Food & Drink': '食物',
  'Smileys & Emotion': '表情', 'Activities': '活动和运动', 'Symbols': '符号',
};
const STYLE_ZH: Record<string, string> = { solid: '纯色', ground: '地面', bands: '横条', stripes: '斜纹', checker: '格子', clouds: '云朵', patches: '色块', rings: '方环' };

let mode: 'pic' | 'layer' = 'pic';
const drawers: (() => void)[] = [];

// 每格的"埋深"：从底边进来、要先挖掉多少块【别的颜色】才能碰到它（同色格子不计数）。
// 每种颜色做一次 0-1 BFS。和 tools/pixelize.mjs 的 burial() 一致。
function burial(lv: Level) {
  const { w, h, cells } = lv;
  const out = new Int16Array(w * h);
  const dist = new Int32Array(w * h);
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  for (let c = 0; c < lv.palette.length; c++) {
    dist.fill(1 << 30);
    const dq = new Int32Array(w * h * 4);
    let head = w * h * 2, tail = head;
    for (let x = 0; x < w; x++) {
      const i = (h - 1) * w + x, d = cells[i] === c ? 0 : 1;
      if (d < dist[i]) { dist[i] = d; if (d === 0) dq[--head] = i; else dq[tail++] = i; }
    }
    while (head < tail) {
      const i = dq[head++], x = i % w, y = (i / w) | 0;
      for (const [dx, dy] of dirs) {
        const X = x + dx, Y = y + dy;
        if (X < 0 || Y < 0 || X >= w || Y >= h) continue;
        const j = Y * w + X, step = cells[j] === c ? 0 : 1;
        if (dist[i] + step < dist[j]) { dist[j] = dist[i] + step; if (step === 0) dq[--head] = j; else dq[tail++] = j; }
      }
    }
    for (let i = 0; i < w * h; i++) if (cells[i] === c) out[i] = dist[i];
  }
  return out;
}

function shade(hex: string, k: number) {
  const n = parseInt(hex.slice(1), 16);
  const f = (v: number) => Math.round(k >= 0 ? v + (255 - v) * k : v * (1 + k));
  return `rgb(${f((n >> 16) & 255)},${f((n >> 8) & 255)},${f(n & 255)})`;
}
function layerColor(t: number) {
  // 早拆 = 浅黄，晚拆 = 深紫
  const a = [255, 236, 160], b = [240, 120, 90], c = [70, 30, 110];
  const [p, q, u] = t < 0.5 ? [a, b, t * 2] : [b, c, (t - 0.5) * 2];
  return `rgb(${p.map((v, i) => Math.round(v + (q[i] - v) * u)).join(',')})`;
}

function boardCanvas(lv: Level) {
  const wrap = el('div', 'board');
  const cv = document.createElement('canvas');
  wrap.appendChild(cv);
  drawLevel(cv, lv);
  return wrap;
}

function drawLevel(canvas: HTMLCanvasElement, lv: Level) {
  const draw = () => {
    const css = canvas.clientWidth || 220;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    canvas.width = canvas.height = Math.round(css * dpr);
    const ctx = canvas.getContext('2d')!;
    const cell = canvas.width / Math.max(lv.w, lv.h);
    const gap = Math.max(0.5, cell * 0.06);
    ctx.fillStyle = '#e9d2b0';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    const bur = mode === 'layer' ? burial(lv) : null;
    const burMax = bur ? Math.max(1, ...bur) : 1;
    for (let y = 0; y < lv.h; y++) for (let x = 0; x < lv.w; x++) {
      const i = y * lv.w + x;
      const base = bur ? layerColor(bur[i] / burMax) : lv.palette[lv.cells[i]];
      const px = x * cell + gap / 2, py = y * cell + gap / 2, s = cell - gap;
      if (bur) { ctx.fillStyle = base; ctx.fillRect(px, py, s, s); continue; }
      // 2.5D 方块：底部深色边 + 顶部高光
      ctx.fillStyle = shade(base, -0.22);
      ctx.fillRect(px, py, s, s);
      ctx.fillStyle = base;
      ctx.fillRect(px, py, s, s * 0.82);
      ctx.fillStyle = shade(base, 0.28);
      ctx.fillRect(px, py, s, Math.max(1, s * 0.14));
    }
  };
  drawers.push(draw);
  requestAnimationFrame(draw);
}

// 陷阱色：至少要先挖掉 TRAP_BLOCKERS 块别的颜色才碰得到
const TRAP_BLOCKERS = 6;
const isTrap = (c: ColorStat, _st: Stats) => c.blockers >= TRAP_BLOCKERS;

function swatches(stats: Stats) {
  const div = document.createElement('div');
  div.className = 'swatches';
  for (const c of stats.colors) {
    const el = document.createElement('span');
    el.className = 'sw' + (isTrap(c, stats) ? ' buried' : '');
    el.title = `${c.hex}：${c.count} 块，至少先挖 ${c.blockers} 块别的颜色才碰得到；牌 ${c.tiles.join(' + ')}`;
    el.innerHTML = `<i style="background:${c.hex}"></i>${c.count}`;
    div.appendChild(el);
  }
  return div;
}

function el(tag: string, cls = '', html = '') {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (html) e.innerHTML = html;
  return e;
}

async function main() {
  const data: Data = await (await fetch('./samples/levels.json')).json();
  const app = document.getElementById('app')!;
  app.innerHTML = '';

  // 素材池
  const p = data.pool;
  app.appendChild(el('h2', '', '素材池：够不够做 500 关？'));
  app.appendChild(el('p', 'hint', '把所有 Twemoji 按同一套流程自动转换：先排除国旗、人物、文字符号，再去掉太空或太满的、只有一种颜色的，最后去掉长得太像的（比如一堆黄色笑脸）。'));
  const pool = el('div', 'pool');
  pool.appendChild(el('div', 'funnel',
    `<div class="step"><b>${p.totalEmoji}</b>全部 emoji</div><span class="arrow">→</span>` +
    `<div class="step"><b>${p.candidates}</b>可用分类</div><span class="arrow">→</span>` +
    `<div class="step"><b>${p.passed}</b>转换效果合格</div><span class="arrow">→</span>` +
    `<div class="step" style="background:#dff3d8"><b>${p.unique}</b>去重后不同的图</div>`));
  const bars = el('div', 'bars');
  const max = Math.max(...Object.values(p.byCat));
  for (const [cat, n] of Object.entries(p.byCat).sort((a, b) => b[1] - a[1])) {
    bars.appendChild(el('span', '', CAT_ZH[cat] ?? cat));
    const b = el('div', 'bar'); b.style.width = `${(n / max) * 100}%`;
    bars.appendChild(b);
    bars.appendChild(el('span', '', String(n)));
  }
  pool.appendChild(bars);
  app.appendChild(pool);

  // 样图
  app.appendChild(el('h2', '', `${data.samples.length} 张样图（32×32 画板）`));
  app.appendChild(el('p', 'hint', '左上角是原始 emoji。色块下面的数字是这种颜色有几块；<b style="color:#e2394f">红框</b>表示这种颜色埋得深：从底边进来，至少要先挖掉 6 块别的颜色才碰得到它，这种颜色就是"陷阱"。切到"看埋深"可以看每一格要先挖掉多少块别的颜色（浅黄 = 马上能拆，深紫 = 埋得最深）。'));
  const grid = el('div', 'grid');
  for (const s of data.samples) {
    const card = el('div', 'card');
    card.appendChild(el('div', 'top',
      `<img src="./${s.src}" alt=""><div><div class="name">${s.title}</div>` +
      `<div class="meta">${s.level.palette.length} 色 · ${STYLE_ZH[s.level.bgStyle]}背景 · ${s.stats.tileCount} 张牌 · 陷阱色 ${s.stats.colors.filter((c) => isTrap(c, s.stats)).length}</div></div>`));
    card.appendChild(boardCanvas(s.level));
    card.appendChild(swatches(s.stats));
    grid.appendChild(card);
  }
  app.appendChild(grid);

  // 变体
  app.appendChild(el('h2', '', '同一张图的 6 种变体'));
  app.appendChild(el('p', 'hint', '换背景、换画板大小、左右镜像。同一张图隔 100 关以上再出现一次，换一种变体，玩起来就不像重复。'));
  for (const v of data.variants) {
    const row = el('div', 'row');
    row.appendChild(el('div', 'orig', `<img src="./${v.src}" alt=""><div>${v.name}</div>`));
    for (const it of v.items) {
      const box = el('div', 'v');
      box.appendChild(boardCanvas(it.level));
      const [size, style, mirror] = it.label.split(' · ');
      box.appendChild(el('div', '', `${size} · ${STYLE_ZH[style] ?? style}${mirror ? ' · 镜像' : ''}<br>${it.level.palette.length} 色 · ${it.stats.tileCount} 张牌`));
      row.appendChild(box);
    }
    app.appendChild(row);
  }
}

function setMode(m: 'pic' | 'layer') {
  mode = m;
  document.getElementById('mode-pic')!.classList.toggle('on', m === 'pic');
  document.getElementById('mode-layer')!.classList.toggle('on', m === 'layer');
  drawers.forEach((d) => d());
}
document.getElementById('mode-pic')!.addEventListener('click', () => setMode('pic'));
document.getElementById('mode-layer')!.addEventListener('click', () => setMode('layer'));
let resizeTimer = 0;
window.addEventListener('resize', () => { clearTimeout(resizeTimer); resizeTimer = window.setTimeout(() => drawers.forEach((d) => d()), 150); });

main().catch((e) => { document.getElementById('app')!.textContent = '加载失败：' + e; });
