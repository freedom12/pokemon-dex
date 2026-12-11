// ─── 大小对比的轨道：镜头沿着队伍该怎么走 ──────────────────────────────────────
//
// 每只宝可梦站在队伍（x 轴）上的一个位置，镜头沿着队伍从左往右走。走到某个位置时画面该多高、镜头该往前让多少、
// 横移该多快，只看走到哪儿，和怎么走到这儿无关。所以先把排好的队伍算成几个位置的函数（Track）：
//
//   画面高度  在场的大的里最高的。“在场上”从前缘进默认画面起、到后缘出去止，两头离它的中间一样远，退远和
//            回到默认因此对称。马上又有大的要进场时，画面只落到它那么高，不先缩回去再退出来。
//   横移速度  走完一个画面宽用 FRAME_SECONDS 秒，所以和画面宽成正比。画面要变的地方镜头放慢：从变化的那一点
//            起刹车到默认速度的 ZOOM_SLOW，放慢到弹簧把推拉走完，再提速。前一处还没提完速后一处又来了，就从
//            当时的速度接着刹。
//   时间      对速度积分。吼叫的时机直接用这里算出的时间。
//
// 镜头车（dolly.ts）只是追这条速度曲线，所以“镜头实际怎么走”和“算出来还要多久”是同一个模型。
//
// 文件后面是排位用的几个数：一只站多宽、大的前后多留多少空地。留多少也是照着上面镜头怎么走来定的。
//
// 这里不依赖渲染器，用 Node 自带的测试器就能测（__tests__）。

import type { ModelExtent } from './modelSource'

/** 默认的画面高度，米：图鉴身高居中的宝可梦（1.3 米上下）占五分之一 */
export const DEFAULT_HEIGHT = 6.5
/** 走完一个画面宽用这么多秒：进画、到正中、出画各一半 */
export const FRAME_SECONDS = 8
/** 画面还在推拉时横移放慢到默认速度的这么多：推拉和横移叠在一起就是那种来回猛推的感觉 */
const ZOOM_SLOW = 0.5
/** 差价剩得比这么多（比例）还多，就算还在推拉 */
const ZOOM_TAIL = 0.15
/** 大的一只出画后这么久之内又有大的一只要进场，画面就不先缩回去，最多缩到它那么高 */
const HOLD = 1.5
/** 弹簧的快慢（临界阻尼，1/秒）：差价越大越慢，超出去的倍数取对数再放慢 */
const EASE = 8
const EASE_LOG = 0.9
/** 横移加减速的下限，米/秒²；实际按眼前较快的那个速度的 1.5 倍算 */
export const ACCEL = 1.2
/** 一只要退远才装得下的宝可梦占画面高度的比例，和画面高度（米）的范围 */
const FILL = 0.72
const MIN_HEIGHT = 0.5
const MAX_HEIGHT = 90
/** 大的后面除了默认画面的一半和刹车的那一段，再留这么多：推拉那一下横移走过的，加上吼叫的提前量 */
const ROOM_AFTER = 2

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

// ─── 弹簧 ─────────────────────────────────────────────────────────────────────

/** 跟着目标走的数：它现在的值和变化的速度 */
export interface Spring {
  value: number
  vel: number
}

/** 临界阻尼的弹簧走一帧：跟着目标走，起停都没有速度突变 */
export function stepSpring(s: Spring, target: number, dt: number, rate: number): void {
  const x = s.value - target
  const b = s.vel + rate * x
  const e = Math.exp(-rate * dt)
  s.value = target + (x + b * dt) * e
  s.vel = (s.vel - rate * b * dt) * e
  // 到了就停下，不留一点看不见的余势
  if (Math.abs(s.value - target) < 1e-3 && Math.abs(s.vel) < 1e-3) {
    s.value = target
    s.vel = 0
  }
}

/** 弹簧的快慢：差价是默认画面高度的 `zoom` 倍时，超极巨那种六倍左右的约 1.3 秒走到九成 */
export function springRate(zoom: number): number {
  return EASE / (1 + EASE_LOG * Math.log(Math.max(zoom, 1)))
}

