// ─── 量一个构建好的模型：待机全程的包围盒，和吼叫的动作 ────────────────────────
//
// 后台线程（buildWorker.ts）和构建阶段的脚本（scripts/build-model-bounds.ts）用的都是这一段，量出来的数才一样。
//
// "哪个动作是吼叫""默认动作是哪个""有没有被地面切掉"是模型数据本身的事实，从 `modelFacts` 问，不用造骨骼；
// 造 pose rig 只为量包围盒这件事。

import { clipExtent, createPoseRig } from '../renderer/modelRuntime'
import type * as THREE from 'three'
import type { BuiltModel } from '../types/model'
import { readModelFacts, ROAR_STATE, SPECIAL_STATE } from '../modelFacts'
import type { LineupModelData, ModelExtent } from './modelSource'

/**
 * 待机与吼叫两个动作全程的包围盒：吼叫的序号取自基础层里叫 `ROAR_STATE` 的状态，没有的话用特殊攻击的那个，
 * 它的包围盒不量（排位置只看待机的就够了）。
 *
 * 地面切（`MT/GroundEffect1st`）已经在量的时候按子网格算过了（`measureBounds`）：切掉的顶点不撑大范围，
 * 这里拿到的就是看得见的范围，不用再按模型整体钳一次。
 */
export function measureModel(built: BuiltModel): LineupModelData {
  const facts = readModelFacts(built.model)
  const rig = createPoseRig(built)
  const roar = facts.clipOfState(ROAR_STATE)
  const special = roar >= 0 ? -1 : facts.clipOfState(SPECIAL_STATE)
  return {
    built,
    idle: extentOf(clipExtent(rig.anim, facts.defaultClip)),
    roar:
      roar >= 0
        ? { clip: roar, extent: extentOf(clipExtent(rig.anim, roar)) }
        : special >= 0
          ? { clip: special, extent: null }
          : null,
  }
}

function extentOf(box: THREE.Box3): ModelExtent {
  return {
    min: [box.min.x, box.min.y, box.min.z],
    max: [box.max.x, box.max.y, box.max.z],
  }
}
