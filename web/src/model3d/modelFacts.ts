// ─── 模型的事实：动作表、默认动作、表情通道、地面剪切 ────────────────────────────
//
// 这些都是模型数据（`ModelData`）本身的事实，和"现在摆在哪一帧"无关。构建脚本、后台线程、查看器、
// 页面问的是同一个问题，所以答案只写在这里：只读数据，不依赖 three，造不造骨骼都不用先摆好模型。
//
// 从前这些查询挂在 `ModelAnimationController` 上，于是量一个模型的包围盒要先造一整套骨骼和 mixer
// （见 lineup/measureModel.ts），后台线程里白建一遍。

import type { AnimationItemInfo, ExpressionChannelInfo, MaterialData, ModelData } from './types/model'

/** The only shader that discards everything below the model's origin */
export const GROUND_CUT_SHADER = 'MT/GroundEffect1st'

/**
 * Whether this material's fragments below the model's origin are discarded (`MT/GroundEffect1st`). It is a
 * per-material fact, not a per-model one: Mega Gengar's body and eyes all use it, while a model that carries a
 * ground decal uses it for that one decal only — the body of such a model keeps whatever it has below the origin.
 */
export function cutsAtGround(material: Pick<MaterialData, 'shaderName'> | null | undefined): boolean {
  return material?.shaderName === GROUND_CUT_SHADER
}

/**
 * 游戏给宝可梦叫声用的状态，`clipOfState` 按它找吼叫动作。dex 用到的 1532 个非异色模型里 1258 个有它
 * （时长 1.3–3.7 秒），其余只有待机和两个攻击动作（2026-12-10 扫描全部模型的结果）。
 */
export const ROAR_STATE = 'ba02_roar01'
/** 没有叫声的那些改用特殊攻击的动作：上面那 274 个都有它（时长 1.7–4 秒，不循环） */
export const SPECIAL_STATE = 'ba21_tokusyu01'

export interface ModelFacts {
  /** 视图里列出的动作，顺序就是下拉框的顺序（基础层的先，其余按原顺序，表情动作不算） */
  clips: AnimationItemInfo[]
  /** 默认动作：基础层里默认状态的那个，没有时是第一个循环动作，再没有就 -1 */
  defaultClip: number
  /** 表情通道：层名、动作序号、`steps` 秒的采样时刻 */
  expressions: ExpressionChannelInfo[]
  /** 每个材质会不会把原点以下切掉（`cutsAtGround`），按材质序号；量包围盒时逐子网格用 */
  cutMaterials: readonly boolean[]
  /** 模型里有材质会切（`cutMaterials` 里有一个真的）；只想知道"这只模型有没有地面切"时用它 */
  cutAtGround: boolean
  /** 基础层里叫 `state` 的那个状态对应第几个动作；没有时 -1 */
  clipOfState(state: string): number
}

/** Reads what a model's own data says about its clips; nothing here needs three or a pose */
export function readModelFacts(model: ModelData): ModelFacts {
  const base = model.layers.find((layer) => layer.index === 0)
  /** 表情动作：它们不在动作下拉框里，按表情通道给出 */
  const expressionClips = new Set<number>()
  const order: number[] = []
  for (const layer of model.layers) {
    if (layer.index === 0) {
      for (const state of layer.states) {
        if (state.clip >= 0 && !order.includes(state.clip)) order.push(state.clip)
      }
    } else {
      for (const state of layer.states) if (state.clip >= 0) expressionClips.add(state.clip)
    }
  }
  model.animations.forEach((_a, i) => {
    if (!order.includes(i) && !expressionClips.has(i)) order.push(i)
  })

  const clips: AnimationItemInfo[] = []
  for (const i of order) {
    const a = model.animations[i]
    if (!a) continue
    // 与 buildThreeClip 给动作起的名字一致
    clips.push({ index: i, name: a.state || a.name, duration: a.duration, loop: a.loop })
  }

  const defaultState = base?.states.find((s) => s.name === base.default)?.clip ?? -1
  const defaultClip = defaultState >= 0 ? defaultState : model.animations.findIndex((a) => a.loop)

  const expressions: ExpressionChannelInfo[] = []
  for (const layer of model.layers) {
    // 一直开着的那一层不是表情；权重还留着的也不是
    if (layer.index === 0 || layer.weight > 0) continue
    for (const state of layer.states) {
      if (state.clip < 0) continue
      const source = model.animations[state.clip]
      if (!source) continue
      // The game reads these clips as lookup tables: pattern i shows the pose at (i - 1) / 3 s
      const count = Math.round(source.duration * 3)
      const steps: number[] = []
      for (let k = 0; k < count; k++) steps.push(k / 3)
      if (steps.length > 0) {
        expressions.push({
          layerIndex: layer.index,
          label: layer.name.replace(' Layer', ''),
          clipIndex: state.clip,
          steps,
        })
      }
    }
  }

  const cutMaterials = model.materials.map((m) => cutsAtGround(m))
  return {
    clips,
    defaultClip,
    expressions,
    cutMaterials,
    cutAtGround: cutMaterials.some(Boolean),
    clipOfState: (state) => base?.states.find((s) => s.name === state)?.clip ?? -1,
  }
}
