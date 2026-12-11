// ─── 模型的包围盒：构建阶段量好，运行时排队伍直接用 ────────────────────────────
//
// scripts/build-model-bounds.ts 把每个模型量一遍，写成 data/modelBounds.json。有了它，大小对比页不用等模型
// 构建好：一开始就知道每只站在哪儿、画面要多高。量的方法和后台线程是同一段代码（measureModel.ts），模型真构建
// 出来的时候两边对得上。
//
// 这里只做数，不依赖渲染器。

import type { ModelExtent } from './modelSource'

/** 待机全程的包围盒；吼叫动作的有就带上（没有吼叫动作、改用特殊攻击的不量） */
export interface ModelBounds {
  idle: ModelExtent
  roar: ModelExtent | null
}

const round = (v: number) => Math.round(v * 1000) / 1000

/** 写进文件的样子：一个范围六个数，精确到毫米；吼叫的跟在后面 */
export function encodeBounds(bounds: ModelBounds): number[] {
  const flat = (e: ModelExtent) => [...e.min, ...e.max].map(round)
  return bounds.roar ? [...flat(bounds.idle), ...flat(bounds.roar)] : flat(bounds.idle)
}

export function decodeBounds(raw: number[]): ModelBounds {
  const box = (at: number): ModelExtent => ({
    min: [raw[at], raw[at + 1], raw[at + 2]],
    max: [raw[at + 3], raw[at + 4], raw[at + 5]],
  })
  return { idle: box(0), roar: raw.length >= 12 ? box(6) : null }
}

/** 两个范围的并；`b` 没有时就是 `a` */
export function unionExtent(a: ModelExtent, b: ModelExtent | null): ModelExtent {
  const min: [number, number, number] = [...a.min]
  const max: [number, number, number] = [...a.max]
  if (b) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], b.min[i])
      max[i] = Math.max(max[i], b.max[i])
    }
  }
  return { min, max }
}

/** 排队伍、量它用的范围：待机和吼叫两个并起来，再整个放大 `scale` 倍 */
export function scaleExtent(
  idle: ModelExtent,
  roar: ModelExtent | null,
  scale = 1,
): { extent: ModelExtent; scale: number } {
  const whole = unionExtent(idle, roar)
  if (scale === 1) return { extent: whole, scale }
  return {
    extent: {
      min: whole.min.map((v) => v * scale) as ModelExtent['min'],
      max: whole.max.map((v) => v * scale) as ModelExtent['max'],
    },
    scale,
  }
}
