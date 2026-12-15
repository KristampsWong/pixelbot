// emoji 素材池：筛选（类别 / 覆盖率 / 颜色数）+ 去重（8×8 缩略签名）。make-samples 和 gen-levels 共用。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pixelizeEmoji, downsample, loadPng, labDist, hashStr } from './pixelize.mjs';

const require = createRequire(import.meta.url);
export const ROOT = path.resolve(import.meta.dirname, '..');
export const EMOJI_DIR = path.join(ROOT, 'node_modules/emoji-datasource-twitter/img/twitter/64');
export const emoji = require('emoji-datasource-twitter/emoji.json');

export const byName = new Map();
for (const e of emoji) for (const n of e.short_names) byName.set(n, e);

export const emojiFile = (e) => path.join(EMOJI_DIR, e.image);

const EXCLUDE_CAT = new Set(['Flags', 'People & Body', 'Component']);
const EXCLUDE_SUB = new Set(['alphanum', 'keycap', 'arrow', 'av-symbol', 'punctuation', 'math', 'gender', 'currency', 'transport-sign',
  'warning', 'religion', 'zodiac', 'other-symbol']);

/** 两个 8×8 签名的差异（0 = 一样，越大越不像） */
export function sigDist(a, b) {
  let s = 0;
  for (let i = 0; i < a.length; i++) {
    const oa = a[i].alpha >= 0.5, ob = b[i].alpha >= 0.5;
    s += oa !== ob ? 0.4 : oa ? Math.min(0.4, labDist(a[i].lab, b[i].lab)) : 0;
  }
  return s / a.length;
}

/**
 * 筛选 + 去重后的素材池。
 * 返回 { unique: [{ e, file, sig, colors, opaque }], stats }
 *   colors = 26 格、maxColors=7 像素化后的颜色数；opaque = 不透明像素占比
 */
export function loadPool({ dupeDist = 0.06 } = {}) {
  const candidates = emoji.filter((e) => e.has_img_twitter && !EXCLUDE_CAT.has(e.category) && !EXCLUDE_SUB.has(e.subcategory)
    && fs.existsSync(emojiFile(e)));
  const passed = [];
  const rejected = { coverage: 0, colors: 0 };
  for (const e of candidates) {
    const file = emojiFile(e);
    const art = pixelizeEmoji(file, 26, { seed: hashStr(e.short_name) });
    const opaque = art.grid.filter((v) => v >= 0).length / art.grid.length;
    if (opaque < 0.18 || opaque > 0.97) { rejected.coverage++; continue; }
    if (art.palette.length < 2) { rejected.colors++; continue; }
    // 8×8 缩略签名，用于找"长得太像"的图（例如一堆黄色笑脸）
    const sig = downsample(loadPng(file), 8);
    passed.push({ e, file, sig, colors: art.palette.length, opaque });
  }
  const unique = [];
  let dupes = 0;
  for (const p of passed) {
    if (unique.some((u) => sigDist(u.sig, p.sig) < dupeDist)) { dupes++; continue; }
    unique.push(p);
  }
  const byCat = {};
  for (const u of unique) byCat[u.e.category] = (byCat[u.e.category] || 0) + 1;
  const colorHist = {};
  for (const u of unique) colorHist[u.colors] = (colorHist[u.colors] || 0) + 1;
  const stats = { totalEmoji: emoji.length, candidates: candidates.length, passed: passed.length, rejected, dupes, unique: unique.length, byCat, colorHist };
  return { unique, stats };
}
