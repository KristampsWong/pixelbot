import { composeLevel, hexToRgb, labDist, labToRgb, rgbToHex, rgbToLab } from './pixelize.mjs';
import type { Art, BgStyle, Composed } from './pixelize.mjs';

const SWATCHES = ['#284961', '#76c9bc', '#f7ead2', '#e8ab28', '#8d4e27', '#c43656', '#f696a9', '#65406c', '#30714f', '#a6c957'];
const PALETTES = [0, 15, 30, 60, 270, 300, 315].map((angle) => {
  const radians = angle * Math.PI / 180;
  const cos = Math.cos(radians), sin = Math.sin(radians);
  return SWATCHES.map((hex) => {
    const [l, a, b] = rgbToLab(hexToRgb(hex));
    return rgbToHex(labToRgb([l, a * cos - b * sin, a * sin + b * cos]));
  });
});

const STRAWBERRY = [
  '22222222222222222222222222',
  '22222222222222222222222222',
  '22222222222222222222222222',
  '22222222222222222222622222',
  '22222322222222222226362222',
  '22223332222222222222622222',
  '22222322282222222222222222',
  '22222229889292222222222222',
  '22222299989982222289222222',
  '22222227888777229889292222',
  '22222275555555722888777111',
  '11111756555565577555555711',
  '11111755565555575655565711',
  '11111756555565575556555711',
  '11111175556555717555567111',
  '11114447555557444755571111',
  '11114333755573333377741911',
  '11193333377733333333339981',
  '11983333333333333333338811',
  '18881433443344334433411811',
  '00881433443344334433411811',
  '00081444444444444444410000',
  '00001133443344334433110000',
  '00000033333333333333000000',
  '00000004444444444440000000',
  '00000000000000000000000000',
];

export function minimumColorDistance(palette: string[]): number {
  const coordinates = palette.map((hex) => rgbToLab(hexToRgb(hex)));
  let closest = Infinity;
  for (let i = 0; i < coordinates.length; i++) {
    for (let j = i + 1; j < coordinates.length; j++) closest = Math.min(closest, labDist(coordinates[i], coordinates[j]));
  }
  return closest;
}

function frameScene(inner: Composed, w: number, variant: number): Composed {
  const offset = Math.floor((w - inner.w) / 2);
  const outer = 2 + (variant % 3);
  const banks = [[0, 8], [1, 9], [4, 7]];
  const bands = [[0, 1], [8, 9], [3, 4]];
  const interiorCounts = inner.palette.map(() => 0);
  for (const color of inner.cells) interiorCounts[color]++;
  // Reuse four interior colors along the rim. A card can clear the outside
  // of a ribbon and still be waiting for pockets of the same color inside.
  const ribbons = interiorCounts
    .map((count, color) => ({ count, color }))
    .filter(({ count }) => count > 0)
    .sort((a, b) => Math.abs(a.count - 38) - Math.abs(b.count - 38))
    .slice(0, 4)
    .map(({ color }) => color);
  const cells = new Int16Array(w * w);
  for (let y = 0; y < w; y++) for (let x = 0; x < w; x++) {
    if (x >= offset && x < offset + inner.w && y >= offset && y < offset + inner.h) {
      cells[y * w + x] = inner.cells[(y - offset) * inner.w + x - offset];
      continue;
    }
    const depth = Math.min(x, w - 1 - x, w - 1 - y);
    const edge = depth === x ? 0 : depth === w - 1 - x ? 1 : 2;
    const along = edge === 2 ? x : y;
    if (variant < 4) {
      const lane = Math.floor((along + variant * 2 + edge * 3) / (5 + variant % 3)) % 2;
      const band = depth < outer ? 0 : depth < outer + 2 ? 1 : 2;
      cells[y * w + x] = bands[band][lane];
    } else if (ribbons.length === 4) {
      cells[y * w + x] = ribbons[(Math.min(depth, 3) + variant) % 4];
    } else {
      const step = Math.floor((along + (edge === 1 ? 4 : 0)) / 6) % 2;
      const band = depth < outer ? (edge === 2 ? 0 : edge) : depth < outer + 2 + step ? 2 : 1;
      cells[y * w + x] = banks[band][step];
    }
  }
  const used = [...new Set(cells)].sort((a, b) => a - b);
  const remap = new Map(used.map((color, i) => [color, i]));
  return { w, h: w, palette: used.map((color) => inner.palette[color]), cells: Int16Array.from(cells, (color) => remap.get(color)!), bgStyle: inner.bgStyle };
}

export function strawberryBasket(): Composed {
  const cells = Int16Array.from([...STRAWBERRY.join('')], Number);
  return frameScene({ w: 26, h: 26, palette: SWATCHES, cells, bgStyle: 'bands' }, 36, 1);
}

interface SceneOptions {
  board: number;
  style: BgStyle;
  mirror: boolean;
  seed: number;
  id: number;
}

export function composeScene(art: Art, { board, style, mirror, seed, id }: SceneOptions): Composed {
  const palette = PALETTES[id % PALETTES.length];
  const variant = seed % 12;
  const inner = board - 8;
  const ground = composeLevel({ size: 1, grid: Int16Array.of(-1), palette: [] }, { w: inner, h: inner, style, seed, nBg: 4 });
  const artColors = art.palette.length;
  const source = [...art.palette, ...ground.palette];
  const cells = Int16Array.from(ground.cells, (color) => artColors + color);

  const draw = (span: number, ox: number, oy: number, flip: boolean) => {
    for (let y = 0; y < span; y++) for (let x = 0; x < span; x++) {
      const srcX = Math.floor(x * art.size / span);
      const srcY = Math.floor(y * art.size / span);
      const color = art.grid[srcY * art.size + (flip ? art.size - 1 - srcX : srcX)];
      if (color >= 0) cells[(oy + y) * inner + ox + x] = color;
    }
  };
  if (id % 3 === 0) {
    const span = inner - 4;
    draw(span, 2, 2, mirror);
  } else {
    const small = Math.round(inner * 0.44);
    const main = Math.round(inner * 0.73);
    draw(small, id % 3 === 1 ? inner - small : 0, id % 3 === 1 ? 2 : inner - small - 1, !mirror);
    draw(main, id % 3 === 1 ? 0 : inner - main, id % 3 === 1 ? inner - main : 0, mirror);
  }

  const frequencies = Array<number>(source.length).fill(0);
  for (const color of cells) frequencies[color]++;
  const byUse = [...new Set(cells)].sort((a, b) => frequencies[b] - frequencies[a]);
  const remap = new Map<number, number>();
  const available = palette.map((hex, index) => ({ index, lab: rgbToLab(hexToRgb(hex)) }));
  for (const color of byUse) {
    const lab = rgbToLab(hexToRgb(source[color]));
    available.sort((a, b) => labDist(a.lab, lab) - labDist(b.lab, lab));
    remap.set(color, available.shift()!.index);
  }
  return frameScene({ w: inner, h: inner, palette, cells: Int16Array.from(cells, (color) => remap.get(color)!), bgStyle: style }, board, variant);
}
