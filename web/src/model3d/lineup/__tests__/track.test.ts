// 轨道的单测：node --test 跑，用项目里现成的 tsx（pnpm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  type Band,
  type Camera,
  rootBeside,
  DEFAULT_HEIGHT,
  frameEdge,
  GIGANTAMAX_HEIGHT,
  type ModelFrame,
  modelFrame,
  roomBetween,
} from '../frame'
import { FRAME_SECONDS, Track } from '../track'

const ASPECT = 2.46
const cruise = (height: number) => (height * ASPECT) / FRAME_SECONDS
const near = (a: number, b: number, tolerance = 1e-6) => assert.ok(Math.abs(a - b) <= tolerance, `${a} ≠ ${b}`)

/** 队伍里的一位：占 [left, right]，画面要多高、要让多少，按哪一批的标准画面 */
const band = (left: number, right: number, height = DEFAULT_HEIGHT, push = 0, base = DEFAULT_HEIGHT): Band => ({
  left,
  right,
  base,
  height,
  push,
})

/** 排位用的那一只：左右各伸出 half 米（关于原点对称）、画面要多高、和隔壁留多少 */
const frame = (half: number, height = DEFAULT_HEIGHT, gap = 0.5, base = DEFAULT_HEIGHT): ModelFrame => ({
  minX: -half,
  maxX: half,
  base,
  height,
  push: 0,
  lift: 0,
  gap,
})

/** 排位时前一只那一侧：边、空地、镜头的需要 */
const beside = (edge: number, height = DEFAULT_HEIGHT, push = 0, gap = 0.5) => ({ edge, gap, height, push })

/** 默认画面的需要 */
const DEFAULT_CAMERA: Camera = { height: DEFAULT_HEIGHT, push: 0 }

/** 最后一只后面的空地：从默认画面缓到它那么大 */
const trailOf = (height: number) => roomBetween(DEFAULT_CAMERA, { height, push: 0 }, ASPECT)

/** 对 1/速度做数值积分，用来核对 secondsBetween */
function numericSeconds(track: Track, from: number, to: number): number {
  const step = 0.002
  let t = 0
  for (let x = from; x < to; x += step) {
    const d = Math.min(step, to - x)
    t += d / track.speedAt(x + d / 2)
  }
  return t
}

/** 画面高度在 `x` 处每米变多少 */
const slope = (track: Track, x: number, dx = 1e-3) => (track.heightAt(x + dx) - track.heightAt(x - dx)) / (2 * dx)

test('没有大的：画面一直是默认的，匀速，时间是距离除以速度', () => {
  const track = new Track([band(0, 2)], ASPECT)
  near(track.heightAt(-100), DEFAULT_HEIGHT)
  near(track.heightAt(1000), DEFAULT_HEIGHT)
  near(track.speedAt(37), cruise(DEFAULT_HEIGHT))
  near(track.secondsBetween(0, 10), 10 / cruise(DEFAULT_HEIGHT))
  near(track.secondsBetween(5, 5), 0)
})

test('没有队伍：画面一直是默认的，也数得出时间', () => {
  const track = new Track([], ASPECT)
  near(track.heightAt(12), DEFAULT_HEIGHT)
  near(track.speedAt(-8), cruise(DEFAULT_HEIGHT))
  near(track.secondsBetween(-8, 12), 20 / cruise(DEFAULT_HEIGHT))
})

test('过大的：退远在它前面那段空地里走完，回来在它后面那段走完', () => {
  // 一般大小的一只占 0..2，大的占 20..40：2..20 是两只之间的空地，40..40+trail 是它后面的
  const track = new Track([band(0, 2), band(20, 40, 20)], ASPECT)
  const trail = trailOf(20)
  // 上一只的后缘还在中线右边时画面不动
  near(track.heightAt(1.9), DEFAULT_HEIGHT)
  // 它的前缘到中线时画面正好到位
  near(track.heightAt(20), 20)
  // 它在正中的整段时间里画面定住
  for (let x = 20; x <= 40; x += 0.25) near(track.heightAt(x), 20)
  // 后缘离开中线起开始回来，后面那段空地走完时回到默认
  near(track.heightAt(40), 20)
  assert.ok(track.heightAt(40 + trail / 2) < 20 && track.heightAt(40 + trail / 2) > DEFAULT_HEIGHT)
  near(track.heightAt(40 + trail), DEFAULT_HEIGHT)
})

