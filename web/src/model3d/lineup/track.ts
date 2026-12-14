// ─── 大小对比的轨道：镜头沿着队伍该怎么走 ──────────────────────────────────────
//
// 每只宝可梦在队伍（x 轴）上占一段（量出来的数见 frame.ts），镜头沿着队伍从左往右走：画面中心在 x 上，走到某一只
// 的站位（模型原点）时它正在画面正中。
//
// 画面高度和镜头让路只在两只之间的那段空地里变，而且两头都缓：
//
//   退远    从上一只的后缘离开画面中线起，到这一只的前缘到中线为止，正好是两只之间的空地。缓入缓出地走完，
//           走完的那一刻它的前缘刚到中线。所以每只在画面正中的整段时间里画面定住不动，前后的宝可梦过中线的时候
//           也一样：推拉一点都落不到它们身上。
//   回来    后面同理：后缘离开中线起，到和下一只之间那段空地走完为止。
//   连着    两只大的挨着，中间的缓动直接从这一只的高度到下一只，不先缩回默认再退出来。
//   两头    队伍外面按挨着的那一只的标准画面和前后位置等着，所以起点、终点上的精灵球就在镜头正前方
//
// 横移速度跟着画面宽走：走完一个画面宽用 FRAME_SECONDS 秒。所以退远了画面里滚过的快慢不变，推拉的时候速度
// 跟着画面一起缓变，不会和推拉叠在一起变成一顿猛推。时间对速度积分，吼叫的时机直接用这里算出的时间。
//
// 镜头车（dolly.ts）只是照这条轨道走，所以“镜头实际怎么走”和“算出来还要多久”是同一个模型。
//
// 这里不依赖渲染器，用 Node 自带的测试器就能测（__tests__）。

import { type Band, DEFAULT_HEIGHT, frameEdge, roomBetween, snapMetre } from './frame'

/** 走完一个画面宽用这么多秒：进画、到正中、出画各一半 */
export const FRAME_SECONDS = 8
/** 横移加减速的下限，米/秒²；实际按眼前较快的那个速度的 1.5 倍算 */
export const ACCEL = 1.2
/** 时间沿着缓动曲线积分时分几段：辛普森积分，够算到吼叫的提前量用 */
const EASE_STEPS = 16

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

/** 起止的速度和加速度都是 0：推拉的两头都没有顿挫 */
function smootherstep(t: number): number {
  const x = clamp(t, 0, 1)
  return x * x * x * (x * (x * 6 - 15) + 10)
}

/** 画面 `height` 这么高时横移的巡航速度，米/秒：走完一个画面宽用 FRAME_SECONDS 秒 */
function cruise(height: number, aspect: number, speed: number): number {
  return (height * aspect * speed) / FRAME_SECONDS
}

/** 一段路：从 `x0` 走到 `x1`，画面高度从 `h0` 到 `h1`、让路从 `p0` 到 `p1`；两头一样就是定住 */
interface Span {
  x0: number
  x1: number
  h0: number
  h1: number
  p0: number
  p1: number
  /** 走到 `x0` 用了多久 */
  at: number
}

/** 一路铺过去的一个点：走到这儿之前画面高度和让路都定在这一点上 */
interface Point {
  x: number
  h: number
  p: number
}

/** 画面在队伍两头之外还铺出去多远：镜头只会走在这中间 */
const margin = (aspect: number) => frameEdge(aspect) + 5

/**
 * 把排好的队伍铺成一段一段的路：宝可梦自己占的那一段画面定住，两只之间的空地是缓动的那一段。
 * `lastChange` 是最后一段缓动走完的地方（画面已经回到这一批的标准），没有缓动时为 null
 */
