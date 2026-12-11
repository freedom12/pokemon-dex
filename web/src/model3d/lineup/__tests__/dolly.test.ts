// 镜头车的单测：node --test 跑，用项目里现成的 tsx（pnpm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Dolly } from '../dolly'
import { DEFAULT_HEIGHT, frameEdge, FRAME_SECONDS, type Stage, Track } from '../track'

const ASPECT = 2.46
const DT = 1 / 60
const cruise = (height: number) => (height * ASPECT) / FRAME_SECONDS
const near = (a: number, b: number, tolerance = 1e-3) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`)

/** 走 `seconds` 秒 */
function run(dolly: Dolly, track: Track, seconds: number, halt: number | null = null, moving = true): void {
  for (let t = 0; t < seconds; t += DT) dolly.advance(DT, track, halt, moving)
}

/** 一直走到镜头过了 `x` */
function runUntil(dolly: Dolly, track: Track, x: number): number {
  let elapsed = 0
  while (dolly.x < x) {
    dolly.advance(DT, track, null, true)
    elapsed += DT
  }
  return elapsed
}

test('从静止起步：约三分之二秒提到巡航速度，画面保持默认', () => {
  const dolly = new Dolly()
  const track = new Track([], ASPECT)
  dolly.placeAt(-10, track)
  dolly.advance(DT, track, null, true)
  assert.ok(dolly.v > 0)
  assert.ok(dolly.v < 0.1)
  run(dolly, track, 4)
  near(dolly.v, cruise(DEFAULT_HEIGHT))
  near(dolly.height.value, DEFAULT_HEIGHT)
  // 起步那三分之二秒大约只走了全程的一半
  const ramp = cruise(DEFAULT_HEIGHT) / 1.5
  near(dolly.x, -10 + 4 * cruise(DEFAULT_HEIGHT) - ramp / 2, 0.15)
})

test('停线：在线前正好停下，不越过去', () => {
  const dolly = new Dolly()
  const track = new Track([], ASPECT)
  run(dolly, track, 6, 10)
  assert.ok(dolly.x <= 10 + 0.02)
  near(dolly.x, 10, 0.02)
  near(dolly.v, 0, 1e-3)
})

test('暂停：减速停住，最远只到惯性滑到的地方', () => {
  const dolly = new Dolly()
  const track = new Track([], ASPECT)
  run(dolly, track, 4)
  dolly.advance(DT, track, null, false)
  const reach = dolly.reach
  assert.ok(reach > dolly.x)
  assert.ok(reach < dolly.x + 2)
  run(dolly, track, 6, null, false)
  near(dolly.v, 0, 1e-6)
  // 一帧一帧走的，比连续的算式少走不到一帧
  near(dolly.x, reach, cruise(DEFAULT_HEIGHT) * DT)
  near(dolly.reach, dolly.x, 1e-6)
  // 没有停线、在走：一直到队尾
  dolly.advance(DT, track, null, true)
  assert.equal(dolly.reach, Infinity)
})

test('大的进场：画面跟着轨道变高、镜头让路，出去时回到默认', () => {
  const stages: Stage[] = [{ from: 10, to: 30, height: 20, push: 4 }]
  const track = new Track(stages, ASPECT, 1, -10)
  const dolly = new Dolly()
  dolly.placeAt(-10, track)
  near(dolly.height.value, DEFAULT_HEIGHT)
  // 镜头对着大的时直接放过去：画面高度落到位
  const snapped = new Dolly()
  snapped.placeAt(20, track)
  near(snapped.height.value, 20)
  near(snapped.push.value, 4)
  runUntil(dolly, track, 18)
  assert.ok(dolly.height.value > DEFAULT_HEIGHT + 5, `height = ${dolly.height.value}`)
  assert.ok(dolly.height.value <= 20)
  assert.ok(dolly.push.value > 2)
  runUntil(dolly, track, 36)
  run(dolly, track, 3)
  near(dolly.height.value, DEFAULT_HEIGHT, 0.05)
  near(dolly.push.value, 0, 0.05)
})

test('正在走着时滑到下一只、上一只：速度从当时的接着变，不停死；到点了停在那儿', () => {
  const track = new Track([], ASPECT)
  const forward = new Dolly()
  forward.placeAt(-10, track)
  run(forward, track, 4)
  const v0 = forward.v
  const frame = DEFAULT_HEIGHT * ASPECT
  // 下一只：头一帧速度和原来差不到一帧能变的那么多
  const target = forward.x + 2.5
  forward.glideTo(target, frame)
  forward.advance(DT, track, null, true)
  near(forward.v, v0, 3 * DT)
  let last = -Infinity
  while (forward.gliding) {
    forward.advance(DT, track, null, true)
    assert.ok(forward.x >= last, 'went backwards on the way forward')
    last = forward.x
  }
  // 滑到了：停在那儿，速度是 0（之后接着往前走是另一回事）
  near(forward.x, target, 1e-6)
  near(forward.v, 0, 1e-6)
  // 上一只：顺着惯性先走一小步再回头（十几厘米），不会冲出去
  const back = new Dolly()
  back.placeAt(-10, track)
  run(back, track, 4)
  const from = back.x
  back.glideTo(from - 2.5, frame)
  back.advance(DT, track, null, true)
  // 往回滑的那条曲线头一帧已经往回带了，但不到原来速度的二十分之一
  near(back.v, v0, v0 / 20)
  let farthest = from
  let turned = false
  while (back.gliding) {
    back.advance(DT, track, null, true)
    farthest = Math.max(farthest, back.x)
    if (back.x < from - 1) turned = true
  }
  assert.ok(farthest - from < 0.2, `${farthest - from}`)
  assert.ok(turned)
  near(back.x, from - 2.5, 1e-6)
  near(back.v, 0, 1e-6)
})

test('终点在眼前：镜头慢走到终点停下，停下时最后一只已经整个出了画面', () => {
  // 大的站在 10 到 60 减去半个画面：60 是它后缘出画面的那一点，也是队伍到哪儿为止
  const stage: Stage = { from: 10, to: 60, height: 30, push: 0 }
  const track = new Track([stage], ASPECT, 1, 0, stage.to)
  const dolly = new Dolly()
  dolly.placeAt(40, track)
  run(dolly, track, 40, track.end)
  near(dolly.x, track.end, 0.01)
  near(dolly.v, 0, 1e-3)
  const half = (dolly.height.value * ASPECT) / 2
  assert.ok(dolly.x - half >= stage.to - frameEdge(ASPECT), `${dolly.x - half}`)
})

test('滑动：上一只 / 下一只，到点了停在那儿，速度是 0', () => {
  const dolly = new Dolly()
  const track = new Track([], ASPECT)
  dolly.placeAt(0, track)
  dolly.glideTo(-6, DEFAULT_HEIGHT * ASPECT)
  assert.ok(dolly.gliding)
  run(dolly, track, 0.3)
  assert.ok(dolly.x < 0 && dolly.x > -6)
  run(dolly, track, 3, null, false)
  near(dolly.x, -6, 1e-6)
  near(dolly.v, 0, 1e-6)
  assert.ok(!dolly.gliding)
})

test('镜头走得和轨道算的一样：轨道说走多久，镜头就走多久，速度也贴着曲线', () => {
  const stages: Stage[] = [
    { from: 10, to: 30, height: 20, push: 0 },
    { from: 36, to: 60, height: 45, push: 0 },
  ]
  const dolly = new Dolly()
  const track = new Track(stages, ASPECT, 1, -40)
  dolly.placeAt(-40, track)
  run(dolly, track, 6)
  const from = dolly.x
  const planned = track.secondsBetween(from, from + 110)
  const elapsed = runUntil(dolly, track, from + 110)
  assert.ok(Math.abs(elapsed - planned) / planned < 0.01, `${elapsed} vs ${planned}`)
  near(dolly.v, track.speedAt(dolly.x), 0.01)
})

test('轨道说还有多久走到，镜头就真的走多久（吼叫的提前量按它算）', () => {
  const stages: Stage[] = [
    { from: 10, to: 30, height: 20, push: 0 },
    { from: 33, to: 50, height: 12, push: 0 },
    { from: 54, to: 80, height: 45, push: 0 },
  ]
  const track = new Track(stages, ASPECT, 1, -40)
  const dolly = new Dolly()
  dolly.placeAt(-40, track)
  run(dolly, track, 6)
  // 提前量取一个常见吼叫动作的一半左右
  const lead = 1.2
  for (let i = 0; i < 200; i++) {
    const target = dolly.x + lead * track.speedAt(dolly.x)
    // 同样的位置、速度、画面，再走一遍，量真的用了多久
    const probe = new Dolly()
    probe.placeAt(dolly.x, track)
    probe.height.value = dolly.height.value
    probe.push.value = dolly.push.value
    probe.v = dolly.v
    const planned = track.secondsBetween(dolly.x, target)
    const actual = runUntil(probe, track, target)
    assert.ok(Math.abs(actual - planned) / planned < 0.03, `${dolly.x.toFixed(1)}: ${actual} vs ${planned}`)
    dolly.advance(DT, track, null, true)
  }
})
