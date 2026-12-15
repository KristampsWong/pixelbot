// 生成样图预览数据：node tools/make-samples.mjs
// 输出 public/samples/levels.json 和 public/samples/src/*.png（原始 emoji，用于对比）
import fs from 'node:fs';
import path from 'node:path';
import { pixelizeEmoji, composeLevel, analyze, BG_STYLES, rng, hashStr } from './pixelize.mjs';
import { ROOT, EMOJI_DIR, byName, loadPool } from './pool.mjs';

const OUT = path.join(ROOT, 'public/samples');

fs.mkdirSync(path.join(OUT, 'src'), { recursive: true });
const srcOf = (e) => {
  fs.copyFileSync(path.join(EMOJI_DIR, e.image), path.join(OUT, 'src', e.image));
  return `samples/src/${e.image}`;
};
const pack = (level) => ({ w: level.w, h: level.h, palette: level.palette, cells: Array.from(level.cells), bgStyle: level.bgStyle });

// ------------------------------------------------------------ 1. 60 张样图（32×32 画板）
const SAMPLE_NAMES = ['apple', 'watermelon', 'strawberry', 'cherries', 'pineapple', 'mushroom', 'cactus', 'palm_tree', 'sunflower',
  'tulip', 'whale', 'tropical_fish', 'octopus', 'turtle', 'frog', 'penguin', 'owl', 'fox_face', 'unicorn_face', 'panda_face',
  'dog', 'cat', 'rocket', 'airplane', 'bus', 'sailboat', 'house', 'tent', 'guitar', 'crown', 'umbrella', 'rainbow', 'snowman',
  'pizza', 'hamburger', 'icecream', 'birthday', 'gift', 'balloon', 'alarm_clock', 'bulb', 'ghost', 'heart', 'car', 'tiger',
  'rabbit', 'hibiscus', 'maple_leaf', 'snail', 'butterfly', 'lollipop', 'carrot', 'eggplant', 'avocado', 'doughnut', 't-rex',
  'dragon_face', 'rooster', 'chicken', 'elephant'];

const samples = SAMPLE_NAMES.map((name) => {
  const e = byName.get(name);
  const seed = hashStr(name);
  const rand = rng(seed);
  const art = pixelizeEmoji(path.join(EMOJI_DIR, e.image), 26, { seed });
  const style = BG_STYLES[Math.floor(rand() * BG_STYLES.length)];
  const level = composeLevel(art, { w: 32, h: 32, style, mirror: rand() < 0.3, seed });
  return { name, title: e.name.toLowerCase(), src: srcOf(e), level: pack(level), stats: analyze(level, 40) };
});

// ------------------------------------------------------------ 2. 同一张图的变体（背景 × 尺寸 × 镜像）
const VARIANT_NAMES = ['whale', 'rocket', 'owl'];
const variants = VARIANT_NAMES.map((name) => {
  const e = byName.get(name);
  const seed = hashStr(name);
  const items = [];
  const sizes = [[16, 14], [24, 20], [32, 26]];
  BG_STYLES.forEach((style, k) => {
    const [board, artSize] = sizes[k % 3];
    const art = pixelizeEmoji(path.join(EMOJI_DIR, e.image), artSize, { seed });
    const level = composeLevel(art, { w: board, h: board, style, mirror: k % 2 === 1, seed: seed + k * 7919 });
    items.push({ label: `${board}×${board} · ${style}${k % 2 ? ' · 镜像' : ''}`, level: pack(level), stats: analyze(level, board <= 16 ? 20 : board <= 24 ? 30 : 40) });
  });
  return { name, src: srcOf(e), items };
});

// ------------------------------------------------------------ 3. 素材池统计：全部 emoji 自动筛选 + 去重（逻辑在 pool.mjs）
const pool = loadPool().stats;

fs.writeFileSync(path.join(OUT, 'levels.json'), JSON.stringify({ generatedAt: new Date().toISOString(), samples, variants, pool }));
console.log(`样图 ${samples.length} 张，变体 ${variants.length}×${BG_STYLES.length}`);
console.log('素材池', JSON.stringify(pool, null, 1));
