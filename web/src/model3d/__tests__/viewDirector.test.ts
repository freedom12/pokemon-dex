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

/**
 * 超级耿鬼：原游戏的查看器把它抬离地面（`homeViewerFraming` 的 groundY），是唯一"模型原点不在落地点上"的
 * 情形；主数据的取景参数照抄 pokemon.json（scale 0.4042、viewCenterYFix 99）。
 */
function makeMegaGengar(): FramedModel {
  const model = makeModel({ angleMin: 0, angleMax: 45, centerY: 99, scale: 0.4042 })
  model.name = 'pm0094_51_00'
  model.facts = { cutAtGround: true }
  return model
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
  /** 宿主那边的网格线（落地点）：和 `ModelViewerEngine.applyFraming` 一样只从取景报告里更新 */
  const grid = new THREE.Vector3(Number.NaN, Number.NaN, Number.NaN)
  /** 每次取景报上来的落地点 */
  const grounds: THREE.Vector3[] = []
  const director = new ViewDirector({
    camera,
    controls,
    // 默认视角用引擎那一个（略俯的 3/4 视角），这样它和"正面"能区分开
    viewDirection: new THREE.Vector3(0.35, 0.22, 1).normalize(),
    scaleMode: options.scaleMode ?? 'auto',
    onFraming: (framing) => {
      grid.copy(framing.ground)
      grounds.push(framing.ground.clone())
    },
    onViewChange: () => {
      changes++
    },
  })
  director.setModel(options.model === undefined ? makeModel() : options.model)
  return { camera, controls, director, changes: () => changes, grid, grounds }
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

/**
 * 落地点是取景算出来的，宿主（`ModelViewerEngine`）只从 `onFraming` 里摆网格线与地面阴影。
 * 下面几条盯的就是这一点：任何一条"重新取景"的路径都要把落地点报上去，否则模型抬起来了、地面还留在原处，
 * 地面阴影就会悬在空中。
 */
test('每算一次取景就报一次落地点：默认视角、预置视角、保住角度的重新取景都算', () => {
  const { director, grounds, grid } = makeDirector({ scaleMode: 'fit' })
  assert.equal(Number.isNaN(grid.x), true, '还没取景时宿主手里没有落地点')

  director.frameDefault()
  assert.equal(grounds.length, 1, '默认视角报了一次')

  director.viewFrom('side')
  assert.equal(grounds.length, 2, '预置视角报了一次')

  director.frameKeepingOrientation()
  assert.equal(grounds.length, 3, '保住角度的重新取景报了一次')
  assert.deepEqual([grid.x, grid.y, grid.z], [0, 0, 0], '普通模型的落地点在原点')
})

test('换模型保住角度（keep-view）时落地点跟着模型走：超级耿鬼在适合模式里被抬起来，地面也一起抬', () => {
  // 先看一只普通的小模型：适合模式下它的原点就在地面上
  const { director, grid } = makeDirector({ scaleMode: 'fit' })
  director.frameDefault()
  assert.equal(grid.y, 0, '普通模型：地面在原点')

  // 换成超级耿鬼，保住相机的角度（dev/model 页与"换缩放模式"走的就是这条路）
  const gengar = makeMegaGengar()
  director.setModel(gengar)
  director.frameKeepingOrientation()
  const groundY = (1 - 0.4042) / (2 * 0.4042)
  assert.ok(Math.abs(gengar.root.position.y - groundY) < 1e-9, '模型被抬到主数据给的高度')
  assert.ok(Math.abs(grid.y - groundY) < 1e-9, `地面阴影和网格线也要抬到同一高度，实际 ${grid.y}`)

  // 换回普通模型：地面回到原点
  director.setModel(makeModel())
  director.frameKeepingOrientation()
  assert.equal(grid.y, 0, '换回普通模型后地面回到原点')
})

test('换缩放模式（保住角度）时落地点跟着模式走：适合 → 自动 → 原始 → 适合', () => {
  const gengar = makeMegaGengar()
  const { director, grid } = makeDirector({ scaleMode: 'fit', model: gengar })
  director.frameDefault()
  const groundY = (1 - 0.4042) / (2 * 0.4042)
  assert.ok(Math.abs(grid.y - groundY) < 1e-9, '适合：模型抬起，地面跟着抬起')

  director.setScaleMode('auto')
  director.frameKeepingOrientation()
  assert.equal(grid.y, 0, '自动：落地点是包围盒底面')
  assert.equal(gengar.root.position.y, 0, '自动模式里模型原点落在地上')

  director.setScaleMode('original')
  director.frameKeepingOrientation()
  assert.equal(grid.y, 0, '原始：落地点是原点')

  director.setScaleMode('fit')
  director.frameKeepingOrientation()
  assert.ok(Math.abs(grid.y - groundY) < 1e-9, '回到适合：又抬起来')
})
