// 画板组装：一张大图案（深色描边）+ 一幅简单的场景背景（天空、草地、光芒……），颜色鲜、色块大。
// 没有外圈花边、没有石墙，画板一律是铺满的正方形。
import { hexToRgb, labDist, labToRgb, rgbToHex, rgbToLab, rng } from './pixelize.mjs';
import type { Art, BgStyle, Composed } from './pixelize.mjs';

const lab = (hex: string) => rgbToLab(hexToRgb(hex));

export function minimumColorDistance(palette: string[]): number {
  const labs = palette.map(lab);
  let closest = Infinity;
  for (let i = 0; i < labs.length; i++) for (let j = i + 1; j < labs.length; j++) closest = Math.min(closest, labDist(labs[i], labs[j]));
  return closest;
}

interface SceneOptions {
  board: number;
  style: BgStyle;
  mirror: boolean;
  seed: number;
}

/** 背景色组：天空主色、天空浅色、地面、地面深色（影子）、云 */
interface Theme { sky: string; pale: string; ground: string; shade: string; cloud: string }
const THEMES: Theme[] = [
  { sky: '#6fcdf6', pale: '#b4e8fd', ground: '#8fd651', shade: '#5caf38', cloud: '#ffffff' }, // 晴天草地
  { sky: '#ffcf5c', pale: '#ffe9a3', ground: '#f79a4b', shade: '#d86f2e', cloud: '#fff8e2' }, // 黄昏
  { sky: '#b79cf2', pale: '#dccdfb', ground: '#7d63cf', shade: '#5a43a6', cloud: '#f8f3ff' }, // 夜紫
  { sky: '#ff9fbc', pale: '#ffd0dd', ground: '#ef6a92', shade: '#c4446d', cloud: '#fff3f6' }, // 樱花
  { sky: '#74dcc4', pale: '#bff2e4', ground: '#35b394', shade: '#218a72', cloud: '#f3fffb' }, // 薄荷
  { sky: '#a6dd6e', pale: '#d8f3b2', ground: '#5eb548', shade: '#3f8e35', cloud: '#fbffe9' }, // 草地
  { sky: '#6a9cf0', pale: '#aecbfb', ground: '#3f6fd0', shade: '#2c4f9f', cloud: '#eef4ff' }, // 深海
  { sky: '#8fdcf2', pale: '#d0f3fb', ground: '#f5d98c', shade: '#dfb35a', cloud: '#ffffff' }, // 沙滩
  { sky: '#ffb27a', pale: '#ffdcbd', ground: '#a9694a', shade: '#7f4a33', cloud: '#fff4ea' }, // 蜜桃
];
type Part = keyof Theme;
/** 每种背景用到哪几块颜色（第一个是主色） */
const PARTS: Record<string, Part[]> = {
  ground: ['sky', 'ground', 'shade', 'cloud'], clouds: ['sky', 'pale', 'cloud'], bands: ['sky', 'pale', 'ground', 'shade'],
  stripes: ['sky', 'pale', 'ground'], patches: ['sky', 'pale', 'shade'], solid: ['pale', 'sky'],
};
const FAR = 0.09; // 两种颜色至少差这么多（OKLab）

/** 描边色：图案主要颜色压到很深；图案里本来就有差不多深的颜色就直接用它 */
function outlineColor(art: Art): string {
  const labs = art.palette.map(lab);
  const count = new Array(labs.length).fill(0);
  for (const v of art.grid) if (v >= 0) count[v]++;
  const darkest = labs.map((_, k) => k).sort((a, b) => labs[a][0] - labs[b][0])[0];
  if (labs[darkest][0] < 0.4) return art.palette[darkest];
  let main = 0;
  labs.forEach((p, k) => { if (count[k] * Math.hypot(p[1], p[2]) > count[main] * Math.hypot(labs[main][1], labs[main][2])) main = k; });
  const [, a, b] = labs[main], chroma = Math.hypot(a, b) || 1, c = Math.min(chroma, 0.085) / chroma;
  const made = [0.33, a * c, b * c];
  const same = labs.findIndex((p) => labDist(p, made) < 0.1);
  return same >= 0 ? art.palette[same] : rgbToHex(labToRgb(made));
}

