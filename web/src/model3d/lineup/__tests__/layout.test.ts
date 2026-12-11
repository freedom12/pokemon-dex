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

const centres = (stops: Placeable[]) => stops.map((stop) => stop.slot?.centre ?? null)
const near = (a: number, b: number, tolerance = 1e-9) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`)

test('排位：从对准的那一只往两边排开，中间落在整米上；没量的那一只挡着后面的', () => {
  const stops = [small(), small(), small(), unknown(), small()]
  assert.deepEqual(layout(stops, 2, ASPECT), { first: 0, last: 2 })
  assert.deepEqual(centres(stops), [-4, -2, 0, null, null])
  // 对准最前面那一只：只往右排
  const head = [small(), small(), unknown()]
  assert.deepEqual(layout(head, 0, ASPECT), { first: 0, last: 1 })
  assert.deepEqual(centres(head), [0, 2, null])
  // 对准的那一只自己还没量：一只都排不了
  const none = [small(), unknown(), small()]
  assert.equal(layout(none, 1, ASPECT), null)
  assert.deepEqual(centres(none), [null, null, null])
})

test('排位：构建失败的是块空地，不占位置，后面的接着它前头那一只排', () => {
  const stops = [small(), nowhere(), small(), small()]
  assert.deepEqual(layout(stops, 0, ASPECT), { first: 0, last: 3 })
  // 空地贴着前一只的右侧；后面那两只照常按整米排开
  const [, hole, first, second] = stops
  near(hole.slot!.centre, stops[0].slot!.right)
  near(hole.slot!.left, hole.slot!.right)
  assert.ok((first.slot?.centre ?? 0) > (hole.slot?.centre ?? 0))
  near((second.slot?.centre ?? 0) - (first.slot?.centre ?? 0), 2)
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
