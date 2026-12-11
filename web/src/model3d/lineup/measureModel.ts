// ─── 量一个构建好的模型：待机全程的包围盒，和吼叫的动作 ────────────────────────
//
// 后台线程（buildWorker.ts）和构建阶段的脚本（scripts/build-model-bounds.ts）用的都是这一段，量出来的数才一样。

import { clipExtent, createPoseRig, GROUND_CUT_SHADER } from '../renderer/modelRuntime'
import type * as THREE from 'three'
import type { BuiltModel } from '../types'
import type { LineupModelData, ModelExtent } from './modelSource'

/**
 * 基础层里游戏给宝可梦的叫声用的状态。dex 用到的 1532 个非异色模型里 1258 个有它（时长 1.3–3.7 秒），其余
 * 只有待机和两个攻击动作（2026-12-10 扫描全部模型的结果）。
 */
const ROAR_STATE = 'ba02_roar01'
/** 没有叫声的那些改用特殊攻击的动作：上面那 274 个都有它（时长 1.7–4 秒，不循环） */
const SPECIAL_STATE = 'ba21_tokusyu01'

/**
 * 待机与吼叫两个动作全程的包围盒：吼叫的序号取自基础层里叫 `ROAR_STATE` 的状态，没有的话用特殊攻击的那个，
 * 它的包围盒不量（排位置只看待机的就够了）。着色器把原点以下切掉的那一些（MT/GroundEffect1st），切掉的部分
 * 看不见，不算在里面
 */
export function measureModel(name: string, built: BuiltModel): LineupModelData {
  const { anim } = createPoseRig(built)
  const defaultClip = anim.getDefaultClipIndex()
  const base = anim.model.layers.find((layer) => layer.index === 0)
  const pick = (state: string): number => base?.states.find((s) => s.name === state)?.clip ?? -1
  const roar = pick(ROAR_STATE)
  const special = roar >= 0 ? -1 : pick(SPECIAL_STATE)
  const cut = anim.model.materials.some((m) => m.shaderName === GROUND_CUT_SHADER)
  return {
    name,
    built,
    idle: extentOf(clipExtent(anim, defaultClip), cut),
    roar:
      roar >= 0
        ? { clip: roar, extent: extentOf(clipExtent(anim, roar), cut) }
        : special >= 0
          ? { clip: special, extent: null }
          : null,
    defaultClip,
  }
}

function extentOf(box: THREE.Box3, cut: boolean): ModelExtent {
  return {
    min: [box.min.x, cut ? Math.max(box.min.y, 0) : box.min.y, box.min.z],
    max: [box.max.x, box.max.y, box.max.z],
  }
}
