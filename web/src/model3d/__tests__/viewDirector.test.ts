// 取景与视角过渡的单测：镜头站在哪儿、转到哪个视角、平滑过渡走到没走到
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { ViewDirector, type FramedModel } from '../renderer/viewDirector'

/** 一个 2×2×2、站在 y=0 上的模型；root 的原点在地上 */
function makeModel(view: FramedModel['view'] = { angleMin: -45, angleMax: 45, centerY: 80 }): FramedModel {
  return {
    name: 'pm0001_00_00',
    root: new THREE.Group(),
    bounds: new THREE.Box3(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1)),
    view,
    facts: { cutAtGround: false },
    anim: { measureBounds: (box: THREE.Box3) => box },
  }
}

function makeDirector(options: { scaleMode?: 'original' | 'fit' | 'auto'; model?: FramedModel | null } = {}) {
  const camera = new THREE.PerspectiveCamera(30, 1.5, 0.1, 100)
  camera.position.set(0, 0, 5)
  const controls = {
    target: new THREE.Vector3(),
    minPolarAngle: 0,
    maxPolarAngle: Math.PI,
    update() {},
  }
  let changes = 0
  const director = new ViewDirector({
    camera,
    controls,
    // 默认视角用引擎那一个（略俯的 3/4 视角），这样它和"正面"能区分开
    viewDirection: new THREE.Vector3(0.35, 0.22, 1).normalize(),
    scaleMode: options.scaleMode ?? 'auto',
    onViewChange: () => {
      changes++
    },
  })
  director.setModel(options.model === undefined ? makeModel() : options.model)
  return { camera, controls, director, changes: () => changes }
}

test('原始模式：固定机位、2 米高、注视点在 0.8 米处，网格按画面缩放', () => {
  const { director } = makeDirector({ scaleMode: 'original' })
  const framing = director.framing()
  assert.ok(framing)
  // 30° 竖直视角、半高 1 米：距离 = 1 / tan(15°)
  const expected = 1 / Math.tan(THREE.MathUtils.degToRad(15))
  assert.ok(Math.abs(framing.dist - expected) < 1e-9, `${framing.dist} ≠ ${expected}`)
  assert.equal(framing.target.y, 0.8)
  assert.deepEqual(framing.ground.toArray(), [0, 0, 0])
  assert.ok(Math.abs(framing.gridScale - 1 / 1.5) < 1e-9)
})

test('自动模式：按包围盒取景，注视点在主数据给的高度上（米），落地点在包围盒底面', () => {
  const { director } = makeDirector({ scaleMode: 'auto' })
  const framing = director.framing()
  assert.ok(framing)
  // centerY 是厘米：80 → 0.8 米
  assert.equal(framing.target.y, 0.8)
  // 2×2×2 的包围盒，球半径 √3；相机要退到球装得下，且比半径远
  assert.ok(framing.dist > Math.sqrt(3), `${framing.dist}`)
  assert.equal(framing.ground.y, 0)
  assert.ok(framing.gridScale > 0)
})

test('摆到某个方向：注视点、距离照框架算，模型转回正面；报告得出是哪个预置视角', () => {
  const { camera, controls, director } = makeDirector()
  const framing = director.framing()!
  director.place(new THREE.Vector3(0, 0, 1), 4, framing, false, false)
  assert.deepEqual(camera.position.toArray(), [framing.target.x, framing.target.y, framing.target.z + 4])
  assert.equal(controls.target.z, framing.target.z)
  assert.equal(director.currentViewKey(), 'front')
})

test('平滑过渡：先报目的地，走完才落到那个视角；路上相机一直在动', () => {
  const { camera, director, changes } = makeDirector()
  const framing = director.framing()!
  director.place(new THREE.Vector3(1, 0, 0), 4, framing, false, false)
  assert.equal(director.currentViewKey(), 'side')

  // 从正面转到侧面，带过渡
  const before = camera.position.clone()
  director.place(new THREE.Vector3(0, 0, 1), 4, framing, true, false)
  assert.equal(director.glideKey, 'front', '出发时报目的地')
  director.advance(0.1)
  assert.ok(!camera.position.equals(before), '路上相机在动')
  assert.equal(director.currentViewKey(), null, '半路上不算任何一个标准视角')

  // 走完（过渡最长 0.55 秒）
  for (let i = 0; i < 10; i++) director.advance(0.1)
  assert.equal(director.glideKey, null)
  assert.equal(director.currentViewKey(), 'front')
  assert.ok(changes() >= 2, '开始与到位各通知一次')
})

test('抓住相机：过渡就地结束；没有过渡时什么都不做', () => {
  const { director } = makeDirector()
  const framing = director.framing()!
  director.place(new THREE.Vector3(1, 0, 0), 4, framing, false, false)
  director.place(new THREE.Vector3(0, 0, 1), 4, framing, true, false)
  assert.equal(director.stop(), true, '结束了一趟过渡')
  assert.equal(director.glideKey, null)
  assert.equal(director.stop(), false, '再抓一次没有过渡可结束')
})

test('没有模型时：算不出框架，摆位与坐标轴都不动', () => {
  const { camera, director } = makeDirector({ model: null })
  assert.equal(director.framing(), null)
  director.place(
    new THREE.Vector3(0, 0, 1),
    4,
    { target: new THREE.Vector3(), dist: 4, ground: new THREE.Vector3(), gridScale: 1 },
    false,
    false,
  )
  assert.deepEqual(camera.position.toArray(), [0, 0, 5], '相机没挪')
})