/** 临界阻尼的弹簧从静止出发：差价还剩 `k` 倍时已经走了多久 */
function settling(rate: number, k: number): number {
  if (k >= 1) return 0
  const log = Math.log(1 / k)
  // (1 + u) e^-u = k 没有闭式；u = log + ln(1 + u)，迭代几次就够
  let u = log
  for (let i = 0; i < 6; i++) u = log + Math.log(1 + u)
  return u / rate
}

/** 画面从 `from` 变到 `to`（高度或让路，米）之后横移要放慢多久：弹簧把差价走到只剩 `near` 为止。差得比 `near` 还少就不用放慢 */
function slowSeconds(from: number, to: number, near: number, rate: number): number | null {
  const left = Math.abs(to - from)
  return left <= near ? null : settling(rate, near / left)
}

// ─── 速度 ─────────────────────────────────────────────────────────────────────

/** 画面 `height` 这么高时横移的巡航速度，米/秒 */
function cruise(height: number, aspect: number, speed: number): number {
  return (height * aspect * speed) / FRAME_SECONDS
}

/** 从 `from` 这个速度换到 `to`：要多久、走多远。加减速都按眼前较快的那个的 1.5 倍算 */
function shift(from: number, to: number): { time: number; distance: number } {
  const time = Math.abs(to - from) / (1.5 * Math.max(from, to))
  return { time, distance: ((from + to) / 2) * time }
}

// ─── 轨道 ─────────────────────────────────────────────────────────────────────

/** 一只要退远才装得下的在场上的一段路（队伍坐标）：前缘进了默认画面起，后缘出去止 */
export interface Stage {
  from: number
  to: number
  /** 装得下它的画面高度，米 */
  height: number
  /** 为了不钻进它背后，镜头要往前让多少，米 */
  push: number
}

/** 从 `x` 起是 `value`，到下一段的起点止 */
interface Level {
  x: number
  value: number
}

/** 速度的一段：`x0` 到 `x1` 之间是匀加速（两头一样就是匀速）。加速度按两头里较快的那个的 1.5 倍算，和镜头车的加减速上限是同一个式子 */
interface Run {
  x0: number
  x1: number
  v0: number
  v1: number
}

/** 进场、退场点，从左到右 */
function marks(stages: Stage[]): number[] {
  return [...new Set(stages.flatMap((stage) => [stage.from, stage.to]))].sort((a, b) => a - b)
}

/** `x` 处的值：起点在 `x` 左边（或正上）的最后一段 */
function valueAt(levels: Level[], x: number): number {
  let lo = 0
  let hi = levels.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (levels[mid].x <= x) lo = mid
    else hi = mid - 1
  }
  return levels[lo].value
}

/** `x` 左边一点的值 */
function valueBefore(levels: Level[], x: number): number {
  let value = levels[0].value
  for (const level of levels) {
    if (level.x >= x) break
    value = level.value
  }
  return value
}

/** 在场的里面 `pick` 最大的：每到一个进场、退场点重算一次 */
function envelope(stages: Stage[], pick: (stage: Stage) => number, base: number): Level[] {
  const levels: Level[] = [{ x: -Infinity, value: base }]
  for (const x of marks(stages)) {
    let value = base
    for (const stage of stages) {
      if (stage.from <= x && x < stage.to) value = Math.max(value, pick(stage))
    }
    if (value !== levels[levels.length - 1].value) levels.push({ x, value })
  }
  return levels
}

/** 画面高度：和 envelope 一样，只是要往下落的时候先看一眼前头（见文件头） */
function heightLevels(stages: Stage[], aspect: number, speed: number): Level[] {
  const levels: Level[] = [{ x: -Infinity, value: DEFAULT_HEIGHT }]
  for (const x of marks(stages)) {
    const current = levels[levels.length - 1].value
    let next = DEFAULT_HEIGHT
    let coming = DEFAULT_HEIGHT
    // 这么久的路面上又要进场的
    const look = x + HOLD * cruise(current, aspect, speed)
    for (const stage of stages) {
      if (stage.from <= x && x < stage.to) next = Math.max(next, stage.height)
      else if (x < stage.from && stage.from <= look) coming = Math.max(coming, stage.height)
    }
    // 要往下落的，只落到马上要进场的那一个那么高
    if (next < current) next = Math.max(next, Math.min(coming, current))
    if (next !== current) levels.push({ x, value: next })
  }
  return levels
}

