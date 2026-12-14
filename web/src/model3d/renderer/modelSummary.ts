// ─── 模型摘要：把 BuiltModel 的 model 整成检查器（/dev/model 右栏）要显示的形状 ─────────────────
//
// 部位、节点树（角色标记）、蒙皮、动作（事件 / 驱动节点）、Animator 图层——全是纯数据整理，不依赖 three 也不
// 碰运行时；引擎挂上模型后调一次，结果放进 LoadedModelInfo。材质的摘要还在 modelViewerEngine 里（它要读
// 已经准备好的着色器变体）。

import type { AnimationItemInfo, BuiltModel } from '../types/model'
import type {
  ModelClipDriverInfo,
  ModelClipInfo,
  ModelLayerInfo,
  ModelNodeInfo,
  ModelNodeRole,
  ModelPartSummary,
  ModelSkinInfo,
} from '../types/viewer'
/**
 * 节点树摘要（骨架页用）：父级、层级、本地位置与缩放，以及这个节点在模型里扮演什么角色——
 * 挂网格（mesh）、蒙皮骨骼（bone）、ShaderProperty 驱动（uv）、显隐驱动（vis）、模型原点（origin）、
 * 透明簇（cluster）。角色只是"这个节点被谁用到"，一个节点可以同时是网格挂载点和驱动节点。
 */
export function summarizeNodes(model: BuiltModel['model']): ModelNodeInfo[] {
  const roles = new Map<number, Set<ModelNodeRole>>()
  const add = (i: number, role: ModelNodeRole): void => {
    if (i < 0 || i >= model.nodes.length) return
    const set = roles.get(i) ?? new Set<ModelNodeRole>()
    set.add(role)
    roles.set(i, set)
  }
  for (const mesh of model.meshes) add(mesh.node, 'mesh')
  for (const mesh of model.meshes) for (const bone of mesh.skin?.bones ?? []) add(bone, 'bone')
  for (const d of model.shaderDrivers) {
    add(d.node, 'uv')
    add(d.overrideNode, 'uv')
  }
  for (const d of model.visDrivers) add(d.node, 'vis')
  add(model.originNode, 'origin')
  for (const c of model.clusters) add(c.node, 'cluster')

  // 层级：从每个节点往上走到已知层级或根，再自上而下补出来（父子顺序不保证，环也不至于死循环）
  const depths = new Map<number, number>()
  for (let i = 0; i < model.nodes.length; i++) {
    if (depths.has(i)) continue
    const chain: number[] = []
    const seen = new Set<number>()
    let cur = i
    while (cur >= 0 && cur < model.nodes.length && !depths.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      chain.push(cur)
      const parent = model.nodes[cur].parent
      cur = parent === cur ? -1 : parent
    }
    let depth = cur >= 0 && depths.has(cur) ? (depths.get(cur) ?? 0) + 1 : 0
    for (let k = chain.length - 1; k >= 0; k--) depths.set(chain[k], depth++)
  }

  return model.nodes.map((n, index) => ({
    index,
    name: n.name,
    parent: n.parent,
    depth: depths.get(index) ?? 0,
    pos: [n.pos[0], n.pos[1], n.pos[2]],
    scl: [n.scl[0], n.scl[1], n.scl[2]],
    active: n.active,
    roles: [...(roles.get(index) ?? [])],
  }))
}

/** 每个蒙皮网格的骨骼摘要：骨骼数、根骨骼、顶点数 */
export function summarizeSkins(model: BuiltModel['model']): ModelSkinInfo[] {
  const out: ModelSkinInfo[] = []
  model.meshes.forEach((mesh, index) => {
    if (!mesh.skin) return
    out.push({
      mesh: index,
      meshName: mesh.name,
      rootBoneIndex: mesh.rootBone,
      rootBone: mesh.rootBone >= 0 ? (model.nodes[mesh.rootBone]?.name ?? '') : '',
      bones: mesh.skin.bones.length,
      vertices: mesh.vertexCount,
    })
  })
  return out
}

/**
 * 全部动作的摘要（动画页用）：时长、帧数、轨道数、是否能在查看器下拉里选（`playable`，即 `facts.clips` 里的那些）、
 * 脚本事件，以及这个动作的轨道动到了哪些"辅助节点"——ShaderProperty 的 UV 驱动（uv）或控制显隐的 CusAnimVis
 * 节点（vis）。表情看表片段和 loop 层的片段不是给人点的，`playable` 为 false。
 */
export function summarizeClips(
  model: BuiltModel['model'],
  playable: readonly AnimationItemInfo[],
  nodes: readonly ModelNodeInfo[],
): ModelClipInfo[] {
  const playableSet = new Set(playable.map((c) => c.index))
  return model.animations.map((a, index) => {
    const drivers: ModelClipDriverInfo[] = []
    const seen = new Set<number>()
    for (const t of a.tracks) {
      if (seen.has(t.node)) continue
      const node = nodes[t.node]
      if (!node) continue
      const role = node.roles.includes('uv') ? 'uv' : node.roles.includes('vis') ? 'vis' : null
      if (!role) continue
      seen.add(t.node)
      drivers.push({ node: t.node, name: node.name, role })
    }
    return {
      index,
      state: a.state,
      name: a.name,
      duration: a.duration,
      frames: a.frames,
      loop: a.loop,
      trackCount: a.tracks.length,
      playable: playableSet.has(index),
      events: a.events.map((e) => ({
        time: e.time,
        fn: e.fn,
        data: e.data,
        ...(e.int !== undefined ? { int: e.int } : {}),
      })),
      drivers,
    }
  })
}

/** Animator 图层摘要：权重、默认状态、状态表，以及哪一层是 AK_PartsSkel01 切换权重的 loop 层 */
export function summarizeLayers(model: BuiltModel['model']): ModelLayerInfo[] {
  return model.layers.map((l) => ({
    index: l.index,
    name: l.name,
    weight: l.weight,
    default: l.default,
    loop: l.index === model.loopLayerIndex,
    states: l.states.map((s) => ({ name: s.name, clip: s.clip, default: s.name === l.default })),
  }))
}

/** 一个模型的部位摘要：每个网格一项，带它的材质槽与 ShaderProperty 驱动 */
export function summarizeParts(model: BuiltModel['model']): ModelPartSummary[] {
  const groupOf = new Map<number, number>()
  model.visibilityGroups.forEach((meshes, g) => {
    for (const m of meshes) if (!groupOf.has(m)) groupOf.set(m, g)
  })
  return model.meshes.map((mesh, index) => ({
    index,
    name: mesh.name,
    nodeName: model.nodes[mesh.node]?.name ?? '',
    vertices: mesh.vertexCount,
    tris: mesh.submeshes.reduce((sum, sm) => sum + sm.count / 3, 0),
    enabled: mesh.enabled,
    group: groupOf.get(index) ?? -1,
    slots: mesh.submeshes.map((sm) => ({ slot: sm.slot, material: sm.material, tris: sm.count / 3 })),
    drivers: model.shaderDrivers
      .filter((d) => d.mesh === index)
      .map((d) => ({ slot: d.slot, property: d.property, propertyType: d.propertyType })),
  }))
}
