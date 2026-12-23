// 共享接口约定：关卡数据格式。规则引擎、求解器、生成器、游戏界面都依赖这个文件。
// 注意：src/core 下的代码要能被 Node 直接运行（类型擦除），所以：
//   - 只用可擦除的 TS 语法（不要 enum、namespace、构造函数参数属性）
//   - 相对导入必须写 .ts 后缀，例如 import { x } from './level.ts'
//   - 不能依赖 DOM / three.js

export type Hex = string; // '#rrggbb'

/** 一张牌：颜色 + 数量（要拆多少块这种颜色的方块） */
export interface Tile {
  color: number; // palette 下标
  count: number;
  /**
   * 绑定（可选）：同一个 link 编号的 2~3 张牌用链子连着，可以在相邻两列，也可以在同一列上下相连。
   * 每一列里，这一组的牌都从最前面开始连续排着时才能点；点其中一张，整组一起进槽位（要有同样多的空槽位，从左到右、从前到后放）。
   */
  link?: number;
  /** 隐藏（可选，只影响显示）：排在后面时看不到颜色和数量，排到最前面才揭开 */
  hidden?: boolean;
  /** 锁（可选）：这一项不是牌，是一把锁（color、count 都是 0），挡住后面的牌。值 = level.keys 的下标；拿到那把钥匙后锁消失 */
  lock?: number;
}

/** 钥匙：占画板上几个格子（cells 字符串里写 '#'），挡路。任何一格旁边能走到时就算拿到，格子变空，同编号的锁消失 */
export interface Key {
  cells: number[];
  hex: Hex; // 钥匙和锁的颜色（和方块颜色无关）
}

/** 木箱：盖住画板上一块长方形，下面的方块看不到、拆不了、也过不去。从开局起一共拆掉 need 块 color 颜色后打开 */
export interface Crate {
  x: number; y: number; w: number; h: number;
  color: number; // palette 下标
  need: number;
}

/** 一关的数据（public/levels.json 里 levels 数组的一项） */
export interface LevelData {
  id: number; // 1..500，玩的顺序
  name: string; // 素材名，例如 'whale'
  w: number;
  h: number;
  palette: Hex[];
  /**
   * 行优先，长度 w*h。第 0 行 = 画板最上面（离玩家最远），第 h-1 行 = 底边（机器人从上、下、左、右四边都能进场）。
   * 每格一个字符：'0'..'9','a'..'z' = palette 下标（36 进制），'.' = 一开始就是空的，'#' = 墙（拆不掉、不用拆、挡路）。
   * 用 level.ts 里的 decodeCells / encodeCells 转换。
   */
  cells: string;
  keys?: Key[];
  crates?: Crate[];
  /** 牌区的列（5 列），每列从前到后排列：columns[c][0] 是最前面、可以点的那张 */
  columns: Tile[][];
  /**
   * true：绑定牌进槽位后也绑在一起，整组都拆完才一起腾出槽位（先拆完的继续占位）。
   * 不写 = 旧规则，各拆各的。旧的 500 关是按旧规则验证有解的，重新生成之前不能直接换规则。
   */
  linkHold?: boolean;
  slots: number; // 槽位数，默认 5
  difficulty: number; // 0..1，生成器算出的难度分
  tags?: string[]; // 例如 'tutorial' | 'rest' | 'boss'
}

export interface LevelsFile {
  version: 1;
  generatedAt: string;
  levels: LevelData[];
}
