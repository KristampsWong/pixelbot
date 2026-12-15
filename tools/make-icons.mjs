// 生成主屏幕图标（原创像素机器人）：public/icons/icon-{180,192,512}.png
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';

const ROOT = path.resolve(import.meta.dirname, '..');
// 16×16 像素图：. 背景，o 橙色身体，d 深色，w 白色眼睛，g 灰色，b 蓝色方块
const ART = [
  '................',
  '.......d........',
  '.......d........',
  '......ooo.......',
  '...oooooooooo...',
  '...oddddddddo...',
  '...odwwddwwdo...',
  '...odwwddwwdo...',
  '...oddddddddo...',
  '...oooooooooo...',
  '....gooooooog...',
  '..bbgooooooog...',
  '..bb.oooooo.....',
  '.....oo..oo.....',
  '.....dd..dd.....',
  '................',
];
const COLORS = { '.': [244, 220, 184], o: [239, 125, 78], d: [74, 47, 27], w: [255, 248, 238], g: [154, 164, 176], b: [94, 200, 232] };

for (const size of [180, 192, 512]) {
  const png = new PNG({ width: size, height: size });
  const cell = size / 16;
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const ch = ART[Math.min(15, Math.floor(y / cell))][Math.min(15, Math.floor(x / cell))];
    const [r, g, b] = COLORS[ch];
    const i = (y * size + x) * 4;
    png.data[i] = r; png.data[i + 1] = g; png.data[i + 2] = b; png.data[i + 3] = 255;
  }
  fs.writeFileSync(path.join(ROOT, `public/icons/icon-${size}.png`), PNG.sync.write(png));
}
console.log('icons written');
