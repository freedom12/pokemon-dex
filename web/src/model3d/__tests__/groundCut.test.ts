// 地面切的单测：按材质/子网格算，喂不喂 `_worldToOrigin` 是一个显式策略
//
// 用一份手搭的模型：一块"身体"（普通材质，延伸到原点以下），一块"地面贴花"（MT/GroundEffect1st，整块在原点
// 以下）。量包围盒时贴花那部分被切掉、身体那部分保留；把地面切关掉时两块都要算进来。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { GROUND_CUT_SHADER, cutsAtGround, readModelFacts } from '../modelFacts'
import { createPoseRig } from '../renderer/modelRuntime'
import type { BuiltModel, MaterialData, MeshData, ModelData } from '../types/model'
import { ATTRIBUTE } from '../vertexAttributes'

const material = (name: string, shaderName: string): MaterialData => ({
  name,
  shaderName,
  keywords: [],
  queue: 2000,
  floats: {},
  colors: {},
  textures: {},
  passes: [],
})

/**
 * 身体：三个顶点，y 从 1.5 到 -2（普通材质，原点以下也看得见）
 * 贴花：三个顶点，y 从 -1 到 -3（MT/GroundEffect1st，整块在原点下方，会被切掉）
 */
function builtModel(): BuiltModel {
  const positions = new Float32Array([
    0, 1.5, 0,
    1, 0, 0,
    0, -2, 0,
    0, -1, 0,
    1, -2, 0,
    0, -3, 0,
  ])
  // 两个子网格各三个顶点：索引 0..2 是身体，3..5 是贴花
  const indices = new Uint16Array([0, 1, 2, 3, 4, 5])
  const bin = new ArrayBuffer(positions.byteLength + indices.byteLength)
  new Uint8Array(bin, 0, positions.byteLength).set(new Uint8Array(positions.buffer))
  new Uint8Array(bin, positions.byteLength, indices.byteLength).set(new Uint8Array(indices.buffer))

  const indexOffset = positions.byteLength
  const mesh: MeshData = {
    name: 'body',
    node: -1,
    enabled: true,
    vertexCount: 6,
    attributes: { [ATTRIBUTE.position]: [3, 0, positions.byteLength] },
    submeshes: [
      // 身体：索引缓冲的前三个（6 字节）
      { index: [indexOffset, 6], indexType: 'u16', count: 3, material: 0, slot: 0 },
      // 贴花：后三个
      { index: [indexOffset + 6, 6], indexType: 'u16', count: 3, material: 1, slot: 0 },
    ],
    skin: null,
    rootBone: -1,
    sortCenter: [0, 0, 0],
  }
  const model: ModelData = {
    version: 1,
    name: 'pm9999_00_00',
    group: '01',
    nodes: [],
    meshes: [mesh],
    // 材质 0 是身体（普通），材质 1 是贴花（地面切）
    materials: [material('body', 'MT/Standard1st'), material('decal', GROUND_CUT_SHADER)],
    animations: [],
    layers: [{ index: 0, name: 'Base Layer', weight: 1, default: null, states: [] }],
    shaderDrivers: [],
    visDrivers: [],
    visibilityGroups: [],
    loopLayerIndex: -1,
    originNode: -1,
    clusters: [],
    tris: 2,
  }
  return { model, bin, textures: new Map(), shaders: new Map(), problems: [] }
}

test('地面切是逐材质的事实：有材质会切，模型级只做汇总', () => {
  const { model } = builtModel()
  assert.equal(cutsAtGround(model.materials[1]), true, 'MT/GroundEffect1st 会切')
  assert.equal(cutsAtGround(model.materials[0]), false, '普通材质不切')
  assert.equal(cutsAtGround(null), false, '没有材质')
  const facts = readModelFacts(model)
  assert.deepEqual(facts.cutMaterials, [false, true], '按材质序号给')
  assert.equal(facts.cutAtGround, true, '汇总：模型里有一个会切')
  const noCut = readModelFacts({ ...model, materials: [material('body', 'MT/Standard1st')] })
  assert.deepEqual(noCut.cutMaterials, [false])
  assert.equal(noCut.cutAtGround, false)
})

test('量包围盒：贴花被切掉的那块不算，身体在原点以下的部分照算', () => {
  const rig = createPoseRig(builtModel(), { groundCut: 'origin' })
  const box = rig.anim.measureBounds(new THREE.Box3())
  // 身体最低 -2 保留；贴花最低 -3 被切到原点平面，所以整体最低点是 -2
  assert.equal(box.min.y, -2, '被切掉的那块不撑大范围')
  assert.equal(box.max.y, 1.5, '最高点照旧')
})

test('地面切关掉（与原游戏一致）：两块都在，范围回到没切之前', () => {
  const rig = createPoseRig(builtModel(), { groundCut: 'off' })
  assert.equal(rig.anim.applyGroundCut, false)
  const box = rig.anim.measureBounds(new THREE.Box3())
  assert.equal(box.min.y, -3, '贴花也画出来了，要算进来')
})
