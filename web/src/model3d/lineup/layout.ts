// ─── 队伍排位：谁站在哪儿 ────────────────────────────────────────────────────
//
// 只算位置：从跳转时对准的那一只起，往两边一只接一只，中间落在整米上；两只之间留的空地看它们的相机差
// （见 track.ts 的 roomBetween）。量过的（构建阶段量好的，或者模型已经构建出来的）才排，没量过的那一只挡着，
// 它后面的都还没排。
//
// 这里只有数，不碰渲染器；row.ts 拿它排位，测试也直接拿它量。

import { type Beside, centreBeside, DEFAULT_HEIGHT, type ModelFrame } from './frame'

/** 在队伍里占的一段；画面要多高、让多少、按哪一批的标准，都问它的 ModelFrame */
export interface Slot {
  /** 中间的位置（队伍坐标） */
  centre: number
  left: number
  right: number
  /** 和挨着的那一只之间留的空地 */
  gap: number
}

/** 排好的那一段的首尾（序号），中间没有缺口 */
export interface Placed {
  first: number
  last: number
}

/** 排位只看这几样；Row 的 Stop 就是它 */
export interface Placeable {
  slot: Slot | null
  frame: ModelFrame | null
  failed: boolean
}

/** 量都量不了的那一只（构建失败，又没有构建阶段的数）不占位置：贴在前面那一只的边上 */
export const NOWHERE: Slot = { centre: 0, left: 0, right: 0, gap: 0 }

/** 按量出来的尺寸，中间放在 `centre` 上 */
function slotOf(frame: ModelFrame, centre: number): Slot {
  return {
    centre,
    left: centre - frame.half,
    right: centre + frame.half,
    gap: frame.gap,
  }
}

/** 排下一只时，`slot` 这一只朝着 `dir` 那一侧的边、它的空地、它这一侧的镜头需要 */
function besideOf(slot: Slot, frame: ModelFrame | null, dir: 1 | -1): Beside {
  return {
    edge: dir > 0 ? slot.right : slot.left,
    gap: slot.gap,
    height: frame?.height ?? DEFAULT_HEIGHT,
    push: frame?.push ?? 0,
  }
}

/**
 * 把量过大小的那些排进队伍：从第 `anchor` 只起往两边一只接一只，中间落在整米上，就地写到各自的 `slot`。
 * 返回排好的那一段（一只都排不了时为 null）。`aspect` 是画面的宽高比：装得下一只要多高的画面跟着它变
 */
export function layout(stops: Placeable[], anchor: number, aspect: number): Placed | null {
  const origin = stops[anchor]
  if (origin && !origin.slot) {
    if (origin.frame) origin.slot = slotOf(origin.frame, 0)
    else if (origin.failed) origin.slot = { ...NOWHERE }
  }
  if (!origin?.slot) return null
  for (const dir of [1, -1] as const) {
    let beside = besideOf(origin.slot, origin.frame, dir)
    for (let i = anchor + dir; i >= 0 && i < stops.length; i += dir) {
      const stop = stops[i]
      if (stop.slot) {
        // 失败的是块空地，后面的接着它前面的排
        if (!stop.failed) beside = besideOf(stop.slot, stop.frame, dir)
      } else if (stop.failed) {
        stop.slot = { ...NOWHERE, centre: beside.edge, left: beside.edge, right: beside.edge }
      } else if (stop.frame) {
        stop.slot = slotOf(stop.frame, centreBeside(beside, stop.frame, dir, aspect))
        beside = besideOf(stop.slot, stop.frame, dir)
      } else {
        // 没构建好的那一只挡着：后面的位置要接着它排
        break
      }
    }
  }
  let first = anchor
  let last = anchor
  while (stops[first - 1]?.slot) first--
  while (stops[last + 1]?.slot) last++
  return { first, last }
}