/** artAt(size) 返回按这个边长像素化的图。 */
export function composeScene(artAt: (size: number) => Art, { board: w, style, mirror, seed }: SceneOptions): Composed {
  const rand = rng(seed ^ 0x27d4eb2f);
  const art = artAt(Math.round(w * (0.84 + 0.07 * rand())));
  const span = art.size;
  const outline = outlineColor(art);

  // 色组：和图案、描边都分得开的里面随便挑一组；都不合适就挑能用的颜色最多的
  const own = [...art.palette, outline].map(lab);
  const parts = PARTS[style] ?? PARTS.solid;
  const fits = THEMES.map((theme) => {
    const bad = parts.filter((p) => own.some((o) => labDist(o, lab(theme[p])) < FAR));
    return { theme, bad, r: rand() };
  }).sort((a, b) => a.bad.length - b.bad.length || a.r - b.r);
  const { theme, bad } = fits[0];
  // 撞色的那一块换成这组里另一块能用的颜色（主色撞了就照用，由生成器的色差检查淘汰）
  const use = (p: Part): string => theme[bad.includes(p) ? parts.find((q) => !bad.includes(q)) ?? p : p];

  // ---------------- 背景：大块、简单的场景
  const at: string[] = new Array(w * w);
  const c = (w - 1) / 2;
  const phase = rand() * 6.28, wave = 14 + rand() * 10;
  const hill = (x: number, amp: number, k: number) => amp * Math.sin((x / wave) * 6.28 + phase + k * 2.1);
  const horizon = w * (0.7 + 0.08 * rand());
  const puffs = Array.from({ length: 3 + Math.floor(rand() * 2) }, (_, k) => [(k % 2 ? 0.78 + 0.2 * rand() : 0.22 * rand()) * w, (0.06 + 0.5 * rand()) * w, 2.2 + rand() * 1.8]);
  // 一朵云 = 三个圆叠起来，底是平的
  const inCloud = (x: number, y: number) => puffs.some(([px, py, r]) => y <= py + r * 0.45
    && [[0, 0, 1], [-1.15, 0.25, 0.7], [1.15, 0.2, 0.75]].some(([dx, dy, k]) => (x - px - dx * r) ** 2 + (y - py - dy * r) ** 2 <= (r * k) ** 2));
  const rays = 7 + Math.floor(rand() * 3);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    let p: Part = parts[0];
    const ground = y >= horizon + hill(x, 1.4, 0);
    switch (style) {
      case 'ground': p = ground ? 'ground' : inCloud(x, y) ? 'cloud' : 'sky'; break;
      case 'clouds': p = inCloud(x, y) ? 'cloud' : y >= w * 0.62 + hill(x, 1.6, 0) ? 'pale' : 'sky'; break;
      case 'bands': p = y >= w * 0.84 + hill(x, 1.3, 2) ? 'shade' : y >= w * 0.62 + hill(x, 1.8, 1) ? 'ground' : y >= w * 0.3 + hill(x, 1.8, 0) ? 'sky' : 'pale'; break;
      case 'stripes': p = ground ? 'ground' : Math.floor(((Math.atan2(y - c, x - c) + phase + 6.28) / 6.2832) * rays * 2) % 2 ? 'pale' : 'sky'; break; // 光芒
      case 'patches': { // 圆形聚光 + 四角
        const d = Math.hypot(x - c, y - c);
        p = d <= w * 0.47 ? 'pale' : d <= w * 0.6 ? 'sky' : 'shade';
        break;
      }
      default: p = y >= w * 0.66 + hill(x, 2, 0) ? 'sky' : 'pale';
    }
    at[y * w + x] = use(p);
  }

  // ---------------- 图案：居中，有地面时踩在地面上
  const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < span && y < span && art.grid[y * span + (mirror ? span - 1 - x : x)] >= 0;
  let top = span, bottom = -1, left = span, right = -1;
  for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) if (inside(x, y)) { top = Math.min(top, y); bottom = Math.max(bottom, y); left = Math.min(left, x); right = Math.max(right, x); }
  const standing = style === 'ground' || (style === 'stripes' && bottom - top < w * 0.75);
  const ox = Math.round((w - (right - left + 1)) / 2) - left;
  const oy = standing ? Math.round(Math.min(w - 3, horizon + w * 0.13)) - bottom : Math.round((w - (bottom - top + 1)) / 2) - top;
  if (style === 'ground') {
    // 脚下的影子
    const cy = oy + bottom + 0.5, rx = (right - left + 1) * 0.5, ry = Math.max(2, w * 0.065);
    for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
      if (((x - c) / rx) ** 2 + ((y - cy) / ry) ** 2 <= 1 && y >= horizon + hill(x, 1.4, 0)) at[y * w + x] = use('shade');
    }
  }
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    const X = x - ox, Y = y - oy;
    if (inside(X, Y)) at[y * w + x] = art.palette[art.grid[Y * span + (mirror ? span - 1 - X : X)]];
    else if (inside(X - 1, Y) || inside(X + 1, Y) || inside(X, Y - 1) || inside(X, Y + 1)) at[y * w + x] = outline;
  }

  const palette = [...new Set(at)];
  return { w, h: w, palette, cells: Int16Array.from(at, (hex) => palette.indexOf(hex)), bgStyle: style };
}
