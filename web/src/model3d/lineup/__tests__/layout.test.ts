// 排位的单测：node --test 跑，用项目里现成的 tsx（pnpm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_HEIGHT, modelFrame } from '../frame'
import { layout, type Placeable } from '../layout'

const ASPECT = 2.46
const FLOOR = 2.9

/** 一只一米宽、一米高的（比标准画面矮，只在正中时画面才是默认那么高） */
const small = (): Placeable => ({
  slot: null,
  failed: false,
  frame: modelFrame({ min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] }, ASPECT, FLOOR),
})
/** 一只画面要 `height` 那么高的 */
const big = (height: number): Placeable => ({
  slot: null,
  failed: false,
  frame: modelFrame({ min: [-1, 0, -1], max: [1, height * 0.72, 1] }, ASPECT, FLOOR),
})
/** 知道位置、模型构建失败的：块空地 */
const nowhere = (): Placeable => ({ slot: null, failed: true, frame: null })
/** 位置都还不知道的 */
const unknown = (): Placeable => ({ slot: null, failed: false, frame: null })

const origins = (stops: Placeable[]) => stops.map((stop) => stop.slot?.origin ?? null)
const near = (a: number, b: number, tolerance = 1e-9) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`)

test('排位：从对准的那一只往两边排开，根（模型原点）落在整米上；没量的那一只挡着后面的', () => {
  const stops = [small(), small(), small(), unknown(), small()]
  assert.deepEqual(layout(stops, 2, ASPECT), { first: 0, last: 2 })
  assert.deepEqual(origins(stops), [-4, -2, 0, null, null])
  // 对准最前面那一只：只往右排
  const head = [small(), small(), unknown()]
  assert.deepEqual(layout(head, 0, ASPECT), { first: 0, last: 1 })
  assert.deepEqual(origins(head), [0, 2, null])
  // 对准的那一只自己还没量：一只都排不了
  const none = [small(), unknown(), small()]
  assert.equal(layout(none, 1, ASPECT), null)
  assert.deepEqual(origins(none), [null, null, null])
})

test('排位：构建失败的是块空地，不占位置，后面的接着它前头那一只排', () => {
  const stops = [small(), nowhere(), small(), small()]
  assert.deepEqual(layout(stops, 0, ASPECT), { first: 0, last: 3 })
  // 空地贴着前一只的右侧；后面那两只照常按整米排开
  const [, hole, first, second] = stops
  near(hole.slot!.origin, stops[0].slot!.right)
  near(hole.slot!.left, hole.slot!.right)
  assert.ok((first.slot?.origin ?? 0) > (hole.slot?.origin ?? 0))
  near((second.slot?.origin ?? 0) - (first.slot?.origin ?? 0), 2)
})

test('排位：整米上排的是模型原点；包围盒偏向一边时按实际的左右缘留空', () => {
  // 根在原点，包围盒却一路伸到 +1.8（像尾巴很长的超级雷丘Y）：右边多占、左边少占
  const lopsided = (): Placeable => ({
    slot: null,
    failed: false,
    frame: modelFrame({ min: [-0.2, 0, -0.5], max: [1.8, 1, 0.5] }, ASPECT, FLOOR),
  })
  const stops = [small(), lopsided(), small()]
  assert.deepEqual(layout(stops, 1, ASPECT), { first: 0, last: 2 })
  const target = stops[1].slot!
  // 对准的那一只根在 0；包围盒不是关于原点对称的 [-1,1]，而是原样的 [-0.2,1.8]
  assert.equal(target.origin, 0)
  near(target.left, -0.2)
  near(target.right, 1.8)
  // 两边的邻居根也落在整米上：左边 -2、右边 3，都是按包围盒实际的边算出来的
  assert.equal(stops[0].slot!.origin, -2)
  assert.equal(stops[2].slot!.origin, 3)
  assert.ok(stops[0].slot!.right <= target.left)
  assert.ok(stops[2].slot!.left >= target.right)
})

test('排位：两只之间留的空地跟着两只的相机差走', () => {
  const wide = [small(), big(2 * DEFAULT_HEIGHT)]
  layout(wide, 0, ASPECT)
  const wideRoom = wide[1].slot!.left - wide[0].slot!.right
  // 两只都很大、差不多大：只留差的那一点，比"一般大小 → 两倍高"窄得多
  const pair = [big(2 * DEFAULT_HEIGHT), big(2.1 * DEFAULT_HEIGHT)]
  layout(pair, 0, ASPECT)
  const tightRoom = pair[1].slot!.left - pair[0].slot!.right
  assert.ok(wideRoom > 8, `${wideRoom}`)
  assert.ok(tightRoom < wideRoom / 3, `${tightRoom} vs ${wideRoom}`)
})