/** 一次提速：从 `from` 那一点、`v0` 这个速度提到 `target`，走 `distance` 这么远 */
interface Rise {
  from: number
  v0: number
  target: number
  distance: number
}

function speedOnRise(rise: Rise, x: number): number {
  const k = (x - rise.from) / rise.distance
  return Math.sqrt(rise.v0 * rise.v0 + (rise.target * rise.target - rise.v0 * rise.v0) * k)
}

/**
 * 横移速度的每一段：从左往右，一处一处看画面高度和让路在哪儿变。变了就从镜头当时实际的速度处理：刹到放慢的
 * 速度，放慢到弹簧把差价走完（刹车那一下弹簧已经在走了），再提到新的巡航速度。前一处还没提完速后一处又来了，
 * 就从当时的速度接着刹；已经放慢着的只把等待接下去。差得很少的不放慢，直接换速度
 *
 * `end` 是路线的终点：离得这么近，提了速也来不及刹住，就不提了，放慢着一直走到头
 */
function speedRuns(
  heights: Level[],
  pushes: Level[],
  aspect: number,
  speed: number,
  from: number,
  end: number | null,
): { runs: Run[]; lastHold: number | null } {
  const slow = cruise(DEFAULT_HEIGHT, aspect, speed) * ZOOM_SLOW
  const runs: Run[] = []
  // 最后一个放慢窗口等到哪儿：弹簧把差价走完的地方
  let lastHold: number | null = null
  let at = from
  let v = cruise(DEFAULT_HEIGHT, aspect, speed)
  const put = (x1: number, v1: number): void => {
    x1 = Math.max(x1, at)
    if (x1 > at || v1 !== v) runs.push({ x0: at, x1, v0: v, v1 })
    at = x1
    v = v1
  }
  // 放慢到 `hold` 为止（没在放慢时是 null），之后按 `rise` 提速
  let hold: number | null = null
  let rise: Rise | null = null
  // 把前面的放慢、提速走到 `x`，前面的匀速段也在这儿收尾
  const advance = (x: number): void => {
    if (hold !== null) {
      if (x <= hold) {
        put(x, slow)
        return
      }
      put(hold, slow)
      hold = null
    }
    const r = rise
    if (r) {
      const end = r.from + r.distance
      put(Math.min(x, end), x < end ? speedOnRise(r, x) : r.target)
      if (x >= end) rise = null
    }
    put(x, v)
  }
  const everyX = [...heights, ...pushes]
    .map((level) => level.x)
    .filter(Number.isFinite)
    .sort((a, b) => a - b)
    .filter((x, i, all) => i === 0 || x > all[i - 1])
  for (const x of everyX) {
    advance(x)
    const h0 = valueBefore(heights, x)
    const h1 = valueAt(heights, x)
    const p0 = valueBefore(pushes, x)
    const p1 = valueAt(pushes, x)
    // 让路的差价折成和高度同一个标准：两米以上才算还在推拉
    const heightWait = slowSeconds(
      h0,
      h1,
      ZOOM_TAIL * (h1 > h0 ? h1 : h1 / (1 - ZOOM_TAIL)),
      springRate(Math.max(h0, h1) / DEFAULT_HEIGHT),
    )
    const pushWait = slowSeconds(p0, p1, 2, springRate(1 + Math.max(p0, p1) / DEFAULT_HEIGHT))
    const after = cruise(h1, aspect, speed)
    const wait = Math.max(heightWait ?? 0, pushWait ?? 0)
    if (wait > 0) {
      if (hold !== null) {
        hold = Math.max(hold, x + slow * wait)
        rise = { from: hold, v0: slow, target: after, distance: shift(slow, after).distance }
      } else {
        rise = null
        const brake = shift(v, slow)
        put(x + brake.distance, slow)
        hold = at + slow * Math.max(0, wait - brake.time)
        rise = { from: hold, v0: slow, target: after, distance: shift(slow, after).distance }
      }
    } else if (hold !== null) {
      rise = { from: hold, v0: slow, target: after, distance: shift(slow, after).distance }
    } else if (after !== v || rise) {
      rise = { from: x, v0: v, target: after, distance: shift(v, after).distance }
    }
    if (hold !== null && rise) {
      lastHold = hold
      if (end !== null && end < rise.from + rise.distance + shift(rise.target, 0).distance) {
        hold = end
        rise = null
      }
    }
  }
  advance(Infinity)
  put(Infinity, v)
  return { runs, lastHold }
}

