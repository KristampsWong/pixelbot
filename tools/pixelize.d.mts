// 类型声明：tools/pixelize.mjs（给 tools/*.ts 用）
export type Rgb = [number, number, number];
export type Lab = [number, number, number];
export interface Px { alpha: number; rgb: number[]; lab: number[] }
export interface Art { size: number; palette: string[]; grid: Int16Array }
export type BgStyle = 'solid' | 'ground' | 'bands' | 'stripes' | 'checker' | 'clouds' | 'patches' | 'rings';
export interface Composed { w: number; h: number; palette: string[]; cells: Int16Array; bgStyle: BgStyle }
export interface QuantizeOpts { maxColors?: number; mergeDist?: number; minShare?: number; seed?: number }

export function hexToRgb(hex: string): Rgb;
export function rgbToHex(rgb: ArrayLike<number>): string;
export function rgbToLab(rgb: ArrayLike<number>): Lab;
export function labToRgb(lab: ArrayLike<number>): Rgb;
export function labDist(p: ArrayLike<number>, q: ArrayLike<number>): number;
export function rng(seed: number): () => number;
export function hashStr(str: string): number;
export function loadPng(file: string): { width: number; height: number; data: Uint8Array };
export function downsample(png: { width: number; height: number; data: Uint8Array }, size: number): Px[];
export function quantize(pixels: Px[], opts?: QuantizeOpts): { labels: Int16Array; centers: number[][] };
export function cleanup(labels: Int16Array, size: number): Int16Array;
export function pixelizeEmoji(file: string, size: number, opts?: QuantizeOpts): Art;
export const BG_STYLES: BgStyle[];
export function composeLevel(art: Art, opts: { w: number; h: number; style?: BgStyle; mirror?: boolean; seed?: number; nBg?: number }): Composed;
export function bgColorCount(style: BgStyle, nBg?: number): number;
export function burial(level: { w: number; h: number; cells: ArrayLike<number>; palette: string[] }): Int16Array;
export function splitTiles(count: number, maxTile: number): number[];
export function analyze(level: { w: number; h: number; cells: Int16Array; palette: string[] }, maxTile?: number): {
  colors: { hex: string; count: number; blockers: number; tiles: number[] }[];
  tileCount: number;
};