test('两端都是缓动：两头的变化速度是 0，中间最快', () => {
  const from = 2
  const to = 20
  const track = new Track([band(0, 2), band(20, 40, 20)], ASPECT)
  const span = 20 - DEFAULT_HEIGHT
  const straight = span / (to - from)
  // 两头百分之一的地方几乎没动
  assert.ok(Math.abs(track.heightAt(from + 0.01) - DEFAULT_HEIGHT) < span * 0.01)
  assert.ok(Math.abs(track.heightAt(to - 0.01) - 20) < span * 0.01)
  // 两头的斜率接近 0，中间比直线快将近一倍
  assert.ok(slope(track, from + 0.005) < straight * 0.02, `${slope(track, from + 0.005)}`)
  assert.ok(slope(track, to - 0.005) < straight * 0.02, `${slope(track, to - 0.005)}`)
  near(slope(track, (from + to) / 2), (span * 1.875) / (to - from), 1e-3)
})

test('每只在画面正中的整段时间里，画面高度和让路都不变', () => {
  const bands = [band(0, 2), band(20, 40, 20), band(50, 52), band(70, 90, 32, 3), band(100, 104)]
  const track = new Track(bands, ASPECT)
  for (const b of bands) {
    for (let x = b.left; x <= b.right; x += 0.25) {
      near(track.heightAt(x), track.heightAt(b.left))
      near(track.pushAt(x), track.pushAt(b.left))
    }
  }
  // 让路确实在空地里缓过去了：上一只后缘离开中线时还是 0，这一只前缘到中线时到位
  near(track.pushAt(52), 0)
  near(track.pushAt(70), 3)
  assert.ok(track.pushAt(61) > 0 && track.pushAt(61) < 3)
})

test('两只大的挨着：中间的空地就是缓动的那一段，直接从这一只缓到下一只，不先缩回默认', () => {
  const track = new Track([band(0, 20, 20), band(36, 60, 32)], ASPECT)
  near(track.heightAt(20), 20)
  near(track.heightAt(36), 32)
  for (let x = 20; x <= 36; x += 0.25) {
    const height = track.heightAt(x)
    assert.ok(height >= 20 - 1e-9 && height <= 32 + 1e-9, `${x}: ${height}`)
  }
  // 一样高的两只挨着：中间根本不用推拉
  const same = new Track([band(0, 20, 20), band(36, 60, 20)], ASPECT)
  for (let x = 20; x <= 36; x += 0.5) near(same.heightAt(x), 20)
})

test('横移速度跟着画面宽走：缓动那一段里跟着画面连着变，不会跳', () => {
  const track = new Track([band(0, 2), band(20, 40, 20)], ASPECT)
  near(track.speedAt(2), cruise(DEFAULT_HEIGHT))
  near(track.speedAt(20), cruise(20))
  let last = 0
  for (let x = 2; x <= 20; x += 0.25) {
    const speed = track.speedAt(x)
    assert.ok(speed >= last - 1e-9, `${x}: ${speed} < ${last}`)
    last = speed
  }
})

test('时间和对 1/速度的数值积分对得上，而且一路单调', () => {
  const track = new Track([band(0, 2), band(20, 40, 20), band(50, 70, 32)], ASPECT)
  const exact = track.secondsBetween(-10, 90)
  const numeric = numericSeconds(track, -10, 90)
  assert.ok(Math.abs(exact - numeric) / numeric < 1e-4, `${exact} vs ${numeric}`)
  let last = -1
  for (let x = -10; x <= 90; x += 0.5) {
    const t = track.secondsBetween(-10, x)
    assert.ok(t > last, `not monotonic at ${x}`)
    last = t
  }
})

test('速度倍率：速度乘几，走完一段的时间跟着短', () => {
  const bands = [band(0, 2), band(20, 40, 20)]
  const one = new Track(bands, ASPECT, 1)
  const two = new Track(bands, ASPECT, 2)
  near(two.speedAt(5), 2 * one.speedAt(5))
  near(two.speedAt(25), 2 * one.speedAt(25))
  assert.ok(two.secondsBetween(0, 48) < one.secondsBetween(0, 48))
})

test('终点：最后一只整个出了默认画面之后的头一个整米', () => {
  // 没说队伍到哪儿为止：没有终点
  assert.equal(new Track([], ASPECT).end, null)
  assert.equal(new Track([], ASPECT, 1, 60.3).end, 61)
  // 最后一只自己要退远：它后缘出画面时画面还在往回缩，镜头多走一段、等缩完
  const giant = new Track([band(10, 60, 30)], ASPECT, 1, 60)
  assert.ok(Number.isInteger(giant.end) && giant.end > 61, `${giant.end}`)
  near(giant.heightAt(giant.end - 0.01), DEFAULT_HEIGHT)
})