/** 队伍这条线上，镜头该怎么走：全是位置的函数，由在场的大的（Stage）算出来 */
export class Track {
  private readonly heights: Level[]
  private readonly pushes: Level[]
  private readonly runs: Run[]
  /** 走到每一段速度的起点各用了多久 */
  private readonly times: number[]
  /**
   * 路线的终点：最后一只整个出了默认画面之后的头一个整米，镜头到这儿停住。最后一只是大的话，它退出画面时
   * 画面还在往回缩，就等到缩完；队伍到哪儿为止还不知道（没给 `tail`）时为 null
   */
  readonly end: number | null

  /** `near` 是镜头现在的大概位置：轨道从它左边的某一点铺起，左边的按默认画面算 */
  constructor(
    stages: Stage[],
    private readonly aspect: number,
    private readonly speed = 1,
    near = 0,
    tail: number | null = null,
  ) {
    this.heights = heightLevels(stages, aspect, speed)
    this.pushes = envelope(stages, (stage) => stage.push, 0)
    const from = Math.min(near, ...stages.map((stage) => stage.from)) - 50
    const draft = speedRuns(this.heights, this.pushes, aspect, speed, from, null)
    this.end = tail === null ? null : Math.ceil(Math.max(tail, draft.lastHold ?? tail) - 1e-6)
    // 知道终点在哪儿了再铺一遍：最后那一段不再提速
    this.runs =
      this.end === null ? draft.runs : speedRuns(this.heights, this.pushes, aspect, speed, from, this.end).runs
    // 走到每一段的起点各用了多久；最后一段铺到无穷远，用不着它的用时
    let t = 0
    this.times = this.runs.map((run) => {
      const at = t
      t += Number.isFinite(run.x1) ? this.secondsInRun(run, run.x1) : 0
      return at
    })
  }

  /** 走到 `x` 时画面该多高，米 */
  heightAt(x: number): number {
    return valueAt(this.heights, x)
  }

  /** 走到 `x` 时镜头该往前让多少，米 */
  pushAt(x: number): number {
    return valueAt(this.pushes, x)
  }

  /** 走到 `x` 时横移该多快，米/秒 */
  speedAt(x: number): number {
    const run = this.runAt(x)
    return Math.sqrt(this.speedSquared(run, x))
  }

  /** `x` 所在的这一段速度里较快的那个：镜头车按它的 1.5 倍加减速，正好追得上这一段 */
  paceAt(x: number): number {
    const run = this.runAt(x)
    return Math.max(run.v0, run.v1)
  }

  /** 从 `from` 这儿走到 `to` 要多久，秒 */
  secondsBetween(from: number, to: number): number {
    return this.secondsAt(to) - this.secondsAt(from)
  }

  /** 画面 `height` 这么高时横移的巡航速度，米/秒 */
  cruiseOf(height: number): number {
    return cruise(height, this.aspect, this.speed)
  }

  /** `x` 落在哪一段速度里 */
  private runAt(x: number): Run {
    let i = 0
    for (let k = 0; k < this.runs.length && this.runs[k].x0 <= x; k++) i = k
    return this.runs[i]
  }

  /** 这一段里走到 `x` 处速度的平方：匀加速时它和走过的距离成正比。最后一段铺到无穷远，没有终点 */
  private speedSquared(run: Run, x: number): number {
    const k = Number.isFinite(run.x1) ? clamp((x - run.x0) / (run.x1 - run.x0), 0, 1) : 0
    return run.v0 * run.v0 + (run.v1 * run.v1 - run.v0 * run.v0) * k
  }

  /** 从这一段的起点走到 `x` 要多久：匀速是距离除以速度；匀加速是速度差除以加速度（速度的平方和距离成正比） */
  private secondsInRun(run: Run, x: number): number {
    const v = Math.sqrt(this.speedSquared(run, x))
    if (run.v0 === run.v1) return (x - run.x0) / run.v0
    return ((v - run.v0) * 2 * (run.x1 - run.x0)) / (run.v1 * run.v1 - run.v0 * run.v0)
  }

