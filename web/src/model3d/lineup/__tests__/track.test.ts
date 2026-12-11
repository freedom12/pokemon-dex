// 轨道的单测：node --test 跑，用项目里现成的 tsx（pnpm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  centreBeside,
  DEFAULT_HEIGHT,
  frameEdge,
  FRAME_SECONDS,
  type ModelFrame,
  modelFrame,
  Track,
  type Stage,
} from '../track'

const ASPECT = 2.46
const cruise = (height: number) => (height * ASPECT) / FRAME_SECONDS
const slow = cruise(DEFAULT_HEIGHT) * 0.5
const near = (a: number, b: number, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`)

const frame = (half: number, before = 0, after = 0, gap = 0.5): ModelFrame => ({
  half,
  offset: 0,
  height: DEFAULT_HEIGHT,
  push: 0,
  lift: 0,
  gap,
  before,
  after,
})

/** 对 1/速度做数值积分，用来核对 secondsBetween */
function numericSeconds(track: Track, from: number, to: number): number {
  const step = 0.005
  let t = 0
  for (let x = from; x < to; x += step) t += Math.min(step, to - x) / track.speedAt(x + Math.min(step, to - x) / 2)
  return t
}

/** `from` 到 `to` 之间头一段一直是放慢速度的那一段的头尾；没有时是 [NaN, NaN] */
function held(track: Track, from: number, to: number): [number, number] {
  let start = NaN
  for (let x = from; x <= to; x += 0.005) {
    const at = Math.abs(track.speedAt(x) - slow) < 1e-9
    if (at && Number.isNaN(start)) start = x
    if (!at && !Number.isNaN(start)) return [start, x - 0.005]
  }
  return [NaN, NaN]
}

test('没有大的：画面一直是默认的，匀速，时间是距离除以速度', () => {
  const track = new Track([], ASPECT)
  near(track.heightAt(-100), DEFAULT_HEIGHT)
  near(track.heightAt(1000), DEFAULT_HEIGHT)
  near(track.speedAt(37), cruise(DEFAULT_HEIGHT))
  near(track.secondsBetween(0, 10), 10 / cruise(DEFAULT_HEIGHT))
  near(track.secondsBetween(5, 5), 0)
})

test('一只大的：画面在它前缘进默认画面时变高，后缘出去时回到默认，两头离它的中间一样远', () => {
  const track = new Track([{ from: 10, to: 30, height: 20, push: 3 }], ASPECT)
  near(track.heightAt(9.999), DEFAULT_HEIGHT)
  near(track.heightAt(10), 20)
  near(track.heightAt(29.999), 20)
  near(track.heightAt(30), DEFAULT_HEIGHT)
  near(track.pushAt(20), 3)
  near(track.pushAt(31), 0)
  // 舞台 [10, 30] 的中间是 20：两头各离中间 10
  near((30 - 10) / 2, 10)
})

test('一只大的：镜头在画面变化的地方放慢，推拉完再提到新的巡航速度', () => {
  const track = new Track([{ from: 10, to: 30, height: 20, push: 0 }], ASPECT)
  near(track.speedAt(5), cruise(DEFAULT_HEIGHT))
  // 刚过变化点：在刹车的斜坡上
  assert.ok(track.speedAt(10.3) < cruise(DEFAULT_HEIGHT))
  assert.ok(track.speedAt(10.3) > slow)
  // 刹完车：放慢着等推拉，前后都是斜坡
  const [from, till] = held(track, 10, 30)
  assert.ok(till > from, `hold ${from}..${till}`)
  assert.ok(track.speedAt(from - 0.05) > slow)
  assert.ok(track.speedAt(till + 0.05) > slow)
  // 提完速：按变宽了的画面走
  near(track.speedAt(15), cruise(20))
  // 回到默认的那一处也一样：从大的巡航速度刹下来要远一些
  assert.ok(track.speedAt(30.4) < cruise(20))
  assert.ok(track.speedAt(30.9) > slow)
  const [back] = held(track, 30, 40)
  assert.ok(back - 30 > from - 10, `${back - 30} vs ${from - 10}`)
  near(track.speedAt(40), cruise(DEFAULT_HEIGHT))
})

test('差得很少的变化不放慢，只是换个速度', () => {
  const track = new Track([{ from: 10, to: 30, height: 6.8, push: 0 }], ASPECT)
  near(track.heightAt(20), 6.8)
  near(track.speedAt(9.99), cruise(DEFAULT_HEIGHT))
  near(track.speedAt(13), cruise(6.8))
  assert.ok(track.speedAt(13) > cruise(DEFAULT_HEIGHT))
})

test('马上又有大的一只要进场：画面只落到它那么高，不先缩回默认再退出来', () => {
  const track = new Track(
    [
      { from: 0, to: 20, height: 31, push: 0 },
      { from: 25, to: 40, height: 15, push: 0 },
    ],
    ASPECT,
  )
  near(track.heightAt(10), 31)
  near(track.heightAt(20), 15)
  near(track.heightAt(24.999), 15)
  near(track.heightAt(30), 15)
  near(track.heightAt(40), DEFAULT_HEIGHT)
})

test('隔得远的下一只大的：中间回到默认', () => {
  const track = new Track(
    [
      { from: 0, to: 20, height: 31, push: 0 },
      { from: 60, to: 70, height: 15, push: 0 },
    ],
    ASPECT,
  )
  near(track.heightAt(20), DEFAULT_HEIGHT)
  near(track.heightAt(59.999), DEFAULT_HEIGHT)
  near(track.heightAt(60), 15)
})

test('后面来的那只更大：也不为它提前退远，到了它进场的那一点才退', () => {
  const track = new Track(
    [
      { from: 0, to: 20, height: 15, push: 0 },
      { from: 25, to: 40, height: 31, push: 0 },
    ],
    ASPECT,
  )
  near(track.heightAt(20), 15)
  near(track.heightAt(24.999), 15)
  near(track.heightAt(25), 31)
})

test('上一段还没提完速下一段又来了：从当时的速度接着刹，中间不提到巡航速度', () => {
  const track = new Track(
    [
      { from: 0, to: 100, height: 20, push: 0 },
      { from: 1.5, to: 100, height: 40, push: 0 },
    ],
    ASPECT,
  )
  near(track.heightAt(1), 20)
  near(track.heightAt(2), 40)
  // 第二处来的时候正在提速的半路上：比放慢的速度快得多，还没到第一处的巡航速度
  assert.ok(track.speedAt(1.5) > slow * 3, `${track.speedAt(1.5)}`)
  assert.ok(track.speedAt(1.5) < cruise(20))
  // 先刹回来，放慢着等它推拉完：中间只降不升
  assert.ok(track.speedAt(1.6) < track.speedAt(1.5))
  const [from] = held(track, 1.5, 20)
  assert.ok(!Number.isNaN(from))
  let top = track.speedAt(1.5)
  for (let x = 1.5; x < from; x += 0.01) {
    assert.ok(track.speedAt(x) <= top + 1e-9, `up at ${x}`)
    top = track.speedAt(x)
  }
  near(track.speedAt(30), cruise(40))
})

test('已经放慢着又来一处变化：只把等待接下去，不重新刹车', () => {
  // 退远了走得快，刹到放慢要走五米上下；后两处变化都落在放慢着的那一段里
  const track = new Track(
    [
      { from: -50, to: 100, height: 45, push: 0 },
      { from: 0, to: 100, height: 45, push: 12 },
      { from: 4, to: 100, height: 45, push: 52 },
    ],
    ASPECT,
  )
  near(track.pushAt(2), 12)
  near(track.pushAt(5), 52)
  // 第一处刹下来之后一直是放慢的速度，直到最后那一处推拉完
  const [from, till] = held(track, 0, 30)
  assert.ok(till > from, `hold ${from}..${till}`)
  near(track.speedAt(till - 0.5), slow)
  // 第三处的等待接着前两处的排下去：离第三处还有一秒多才开始提速
  assert.ok(track.secondsBetween(4, till) > 1.2, `${track.secondsBetween(4, till)}`)
  near(track.speedAt(30), cruise(45))
})

test('时间和对 1/速度的数值积分对得上，而且一路单调', () => {
  const track = new Track(
    [
      { from: 10, to: 30, height: 20, push: 0 },
      { from: 34, to: 60, height: 45, push: 0 },
    ],
    ASPECT,
  )
  const exact = track.secondsBetween(0, 80)
  const numeric = numericSeconds(track, 0, 80)
  assert.ok(Math.abs(exact - numeric) / numeric < 0.002, `${exact} vs ${numeric}`)
  let last = -1
  for (let x = 0; x <= 80; x += 0.5) {
    const t = track.secondsBetween(0, x)
    assert.ok(t > last, `not monotonic at ${x}`)
    last = t
  }
})

test('速度倍率：速度乘几，走完一段的时间跟着短', () => {
  const stages: Stage[] = [{ from: 10, to: 30, height: 20, push: 0 }]
  const one = new Track(stages, ASPECT, 1)
  const two = new Track(stages, ASPECT, 2)
  near(two.speedAt(5), 2 * one.speedAt(5))
  near(two.speedAt(25), 2 * one.speedAt(25))
  assert.ok(two.secondsBetween(0, 40) < one.secondsBetween(0, 40))
})

test('终点：最后一只整个出了默认画面之后的头一个整米', () => {
  // 没说队伍到哪儿为止：没有终点
  assert.equal(new Track([], ASPECT).end, null)
  assert.equal(new Track([], ASPECT, 1, 0, 60.3).end, 61)
  // 最后一只自己要退远：它后缘出画面时画面还在往回缩，镜头多走一段、等缩完，这一段里不再提速
  const stages: Stage[] = [{ from: 10, to: 60, height: 30, push: 0 }]
  const giant = new Track(stages, ASPECT, 1, 0, 60)
  assert.ok(Number.isInteger(giant.end) && giant.end > 61, `${giant.end}`)
  near(giant.speedAt(giant.end - 0.01), slow)
  // 不知道终点的同一支队伍：缩完了照常提速
  near(new Track(stages, ASPECT, 1, 0).speedAt(80), cruise(DEFAULT_HEIGHT))
})

test('排位：中间落在整米上，往右取上一个整米，往左取下一个', () => {
  // edge 是前一只朝着这一只的那条边
  near(centreBeside({ edge: 2, gap: 0.5, room: 0 }, frame(1), 1), 4)
  near(centreBeside({ edge: 2.3, gap: 0.5, room: 0 }, frame(1), 1), 5)
  near(centreBeside({ edge: 0, gap: 0.5, room: 0 }, frame(1), -1), -2)
  near(centreBeside({ edge: 0.3, gap: 0.5, room: 0 }, frame(1), -1), -2)
})

test('排位：大的前后多留的空地，只为一头是一般大小的时候给的', () => {
  // 一般大小的后面跟着大的：留大的前面那一段
  near(centreBeside({ edge: 2, gap: 0.5, room: 0 }, frame(1, 5.2), 1), 10)
  // 大的后面跟着一般大小的：留大的后面那一段
  near(centreBeside({ edge: 2, gap: 0.5, room: 8 }, frame(1), 1), 12)
  // 大的挨着大的：只留普通的空地
  near(centreBeside({ edge: 2, gap: 0.5, room: 8 }, frame(1, 5.2, 11), 1), 4)
  // 往左排：算的是它后面那一段
  near(centreBeside({ edge: 0, gap: 0.5, room: 0 }, frame(1, 5.2, 11), -1), -13)
  near(centreBeside({ edge: 0, gap: 0.5, room: 8 }, frame(1, 5.2, 11), -1), -2)
})

test('量出来的一只：画面多高装得下它，不用退远的后面前面都不多留', () => {
  const big = modelFrame({ min: [-1, 0, -2], max: [1, 10, 2] }, ASPECT, 2.9)
  near(big.height, 10 / 0.72)
  near(big.offset, 0)
  near(big.push, 0)
  near(big.gap, 0.3)
  near(big.before, frameEdge(ASPECT) - 1, 1e-9)
  assert.ok(big.after > big.before)
  const small = modelFrame({ min: [-0.5, 0, -4], max: [0.5, 1.5, 0] }, ASPECT, 2.9)
  near(small.height, 1.5 / 0.72)
  near(small.push, 4 - 2.9)
  near(small.before, 0)
  near(small.after, 0)
})

test('要退远才装得下的：前后多留的空地跟要退多远成正比，画面高到两倍就是满额', () => {
  // 画面高度 = 身高 / 0.72
  const room = (height: number) => modelFrame({ min: [-1, 0, 0], max: [1, height * 0.72, 1] }, ASPECT, 2.9)
  const full = room(2 * DEFAULT_HEIGHT)
  near(full.height, 2 * DEFAULT_HEIGHT)
  near(full.before, frameEdge(ASPECT) - 1, 1e-9)
  const front = full.before
  // 只退一半远：空地也是一半
  near(room(1.5 * DEFAULT_HEIGHT).before, front / 2, 1e-9)
  near(room(1.25 * DEFAULT_HEIGHT).before, front / 4, 1e-9)
  // 退得更远的不再多留（刹车的距离除外）
  const huge = room(8 * DEFAULT_HEIGHT)
  near(huge.before, front, 1e-9)
  assert.ok(huge.after > full.after)
  // 刚过默认画面的：几乎没有
  assert.ok(room(1.05 * DEFAULT_HEIGHT).before < front / 10)
})
