// 模型事实的单测：动作表、默认动作、表情通道、地面剪切 —— 都只读 ModelData，不依赖 three
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GROUND_CUT_SHADER, cutsAtGround, readModelFacts } from '../modelFacts'
import type { AnimationData, MaterialData, ModelData } from '../types/model'

const animation = (name: string, state: string, duration: number, loop: boolean): AnimationData => ({
  name,
  state,
  duration,
  frames: Math.round(duration * 30) + 1,
  loop,
  tracks: [],
  events: [],
})

const material = (shaderName: string): MaterialData => ({
  name: shaderName,
  shaderName,
  keywords: [],
  queue: 2000,
  floats: {},
  colors: {},
  textures: {},
  passes: [],
})

/** 一个模型：基础层有待机与两个攻击，表情层有一个动作，外加一个不在任何层里的动作 */
function model(overrides: Partial<ModelData> = {}): ModelData {
  return {
    version: 1,
    name: 'pm0001_00_00',
    group: 'vc',
    nodes: [],
    meshes: [],
    materials: [material('MT/Standard1st')],
    animations: [
      animation('idle', 'ba00_idle01', 2, true),
      animation('attack', 'ba12_attack01', 1, false),
      animation('roar', 'ba02_roar01', 3, false),
      animation('smile', 'ExpSmile', 1, false),
      animation('extra', 'ba99_extra01', 1.5, true),
    ],
    layers: [
      {
        name: 'Base Layer',
        index: 0,
        weight: 1,
        default: 'ba00_idle01',
        states: [
          { name: 'ba00_idle01', clip: 0 },
          { name: 'ba12_attack01', clip: 1 },
          { name: 'ba02_roar01', clip: 2 },
        ],
      },
      {
        name: 'Expression Layer',
        index: 1,
        weight: 0,
        default: null,
        states: [{ name: 'ExpSmile', clip: 3 }],
      },
    ],
    shaderDrivers: [],
    visDrivers: [],
    visibilityGroups: [],
    loopLayerIndex: -1,
    originNode: -1,
    clusters: [],
    tris: 1234,
    ...overrides,
  }
}

test('动作表：基础层的状态在前，其余按原顺序接上；表情层的动作不算在动作表里', () => {
  const facts = readModelFacts(model())
  assert.deepEqual(
    facts.clips.map((clip) => [clip.index, clip.name, clip.duration, clip.loop]),
    [
      [0, 'ba00_idle01', 2, true],
      [1, 'ba12_attack01', 1, false],
      [2, 'ba02_roar01', 3, false],
      [4, 'ba99_extra01', 1.5, true],
    ],
  )
})

test('默认动作：基础层默认状态的那个；没有默认状态时，第一个循环动作', () => {
  assert.equal(readModelFacts(model()).defaultClip, 0)
  const noDefault = model()
  noDefault.layers[0].default = null
  assert.equal(readModelFacts(noDefault).defaultClip, 0)
  const noBaseLayer = model({ layers: [model().layers[1]] })
  assert.equal(readModelFacts(noBaseLayer).defaultClip, 0)
  // 没有默认状态、也没有循环动作时才是 -1
  const nothingLoops = model()
  nothingLoops.layers[0].default = null
  nothingLoops.animations = nothingLoops.animations.map((a) => ({ ...a, loop: false }))
  assert.equal(readModelFacts(nothingLoops).defaultClip, -1)
})

test('按状态名找动作：吼叫、特殊攻击都是这么找的；没有这个状态时 -1', () => {
  const facts = readModelFacts(model())
  assert.equal(facts.clipOfState('ba02_roar01'), 2)
  assert.equal(facts.clipOfState('ba21_tokusyu01'), -1)
  assert.equal(readModelFacts(model({ layers: [model().layers[1]] })).clipOfState('ba02_roar01'), -1)
})

test('表情通道：权重还留着的层不是表情；每个图案是一个 1/3 秒的采样时刻，层名去掉 " Layer"', () => {
  const facts = readModelFacts(model())
  assert.deepEqual(facts.expressions, [{ layerIndex: 1, label: 'Expression', clipIndex: 3, steps: [0, 1 / 3, 2 / 3] }])
  const alwaysOn = model()
  alwaysOn.layers[1].weight = 1
  assert.deepEqual(readModelFacts(alwaysOn).expressions, [])
})

test('地面剪切：逐材质判断 MT/GroundEffect1st，模型级只做汇总', () => {
  assert.equal(readModelFacts(model()).cutAtGround, false)
  assert.deepEqual(readModelFacts(model()).cutMaterials, [false])
  const mixed = model({ materials: [material(GROUND_CUT_SHADER), material('MT/Standard1st')] })
  assert.deepEqual(readModelFacts(mixed).cutMaterials, [true, false], '按材质序号给')
  assert.equal(readModelFacts(mixed).cutAtGround, true, '有一个会切就算')
  assert.equal(cutsAtGround(material(GROUND_CUT_SHADER)), true)
  assert.equal(cutsAtGround(material('MT/Standard1st')), false)
  assert.equal(cutsAtGround(null), false)
})
