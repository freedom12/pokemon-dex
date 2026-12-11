// ─── 大小对比的轨道：镜头沿着队伍该怎么走 ──────────────────────────────────────
//
// 每只宝可梦在队伍（x 轴）上占一段，镜头沿着队伍从左往右走：画面中心在 x 上，走到某一只的中间时它正在画面正中。
// 装得下它要的画面比默认高的，站的位置要离隔壁远一些；隔开多远看两只的相机差多少（见 roomBetween）：差多少
// 画面半宽就留多宽，再按让路的差补一点。连着几只都很大时，相邻两只差不多大，中间也就不用各留一大段。
//
// 画面高度和镜头让路只在两只之间的这段空地里变，而且两头都缓：
//
//   退远    从上一只的后缘离开画面中线起，到这一只的前缘到中线为止，正好是两只之间的空地。缓入缓出地走完，
//           走完的那一刻它的前缘刚到中线。所以每只在画面正中的整段时间里画面定住不动，前后的宝可梦过中线的时候
//           也一样：推拉一点都落不到它们身上。
//   回来    后面同理：后缘离开中线起，到和下一只之间那段空地走完为止。
//   连着    两只大的挨着，中间的缓动直接从这一只的高度到下一只，不先缩回默认再退出来。
//
// 横移速度跟着画面宽走：走完一个画面宽用 FRAME_SECONDS 秒。所以退远了画面里滚过的快慢不变，推拉的时候速度
// 跟着画面一起缓变，不会和推拉叠在一起变成一顿猛推。时间对速度积分，吼叫的时机直接用这里算出的时间。
//
// 镜头车（dolly.ts）只是照这条轨道走，所以“镜头实际怎么走”和“算出来还要多久”是同一个模型。
//
// 文件后面是排位用的几个数：一只站多宽、两只之间留多宽。留多宽也是照着上面镜头怎么走来定的。
//
// 这里不依赖渲染器，用 Node 自带的测试器就能测（__tests__）。

import type { ModelExtent } from './modelSource'

/** 默认的画面高度，米：图鉴身高居中的宝可梦（1.3 米上下）占五分之一 */
export const DEFAULT_HEIGHT = 6.5
/**
 * 超极巨化那一批的标准画面高度，米：它们的模型在数据里按十分之一存着、摆出来放大十倍，镜头也按十倍的画面看。
 * 那一批绝大多数都在这一个距离下显示，只有比它还大的个别几只才再退远
 */
export const GIGANTAMAX_HEIGHT = DEFAULT_HEIGHT * 10
/** 走完一个画面宽用这么多秒：进画、到正中、出画各一半 */
export const FRAME_SECONDS = 8
/** 横移加减速的下限，米/秒²；实际按眼前较快的那个速度的 1.5 倍算 */
export const ACCEL = 1.2
/** 一只要退远才装得下的宝可梦占画面高度的比例，和画面高度（米）的范围 */
const FILL = 0.72
/**
 * 一批模型背后大致伸出画面高度的这么多。地面只有默认那么深，超出来的要朝镜头挪，不然背后的转角会切进身体；
 * 同一批按同一个数挪（见 modelFrame 的 push），镜头在它们之间就不用前后挪
 */
const BACK_REACH = 0.4
const MIN_HEIGHT = 0.5
const MAX_HEIGHT = 90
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

// ─── 轨道 ─────────────────────────────────────────────────────────────────────

/** 镜头的需要：装得下它要的画面多高，和为了不钻进它背后要往前让多少 */
export interface Camera {
  /** 画面高度，米 */
  height: number
  /** 镜头往前让的距离，米 */
  push: number
}

