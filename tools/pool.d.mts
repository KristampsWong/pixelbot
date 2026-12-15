// 类型声明：tools/pool.mjs（给 tools/*.ts 用）
import type { Px } from './pixelize.mjs';

export interface EmojiInfo {
  name: string;
  unified: string;
  image: string;
  short_name: string;
  short_names: string[];
  category: string;
  subcategory: string;
  sort_order: number;
  has_img_twitter: boolean;
}
export interface PoolEntry { e: EmojiInfo; file: string; sig: Px[]; colors: number; opaque: number }
export interface PoolStats {
  totalEmoji: number; candidates: number; passed: number; rejected: { coverage: number; colors: number };
  dupes: number; unique: number; byCat: Record<string, number>; colorHist: Record<string, number>;
}

export const ROOT: string;
export const EMOJI_DIR: string;
export const emoji: EmojiInfo[];
export const byName: Map<string, EmojiInfo>;
export function emojiFile(e: EmojiInfo): string;
export function sigDist(a: Px[], b: Px[]): number;
export function loadPool(opts?: { dupeDist?: number }): { unique: PoolEntry[]; stats: PoolStats };
