// 包围盒数据的单测：写进文件的样式，和排队伍用的范围
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { decodeBounds, encodeBounds, scaleExtent, unionExtent } from '../bounds'

const idle = { min: [-1.3021, -0.0044, -1.5422], max: [1.3074, 1.5312, 1.3961] } as const
const roar = { min: [-1.336, -0.007, -1.565], max: [1.346, 1.736, 1.442] } as const

test('写进文件再读出来还是那两个范围，精确到毫米；没有吼叫范围的只有一个', () => {
  const both = decodeBounds(encodeBounds({ idle: idle as never, roar: roar as never }))
  assert.deepEqual(both.idle, { min: [-1.302, -0.004, -1.542], max: [1.307, 1.531, 1.396] })
  assert.deepEqual(both.roar, roar)
  const lone = decodeBounds(encodeBounds({ idle: idle as never, roar: null }))
  assert.equal(lone.roar, null)
  assert.deepEqual(lone.idle.min, [-1.302, -0.004, -1.542])
})

test('排队伍用的范围：待机和吼叫并起来；给了倍数的，整个放大那么多倍', () => {
  const whole = unionExtent(idle as never, roar as never)
  assert.deepEqual(whole, { min: [-1.336, -0.007, -1.565], max: [1.346, 1.736, 1.442] })
  const plain = scaleExtent(idle as never, null)
  assert.equal(plain.scale, 1)
  assert.deepEqual(plain.extent, idle)
  // 最长的一条边是 z 上的 3.007 米，放大十倍成了 30.07 米
  const { extent, scale } = scaleExtent(idle as never, roar as never, 10)
  assert.equal(scale, 10)
  assert.ok(Math.abs(Math.max(...extent.max.map((v, i) => v - extent.min[i])) - 10 * (1.442 + 1.565)) < 1e-9)
})