/** 队伍里的一位：在队伍坐标里占的一段，它那一批的标准画面，和它站在画面正中时镜头的需要 */
export interface Band extends Camera {
  left: number
  right: number
  /** 它那一批的标准画面高度，米：队伍两头对出来、退远之前，镜头就停在这个高度上 */
  base: number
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

/** 画面 `height` 这么高时，一半有多宽，米 */
export function frameEdge(aspect: number, height = DEFAULT_HEIGHT): number {
  return (height * aspect) / 2
}

/** 画面在队伍两头之外还铺出去多远：镜头只会走在这中间 */
const margin = (aspect: number) => frameEdge(aspect) + 5

/**
 * 把排好的队伍铺成一段一段的路：宝可梦自己占的那一段画面定住，两只之间的空地是缓动的那一段。
 * `lastChange` 是最后一段缓动走完的地方（画面已经回到默认），没有缓动时为 null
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
   * 路线的终点：最后一只整个出了默认画面之后的头一个整米，镜头到这儿停住。最后一只大的退出画面时画面还在
   * 往回缩，就等到缩完；队伍到哪儿为止还不知道（没给 `tail`）时为 null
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
    this.end = tail === null ? null : Math.ceil(Math.max(tail, lastChange ?? tail) - 1e-6)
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

// ─── 排位用的数 ───────────────────────────────────────────────────────────────

/** 一只宝可梦量出来的尺寸，和由它定下的：在队伍里占多宽、画面多高才装得下它 */
export interface ModelFrame {
  /** 包围盒沿着队伍方向的一半宽 */
  half: number
  /** 它那一批的标准画面高度，米（超极巨化的是十倍的）：比这矮的也按这算，镜头不会为它推近 */
  base: number
  /** 包围盒的中心相对模型原点的偏移：队伍里对齐的是中心 */
  offset: number
  /** 装得下它要的画面高度，米：比这一批的标准画面矮的也按标准算，镜头不为它推近 */
  height: number
  /** 它在队伍坐标系里的前后位置（朝镜头挪多少）：同一批是同一个数，镜头在它们之间不用前后挪 */
  push: number
  /** 包围盒的最低点在地面以下多深：模型抬高这些，不陷进地面 */
  lift: number
  /** 和挨着的那一只之间留多少空地：跟着体型走，但不无限放大 */
  gap: number
}

/**
 * 量出来的一只（待机全程的包围盒）该占多宽、画面多高才装得下它。`base` 是它那一批的标准画面高度：比这矮的也
 * 按这算，所以同一批里差不多大的那些镜头是同一个距离。前后位置（push）也按这一批的标准：背后伸得出画面高度
 * 四成的那些，整批一起往前挪同样多，免得钻进背后的转角，镜头也就不用跟着前后推。比标准还伸得出的（少数）才
 * 自己再多挪。它和隔壁之间要留的空地不在这里定：看两只的相机差多少（见 roomBetween）。
 */
export function modelFrame(extent: ModelExtent, aspect: number, floorDepth: number, base = DEFAULT_HEIGHT): ModelFrame {
  const spanX = extent.max[0] - extent.min[0]
  const top = Math.max(extent.max[1], 0.1)
  // 高的决定画面多高；又宽又扁的还要放得下它的宽度
  const height = Math.max(base, clamp(top / FILL, MIN_HEIGHT, MAX_HEIGHT), spanX / (FILL * aspect))
  // 背后伸得最远的：这一批的标准，或者它自己（更出格的才多挪）
  const back = Math.max(base * BACK_REACH, -extent.min[2])
  return {
    half: spanX / 2,
    base,
    offset: (extent.min[0] + extent.max[0]) / 2,
    height,
    push: Math.max(0, back - floorDepth),
    lift: Math.max(0, -extent.min[1]),
    gap: clamp(spanX * 0.15, 0.125, 0.75),
  }
}

/**
 * 两只之间为调整镜头留的空地，米：画面半宽要变的那么多（画面高多少，半宽就是高乘宽高比的一半），再加上镜头
 * 要让出来的那一段 —— 让路只是前后挪一点，不像画面高度那样显眼，按一半算。一样大的两只紧挨着排就行；差得越多
 * 留得越宽。连续几只都很大会时，相邻两只差不多大，中间也就不用各留一大段。
 */
export function roomBetween(from: Camera, to: Camera, aspect: number): number {
  const heightRoom = (Math.abs(to.height - from.height) * aspect) / 2
  return heightRoom + Math.abs(to.push - from.push) / 2
}

/** 排下一只时，前一只在这一侧的边、它和下一只的空地，和它这一侧的镜头需要 */
export interface Beside extends Camera {
  edge: number
  gap: number
}

/**
 * 把 `next` 排在 `beside` 的旁边（往右 `dir` 是 1，往左是 -1），返回它中间的位置：往右挪到下一个整米，往左挪到
 * 上一个。中间留出的空地按两只的相机差来（见 roomBetween）：镜头正好在这段里从一只的画面缓到下一只的。
 */
export function centreBeside(beside: Beside, next: ModelFrame, dir: 1 | -1, aspect: number): number {
  const room = roomBetween(beside, next, aspect)
  const need = beside.edge + dir * (beside.gap + next.gap + room + next.half)
  // 浮点误差别把正好在整米上的推到下一个整米去
  return dir > 0 ? Math.ceil(need - 1e-6) : Math.floor(need + 1e-6)
}
