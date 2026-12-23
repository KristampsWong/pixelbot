// 画面用的颜色：关卡数据里的颜色偏灰，显示前调鲜一点；引擎和生成器只认颜色编号，不受影响。

function toHsl(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16), r = (n >> 16) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min, l = (max + min) / 2;
  if (!d) return [0, 0, l];
  const h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h, d / (1 - Math.abs(2 * l - 1)), l];
}
function toHex(h: number, s: number, l: number): string {
  const f = (k: number) => {
    const t = (k + h * 2) % 12;
    return Math.round(255 * (l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(t - 3, 9 - t, 1)))).toString(16).padStart(2, '0');
  };
  return `#${f(0)}${f(8)}${f(4)}`;
}

/** 调鲜：本来就有颜色的提高饱和度；灰、黑、白几乎不动，免得变成别的颜色 */
function vivid(hex: string, amount: number): string {
  const [h, s, l] = toHsl(hex);
  const chroma = s * (1 - Math.abs(2 * l - 1)); // 很浅、很深的颜色 HSL 饱和度虚高，用彩度判断是不是灰
  const k = Math.min(1, Math.max(0, (chroma - 0.05) / 0.2)) * amount;
  return toHex(h, s + (1 - s) * 0.45 * k, l + (0.5 - Math.abs(l - 0.5)) * 0.06 * k);
}

function oklab(hex: string): number[] {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [n >> 16, (n >> 8) & 255, n & 255].map((v) => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; });
  const l = Math.cbrt(0.4122 * r + 0.5363 * g + 0.0515 * b), m = Math.cbrt(0.2119 * r + 0.6807 * g + 0.1074 * b), k = Math.cbrt(0.0883 * r + 0.2817 * g + 0.63 * b);
  return [0.2105 * l + 0.7936 * m - 0.0041 * k, 1.978 * l - 2.4286 * m + 0.4506 * k, 0.0259 * l + 0.7828 * m - 0.8087 * k];
}
/** 最像的两种颜色差多少 */
function closest(palette: string[]): number {
  const labs = palette.map(oklab);
  let min = Infinity;
  labs.forEach((a, i) => { for (let j = 0; j < i; j++) min = Math.min(min, Math.hypot(...a.map((v, k) => v - labs[j][k]))); });
  return min;
}
/** 整关一起调鲜；要是有两种颜色因此变得更难分，就少调一点 */
export function vividPalette(palette: string[]): string[] {
  const floor = closest(palette) * 0.97;
  for (const amount of [1, 0.8, 0.6, 0.4, 0.2]) {
    const out = palette.map((hex) => vivid(hex, amount));
    if (closest(out) >= Math.min(floor, 0.1)) return out;
  }
  return palette;
}

/** 牌的侧面：和牌面是同一种颜色，只暗一点（三个通道一起压暗，色相不变、不会变艳），看着仍是一整块 */
export function deep(hex: string, by = 0.87): string {
  const n = parseInt(hex.slice(1), 16), rgb = [n >> 16, (n >> 8) & 255, n & 255], max = Math.max(...rgb);
  return `#${rgb.map((v) => Math.round(Math.max(0, max - (max - v) * 1.06) * by).toString(16).padStart(2, '0')).join('')}`;
}