test('队伍两头：镜头停在这一批的画面和前后位置上，起点、终点上的精灵球就在镜头正前方', () => {
  const base = GIGANTAMAX_HEIGHT
  // 一只特别高的：外面还是这一批的标准，走进它前面那段空地才退到它要的高度
  const track = new Track([band(-30, -10, base * 2, 8, base)], ASPECT, 1, 60)
  near(track.heightAt(-200), base)
  near(track.pushAt(-200), 8)
  near(track.heightAt(-30), base * 2)
  near(track.pushAt(-30), 8)
  // 队伍后面：又回到这一批的标准
  near(track.heightAt(200), base)
  near(track.pushAt(200), 8)
})

test('两只之间留的空地：和两只的相机差成正比，和绝对大小无关', () => {
  const twice = { height: 2 * DEFAULT_HEIGHT, push: 0 }
  // 一样大的紧挨着
  near(roomBetween(DEFAULT_CAMERA, DEFAULT_CAMERA, ASPECT), 0)
  // 差多少画面半宽，就留多宽
  near(roomBetween(DEFAULT_CAMERA, twice, ASPECT), frameEdge(ASPECT))
  near(roomBetween(DEFAULT_CAMERA, { height: 1.5 * DEFAULT_HEIGHT, push: 0 }, ASPECT), frameEdge(ASPECT) / 2)
  // 两只都很大、只差一点：留的也只是那一点
  const huge = { height: 8 * DEFAULT_HEIGHT, push: 0 }
  const huger = { height: 9 * DEFAULT_HEIGHT, push: 0 }
  near(roomBetween(huge, huger, ASPECT), frameEdge(ASPECT))
  // 要让路的差也算进去（前后挪不显眼，按一半算）
  near(roomBetween(DEFAULT_CAMERA, { height: DEFAULT_HEIGHT, push: 3 }, ASPECT), 1.5)
})

test('排位：根（模型原点）落在整米上，往右取上一个整米，往左取下一个', () => {
  near(rootBeside(beside(2), frame(1), 1, ASPECT), 4)
  near(rootBeside(beside(2.3), frame(1), 1, ASPECT), 5)
  near(rootBeside(beside(0), frame(1), -1, ASPECT), -2)
  near(rootBeside(beside(0.3), frame(1), -1, ASPECT), -2)
})

test('排位：包围盒偏向一边时，按相对原点的实际左右缘决定根落在哪个整米', () => {
  // 根在 0，左边只伸 0.5、右边伸到 1.5（像尾巴很长的超级雷丘Y）
  const lopsided: ModelFrame = {
    minX: -0.5,
    maxX: 1.5,
    base: DEFAULT_HEIGHT,
    height: DEFAULT_HEIGHT,
    push: 0,
    lift: 0,
    gap: 0.5,
  }
  // 往右：前一只右侧 2 + 两边空地 1，下一只左缘要 ≥ 3；左缘 = 根 - 0.5，所以根最小 3.5 → 取 4
  near(rootBeside(beside(2), lopsided, 1, ASPECT), 4)
  // 往左：前一只左侧 0 - 两边空地 1，下一只右缘要 ≤ -1；右缘 = 根 + 1.5，所以根最大 -2.5 → 取 -3
  near(rootBeside(beside(0), lopsided, -1, ASPECT), -3)
})

test('排位：中间的空地按两只的相机差留，连续几只大的之间不用各留一大段', () => {
  // 一样大的：只留普通的空地
  near(rootBeside(beside(2), frame(1), 1, ASPECT), 4)
  // 一般大小的后面跟着画面两倍高的：留出画面半宽要变的那一段
  near(rootBeside(beside(2), frame(1, 2 * DEFAULT_HEIGHT), 1, ASPECT), 12)
  // 反着来也一样
  near(rootBeside(beside(2, 2 * DEFAULT_HEIGHT), frame(1), 1, ASPECT), 12)
  // 两只都很大、差不多大：只留差的那一点
  const room = roomBetween({ height: 2 * DEFAULT_HEIGHT, push: 0 }, { height: 2.1 * DEFAULT_HEIGHT, push: 0 }, ASPECT)
  near(
    rootBeside(beside(2, 2 * DEFAULT_HEIGHT), frame(1, 2.1 * DEFAULT_HEIGHT), 1, ASPECT),
    Math.ceil(2 + 0.5 + 0.5 + room + 1 - 1e-6),
  )
  // 往左排：空地照样留（0.5 + 0.5 的空地 + 画面半宽的差 + 一半宽）
  near(rootBeside(beside(0, 2 * DEFAULT_HEIGHT), frame(1), -1, ASPECT), -10)
})