  private secondsAt(x: number): number {
    let i = 0
    for (let k = 0; k < this.runs.length && this.runs[k].x0 <= x; k++) i = k
    return this.times[i] + this.secondsInRun(this.runs[i], x)
  }
}

// ─── 排位用的数 ───────────────────────────────────────────────────────────────

/** 默认画面的一半有多宽，米 */
export function frameEdge(aspect: number): number {
  return (DEFAULT_HEIGHT * aspect) / 2
}

/** 一只宝可梦量出来的尺寸，和由它定下的：在队伍里占多宽、画面多高才装得下它 */
export interface ModelFrame {
  /** 包围盒沿着队伍方向的一半宽 */
  half: number
  /** 包围盒的中心相对模型原点的偏移：队伍里对齐的是中心 */
  offset: number
  /** 装得下它的画面高度，米 */
  height: number
  /** 背后会进到转角里的，朝镜头挪多少 */
  push: number
  /** 包围盒的最低点在地面以下多深：模型抬高这些，不陷进地面 */
  lift: number
  /** 和挨着的那一只之间留多少空地：跟着体型走，但不无限放大 */
  gap: number
  /** 要退远才装得下的，前面多留的空地：它进画到镜头开始退远的那一段；不用退远时为 0 */
  before: number
  /** 要退远才装得下的，后面多留的空地：镜头退回来的那一段；不用退远时为 0 */
  after: number
}

/**
 * 量出来的一只（待机全程的包围盒）该占多宽、画面多高才装得下它。要退远才装得下的前后多留空地，跟它要退多远
 * 成正比：画面比默认高出一半就留一半，高出一倍就是满额。
 *   前面  默认画面的一半（减去两边的空地）：它的前缘进画时，前一只正好让开中线，镜头当场开始退远
 *   后面  默认画面的一半（后缘出画才开始回）加上刹下来的那一段，再留推拉走过的和吼叫的提前量
 */
export function modelFrame(extent: ModelExtent, aspect: number, floorDepth: number): ModelFrame {
  const spanX = extent.max[0] - extent.min[0]
  const top = Math.max(extent.max[1], 0.1)
  // 高的决定画面多高；又宽又扁的还要放得下它的宽度
  const height = Math.max(clamp(top / FILL, MIN_HEIGHT, MAX_HEIGHT), spanX / (FILL * aspect))
  const pull = height > DEFAULT_HEIGHT ? clamp(height / DEFAULT_HEIGHT - 1, 0, 1) : 0
  const brake = shift(cruise(height, aspect, 1), cruise(DEFAULT_HEIGHT, aspect, 1) * ZOOM_SLOW).distance
  return {
    half: spanX / 2,
    offset: (extent.min[0] + extent.max[0]) / 2,
    height,
    push: Math.max(0, -extent.min[2] - floorDepth),
    lift: Math.max(0, -extent.min[1]),
    gap: clamp(spanX * 0.15, 0.125, 0.75),
    before: Math.max(0, frameEdge(aspect) - 1) * pull,
    after: (frameEdge(aspect) + brake + ROOM_AFTER) * pull,
  }
}

/** 一只站在 `left` 到 `right`，它在场上的那一段 */
export function stageOf(left: number, right: number, frame: ModelFrame, aspect: number): Stage {
  const edge = frameEdge(aspect)
  return { from: left - edge, to: right + edge, height: frame.height, push: frame.push }
}

/** 排下一只时，前一只在这一侧的边、它的空地、它这一旁为镜头多留的空地 */
export interface Beside {
  edge: number
  gap: number
  room: number
}

/**
 * 把 `next` 排在 `beside` 的旁边（往右 `dir` 是 1，往左是 -1），返回它中间的位置：往右挪到下一个整米，往左挪到
 * 上一个。多留的空地只为一头是一般大小的时候给的：大的挨着大的，镜头本来就在远处，挨着排就行
 */
export function centreBeside(beside: Beside, next: ModelFrame, dir: 1 | -1): number {
  const mine = dir > 0 ? next.before : next.after
  const room = beside.room > 0 && mine > 0 ? 0 : beside.room + mine
  const need = beside.edge + dir * (beside.gap + next.gap + room + next.half)
  // 浮点误差别把正好在整米上的推到下一个整米去
  return dir > 0 ? Math.ceil(need - 1e-6) : Math.floor(need + 1e-6)
}