function buildSpans(bands: Band[], aspect: number): { spans: Span[]; lastChange: number | null } {
  if (!bands.length) {
    // 空队伍：画面一直是默认的，横移照常
    return { spans: [{ x0: 0, x1: 1, h0: DEFAULT_HEIGHT, h1: DEFAULT_HEIGHT, p0: 0, p1: 0, at: 0 }], lastChange: null }
  }
  const first = bands[0]
  const last = bands[bands.length - 1]
  // 队伍外头的画面和前后位置跟着挨着的那一只走：它那一批的画面多高、站在哪儿，镜头就在那儿等着
  const lead = roomBetween({ height: first.base, push: first.push }, first, aspect)
  const trail = roomBetween({ height: last.base, push: last.push }, last, aspect)
  // 一路铺过去：点上是画面高度和让路，点与点之间是缓动的
  const path: Point[] = [{ x: first.left - lead - margin(aspect), h: first.base, p: first.push }]
  const hold = (x: number, h: number, p: number): void => {
    path.push({ x, h, p })
  }
  hold(first.left - lead, first.base, first.push)
  for (const band of bands) {
    hold(band.left, band.height, band.push)
    hold(band.right, band.height, band.push)
  }
  // 队伍外面照旧铺一段：镜头走到路线两头时也问得出高度和速度
  const tailX = last.right + trail
  hold(tailX, last.base, last.push)
  hold(tailX + margin(aspect), last.base, last.push)
  const spans: Span[] = []
  let lastChange: number | null = null
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1]
    const b = path[i]
    // 排得太挤（几何上不该发生）就跳过去：画面就地换
    if (b.x <= a.x) continue
    if (a.h === b.h && a.p === b.p) {
      // 这一段不用推拉：并进前一段
      const prev = spans[spans.length - 1]
      if (prev && prev.h0 === prev.h1 && prev.p0 === prev.p1) prev.x1 = b.x
      else spans.push({ x0: a.x, x1: b.x, h0: a.h, h1: b.h, p0: a.p, p1: b.p, at: 0 })
      continue
    }
    spans.push({ x0: a.x, x1: b.x, h0: a.h, h1: b.h, p0: a.p, p1: b.p, at: 0 })
    // 回到队伍外头的标准画面：之后就不用再推拉了
    if (b.h === last.base && b.p === last.push) lastChange = b.x
  }
  return { spans, lastChange }
}

/** 从这一段的起点走到 `x` 要多久：定住的是距离除以速度，缓动的那一段对 1/速度 积分 */
function timeWithin(span: Span, x: number, aspect: number, speed: number): number {
  if (span.h0 === span.h1) return (x - span.x0) / cruise(span.h0, aspect, speed)
  const width = span.x1 - span.x0
  const at = (t: number) => width / cruise(span.h0 + (span.h1 - span.h0) * smootherstep(t), aspect, speed)
  // 两头速度是 0，1/速度 在两头都是有限值：辛普森积分就够
  const u = clamp((x - span.x0) / width, 0, 1)
  let total = at(0) + at(u)
  for (let i = 1; i < EASE_STEPS; i++) total += (i % 2 ? 4 : 2) * at((u * i) / EASE_STEPS)
  return (u * total) / (3 * EASE_STEPS)
}

/** 队伍这条线上，镜头该怎么走：全是位置的函数，由排好的队伍（Band）算出来 */
export class Track {
  private readonly spans: Span[]
  /**
   * 路线的终点：最后一只整个出了画面之后的头一个整米，镜头到这儿停住。最后一只大的退出画面时画面还在往回缩，
   * 就等到缩完；队伍到哪儿为止还不知道（没给 `tail`）时为 null
   */
  readonly end: number | null

  constructor(
    bands: Band[],
    private readonly aspect: number,
    private readonly speed = 1,
    tail: number | null = null,
  ) {
    const { spans, lastChange } = buildSpans(bands, aspect)
    // 走到每一段的起点各用了多久
    let t = 0
    for (const span of spans) {
      span.at = t
      t += timeWithin(span, span.x1, aspect, speed)
    }
    this.spans = spans
    this.end = tail === null ? null : snapMetre(Math.max(tail, lastChange ?? tail), 'up')
  }

  /** 走到 `x` 时画面该多高，米 */
  heightAt(x: number): number {
    const span = this.spans[this.spanAt(x)]
    return span.h0 === span.h1 ? span.h0 : this.mix(span, x, span.h0, span.h1)
  }

  /** 走到 `x` 时镜头该往前让多少，米 */
  pushAt(x: number): number {
    const span = this.spans[this.spanAt(x)]
    return span.p0 === span.p1 ? span.p0 : this.mix(span, x, span.p0, span.p1)
  }

  /** 走到 `x` 时横移该多快，米/秒：画面多高就走多快 */
  speedAt(x: number): number {
    return cruise(this.heightAt(x), this.aspect, this.speed)
  }

  /** 从 `from` 这儿走到 `to` 要多久，秒 */
  secondsBetween(from: number, to: number): number {
    return this.secondsAt(to) - this.secondsAt(from)
  }

  /** 这一段里走到 `x` 处的值：两头之间缓入缓出 */
  private mix(span: Span, x: number, from: number, to: number): number {
    return from + (to - from) * smootherstep((x - span.x0) / (span.x1 - span.x0))
  }

  /** 走到 `x` 用了多久 */
  private secondsAt(x: number): number {
    const span = this.spans[this.spanAt(x)]
    return span.at + timeWithin(span, x, this.aspect, this.speed)
  }

  /** `x` 落在哪一段里：起点在它左边（或正上）的最后一段 */
  private spanAt(x: number): number {
    let lo = 0
    let hi = this.spans.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (this.spans[mid].x0 <= x) lo = mid
      else hi = mid - 1
    }
    return lo
  }
}