test('量出来的一只：画面多高装得下它，又宽又扁的按宽度定，矮的按标准画面，深模型给名牌留地面', () => {
  const big = modelFrame({ min: [-1, 0, -2], max: [1, 10, 2] }, ASPECT, 2.9)
  near(big.height, 10 / 0.72)
  near(big.base, DEFAULT_HEIGHT)
  near(big.minX, -1)
  near(big.maxX, 1)
  near(big.push, 0)
  near(big.gap, 0.3)
  // 比标准画面矮的：还是标准画面那么高，镜头不会为它推近
  const small = modelFrame({ min: [-0.5, 0, -4], max: [0.5, 1.5, 0] }, ASPECT, 2.9)
  near(small.height, DEFAULT_HEIGHT)
  near(small.push, 4 - 2.9)
  // 又宽又扁的：宽度也要装得下
  const flat = modelFrame({ min: [-9, 0, 0], max: [9, 1, 1] }, ASPECT, 2.9)
  near(flat.height, 18 / (0.72 * ASPECT))
  // 相对根不对称的包围盒：左右范围原样留着，不折成以根为中心的半宽
  const lopsided = modelFrame({ min: [-0.5, 0, -1], max: [1.5, 1, 1] }, ASPECT, 2.9)
  near(lopsided.minX, -0.5)
  near(lopsided.maxX, 1.5)
  near(lopsided.gap, 0.3)
  // 像大钢蛇：身体伸向镜头 5.85 米。只按高度/宽度算只要约 6.8 米高，但脚前的名牌放不下；镜头要退到约 12.53 米
  const deep = modelFrame({ min: [-2.568, 0, -2.005], max: [2.028, 4.897, 5.85] }, ASPECT, 2.9)
  near(deep.height, 12.526292, 1e-5)
  assert.ok(deep.height > 4.897 / 0.72)
  // 同样的大小、但不朝镜头伸出来的：不用为名牌多退
  const upright = modelFrame({ min: [-2.568, 0, -2.005], max: [2.028, 4.897, 0] }, ASPECT, 2.9)
  near(upright.height, 4.897 / 0.72)
})

test('同一批的前后位置：一样深、也一起站齐，镜头在它们之间不用前后挪', () => {
  const base = GIGANTAMAX_HEIGHT
  const shallow = modelFrame({ min: [-1, 0, -1], max: [1, 30, 5] }, ASPECT, 2.9, base)
  const deep = modelFrame({ min: [-1, 0, -18], max: [1, 30, 5] }, ASPECT, 2.9, base)
  // 背后伸得深浅不一样的两只：还是站在同一个前后位置上
  assert.ok(shallow.push > 0)
  near(shallow.push, deep.push)
  // 比这一批的标准还伸得出的：自己再往前挪
  const deeper = modelFrame({ min: [-1, 0, -40], max: [1, 30, 5] }, ASPECT, 2.9, base)
  assert.ok(deeper.push > shallow.push)
  // 一般大小的那一批：地面本来就够深，一只都不用挪
  near(modelFrame({ min: [-1, 0, -2], max: [1, 3, 1] }, ASPECT, 2.9).push, 0)
  // 整段走过去，让路也是定住的
  const track = new Track(
    [
      band(-20, 0, base, shallow.push, base),
      band(2, 22, base, shallow.push, base),
      band(24, 44, base, shallow.push, base),
    ],
    ASPECT,
  )
  for (let x = -20; x <= 44; x += 0.5) near(track.pushAt(x), shallow.push)
})

test('同一批的标准画面：矮的几只也停在同一个距离上，只有比标准还高的才再退远', () => {
  const base = GIGANTAMAX_HEIGHT
  near(base, 10 * DEFAULT_HEIGHT)
  const tall = (top: number) => modelFrame({ min: [-1, 0, 0], max: [1, top, 1] }, ASPECT, 2.9, base)
  // 这一批里小的、中等的：都停在标准画面上
  near(tall(3).height, base)
  near(tall(30).height, base)
  near(tall(40).height, base)
  // 高过标准画面的：才按它自己要的高度退远
  near(tall(54).height, 54 / 0.72)
  // 差不多大的两只：中间不用留空地（不用推拉），紧挨着排
  near(roomBetween(tall(20), tall(30), ASPECT), 0)
  near(rootBeside(beside(2, base), frame(1, base), 1, ASPECT), 4)
  // 一路走过去画面定在标准画面上
  const track = new Track(
    [band(-20, 0, base, 0, base), band(2, 22, base, 0, base), band(24, 44, base, 0, base)],
    ASPECT,
  )
  for (let x = -20; x <= 44; x += 0.5) near(track.heightAt(x), base)
})
