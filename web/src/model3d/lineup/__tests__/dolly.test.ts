// 镜头车的单测：node --test 跑，用项目里现成的 tsx（pnpm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Dolly } from '../dolly'
import { type Band, DEFAULT_HEIGHT, frameEdge } from '../frame'
import { FRAME_SECONDS, Track } from '../track'

const ASPECT = 2.46
const DT = 1 / 60
const cruise = (height: number) => (height * ASPECT) / FRAME_SECONDS
const near = (a: number, b: number, tolerance = 1e-3) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`)

/** 队伍里的一位：占 [left, right]，画面要多高、要让多少 */
const band = (left: number, right: number, height = DEFAULT_HEIGHT, push = 0): Band => ({
  left,
  right,
  base: DEFAULT_HEIGHT,
  height,
  push,
})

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
  const track = new Track([band(-40, 40)], ASPECT)
  dolly.placeAt(-10, track)
  dolly.advance(DT, track, null, true)
  assert.ok(dolly.v > 0)
  assert.ok(dolly.v < 0.1)
  run(dolly, track, 4)
  near(dolly.v, cruise(DEFAULT_HEIGHT))
  near(dolly.height, DEFAULT_HEIGHT)
  // 起步那三分之二秒大约只走了全程的一半
  const ramp = cruise(DEFAULT_HEIGHT) / 1.5
  near(dolly.x, -10 + 4 * cruise(DEFAULT_HEIGHT) - ramp / 2, 0.15)
})

test('停线：在线前正好停下，不越过去', () => {
  const dolly = new Dolly()
  const track = new Track([band(-40, 40)], ASPECT)
  run(dolly, track, 6, 10)
  assert.ok(dolly.x <= 10 + 0.02)
  near(dolly.x, 10, 0.02)
  near(dolly.v, 0, 1e-3)
})

test('暂停：减速停住，最远只到惯性滑到的地方', () => {
  const dolly = new Dolly()
  const track = new Track([band(-40, 40)], ASPECT)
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

test('大的：画面按轨道退远、让路，出了这一段回到这一批的标准；整段里高度都对得上轨道', () => {
  const track = new Track([band(0, 2), band(20, 40, 20, 4)], ASPECT)
  const dolly = new Dolly()
  dolly.placeAt(-10, track)
  near(dolly.height, DEFAULT_HEIGHT)
  // 镜头对着大的时直接放过去：画面高度和让路落到位
  const snapped = new Dolly()
  snapped.placeAt(30, track)
  near(snapped.height, 20)
  near(snapped.push, 4)
  // 一路走过去，高度和让路都是轨道按位置给的
  for (let i = 0; i < 500; i++) {
    dolly.advance(DT, track, null, true)
    near(dolly.height, track.heightAt(dolly.x), 1e-9)
    near(dolly.push, track.pushAt(dolly.x), 1e-9)
  }
  // 后面那段空地走完（画面比这一批的标准高多少，就留多宽）：画面回到这一批的标准，前后位置也是这一批的
  runUntil(dolly, track, 61)
  near(dolly.height, DEFAULT_HEIGHT, 1e-9)
  near(dolly.push, 4, 1e-9)
})

test('正在走着时滑到下一只、上一只：速度从当时的接着变，不停死；到点了停在那儿', () => {
  const track = new Track([band(-40, 40)], ASPECT)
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
  const stage = band(10, 60, 30)
  const track = new Track([stage], ASPECT, 1, stage.right + frameEdge(ASPECT))
  const dolly = new Dolly()
  dolly.placeAt(40, track)
  run(dolly, track, 40, track.end)
  // 一帧一帧刹车的：停在线后不到一帧走的那点距离
  near(dolly.x, track.end, 0.04)
  near(dolly.v, 0, 1e-3)
  const half = (dolly.height * ASPECT) / 2
  assert.ok(dolly.x - half >= stage.right - 1e-6, `${dolly.x - half}`)
})

test('滑动：上一只 / 下一只，到点了停在那儿，速度是 0', () => {
  const dolly = new Dolly()
  const track = new Track([band(-40, 40)], ASPECT)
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
  const track = new Track([band(0, 2), band(20, 40, 20), band(50, 70, 40)], ASPECT)
  const dolly = new Dolly()
  dolly.placeAt(-40, track)
  run(dolly, track, 6)
  const from = dolly.x
  const planned = track.secondsBetween(from, from + 120)
  const elapsed = runUntil(dolly, track, from + 120)
  assert.ok(Math.abs(elapsed - planned) / planned < 0.02, `${elapsed} vs ${planned}`)
  near(dolly.v, track.speedAt(dolly.x), 0.02)
})

test('轨道说还有多久走到，镜头就真的走多久（吼叫的提前量按它算）', () => {
  const track = new Track([band(0, 2), band(20, 40, 20), band(50, 60), band(80, 120, 45)], ASPECT)
  const dolly = new Dolly()
  dolly.placeAt(-40, track)
  run(dolly, track, 6)
  // 提前量取一个常见吼叫动作的一半左右
  const lead = 1.2
  for (let i = 0; i < 160; i++) {
    const target = dolly.x + lead * track.speedAt(dolly.x)
    // 同样的位置、速度，再走一遍，量真的用了多久
    const probe = new Dolly()
    probe.placeAt(dolly.x, track)
    probe.v = dolly.v
    const planned = track.secondsBetween(dolly.x, target)
    const actual = runUntil(probe, track, target)
    assert.ok(Math.abs(actual - planned) / planned < 0.03, `${dolly.x.toFixed(1)}: ${actual} vs ${planned}`)
    dolly.advance(DT, track, null, true)
  }
})
