// ─── 大小对比的队伍：谁站在哪儿，模型什么时候构建、挂上、放掉 ──────────────────
//
// 每只宝可梦在队伍（x 轴）上占一个位置，中间落在整米上。位置和大小多半在构建阶段就量好了（bounds.ts，见
// LineupEntry.bounds）：队伍一交进来就整条排开。没量过的那一些等模型构建出来再排，从跳转时对准的那一只起往两边
// 一只接一只，中间不留缺口；没构建好的那一只挡着，它后面的都还没排。
//
// 模型只在快进入画面时才构建（后台线程，见 modelSource.ts），离开画面足够远就放掉。镜头的右缘不越过还没构建出来
// 的那一只（停线见 lineupScene.ts）。
//
// 位置知道了、模型还没构建出来的那一只，先由一只精灵球站在它的位置上（原样大小）；路线的起点、终点上也各站着
// 一只：起点是第一只整个还在画面外时镜头所在的整米，终点是最后一只整个出了画面之后的头一个整米。

import * as THREE from 'three'
import { disposeModel, type ModelEnvironment, type MountedModel, mountModel } from '../renderer/modelRuntime'
import { type ModelBounds, scaleExtent } from './bounds'
import { ModelSource, type LineupModelData, type ModelExtent } from './modelSource'
import {
  type Band,
  type Beside,
  centreBeside,
  DEFAULT_HEIGHT,
  frameEdge,
  GIGANTAMAX_HEIGHT,
  type ModelFrame,
  modelFrame,
} from './track'

/** 队伍里的一只 */
export interface LineupEntry {
  id: string
  name: string
  /** 图鉴里的身高，原样带出来显示 */
  height: string
  /** 形态名；这一行是不是雌性的那一个。写在名牌上 */
  form?: string
  female?: boolean
  /**
   * 超极巨化的那一些。它们的模型在数据里只有真实大小的十分之一左右，摆出来之前统一放大（见 GIGANTAMAX_SCALE）；
   * 图鉴身高里带着姿态上的出入，不拿它反推
   */
  gigantamax?: boolean
  model: string
  /** 显示模型的哪一组可选部件（霜奶仙的糖饰），和详情页一样 */
  group: number
  /** 构建阶段量好的包围盒（data/modelBounds.json）：有的话不用等模型构建好就排得进队伍 */
  bounds?: ModelBounds | null
}

/** 在队伍里占的一段 */
export interface Slot {
  /** 中间的位置（队伍坐标） */
  centre: number
  left: number
  right: number
  /** 和挨着的那一只之间留的空地 */
  gap: number
  /** 它站在画面正中时，画面要多高、镜头要让多少（见 roomBetween）：和隔壁的差决定中间留多少空地 */
  height: number
  push: number
  /** 它那一批的标准画面高度：队伍两头、退远之前镜头停在这个高度上 */
  base: number
}

/** 构建好并挂进场景的模型 */
export interface Shown {
  mounted: MountedModel
  /** 吼叫动作（没有的话是特殊攻击的动作）在模型的动作表里是第几个、多长；两个都没有时为 null */
  roar: { clip: number; seconds: number } | null
  defaultClip: number
}

export interface Stop {
  entry: LineupEntry
  shown: Shown | null
  requested: boolean
  /** 构建失败：位置留着，是块空地；镜头不对准它，也不为它退远 */
  failed: boolean
  /** 在队伍里的位置；还没排到时为 null，释放之后留着 */
  slot: Slot | null
  /** 排队伍、摆模型用的范围（待机和吼叫并起来、放大到图鉴身高的），模型的放大倍数，和画面多高才装得下它 */
  extent: ModelExtent | null
  scale: number
  frame: ModelFrame | null
  /** 已经轮到它吼过了；镜头退回去再过来，它再吼一次 */
  passed: boolean
}

export interface RowOptions {
  source: ModelSource
  scene: THREE.Scene
  camera: THREE.Camera
  environment: ModelEnvironment
  renderer: THREE.WebGLRenderer
  /** 平地从模型原点的连线往镜头那边伸出多远：背后超出这些的模型要朝镜头挪，不进转角 */
  floorDepth: number
  /** 排位变了，或者装得下一只要的画面高度变了：轨道得重算 */
  onChange: () => void
}

/** 不管画面多宽，行进方向前面至少提前构建多少只，后面多少只 */
const LOOK_AHEAD = 6
const LOOK_BEHIND = 2
/** 前面备出到画面外这么远（画面宽的一半加这么多倍）：重新构建和放掉都用它；后面留这么多倍够回头 */
const LOOK_VIEWS = 1
const BEHIND_VIEWS = 0.25
/** 身后离开画面超过画面宽的这个倍数才放掉 */
const KEEP_VIEWS = 0.75
/** 一帧里往一边最多看到多少只 */
const MAX_REQUESTS = 40
/** 还没构建好的模型先按这个宽度估它要占的位置（一般大小的隔两米多） */
const ASSUMED_WIDTH = 2.5

/** 量都量不了的那一只（构建失败，又没有构建阶段的数）不占位置：贴在前面那一只的边上 */
const NOWHERE: Slot = { centre: 0, left: 0, right: 0, gap: 0, height: DEFAULT_HEIGHT, push: 0, base: DEFAULT_HEIGHT }
/** 精灵球的模型（模型库里的一个物件）：模型没构建出来的那一只由它占着位置，路线的起点、终点上也是它 */
const BALL = 'ob0204_00'
/** 同时最多画这么多只精灵球 */
const MAX_BALLS = 24
/** 超极巨化的模型在数据里只有真实大小的十分之一左右，统一放大这么多倍 */
const GIGANTAMAX_SCALE = 10

/** 这一只按哪一批的标准画面算：超极巨化的那一批，镜头在十倍的距离上 */
const baseOf = (entry: LineupEntry): number => (entry.gigantamax ? GIGANTAMAX_HEIGHT : DEFAULT_HEIGHT)

/** 按量出来的尺寸，中间放在 `centre` 上 */
function slotOf(frame: ModelFrame, centre: number): Slot {
  return {
    centre,
    left: centre - frame.half,
    right: centre + frame.half,
    gap: frame.gap,
    base: frame.base,
    height: frame.height,
    push: frame.push,
  }
}

/** 排下一只时，`slot` 这一只朝着 `dir` 那一侧的边、它的空地、它这一侧的镜头需要 */
function besideOf(slot: Slot, dir: 1 | -1): Beside {
  return { edge: dir > 0 ? slot.right : slot.left, gap: slot.gap, height: slot.height, push: slot.push }
}

export class Row {
  /** 队伍坐标的原点在队伍坐标的哪儿；镜头走远了场景把它挪过来，方格看不出来 */
  shift = 0
  /** 挂在场景里的那一些 */
  readonly mounted = new Set<Stop>()
  /** 路线的终点（队伍坐标）：轨道算出来的（Track.end），镜头到这儿停住；还没算出来时为 null */
  end: number | null = null
  private stops: Stop[] = []
  /** 队伍从这里向两边排开：跳转时对准的那一只 */
  private anchor = 0
  /** 排好的那一段的首尾（序号），中间没有缺口；一只都没排好时为 null */
  private placed: { first: number; last: number } | null = null
  /** 每跳转一次加一：之前提出的请求回来时据此作废 */
  private generation = 0
  private aspect = 1
  private disposed = false
  /** 精灵球：构建好的数据，和照它挂出来的那几只（每帧现摆） */
  private ball: LineupModelData | null = null
  private ballComing = false
  private ballFailed = false
  /** 问过几次了：被撤回的那一次回来得晚，据此作废 */
  private ballAsk = 0
  private readonly balls: MountedModel[] = []
  private readonly source: ModelSource
  private readonly scene: THREE.Scene
  private readonly camera: THREE.Camera
  private readonly environment: ModelEnvironment
  private readonly renderer: THREE.WebGLRenderer
  private readonly floorDepth: number
  private readonly onChange: () => void

  constructor(options: RowOptions) {
    this.source = options.source
    this.scene = options.scene
    this.camera = options.camera
    this.environment = options.environment
    this.renderer = options.renderer
    this.floorDepth = options.floorDepth
    this.onChange = options.onChange
    // 一开头就构建：排在宝可梦前面，画面一出来就有它
    this.askBall()
  }

  get length(): number {
    return this.stops.length
  }

  at(index: number): Stop | undefined {
    return this.stops[index]
  }

  /** 跳转时对准的那一只的序号 */
  get origin(): number {
    return this.anchor
  }

  /** 最后一只没失败的在队伍里的序号 */
  get last(): number {
    let i = this.stops.length - 1
    while (i >= 0 && this.stops[i].failed) i--
    return i
  }

  /** 路线的起点（队伍坐标）：第一只整个还在画面外时镜头所在的头一个整米；第一只还没排到时为 null */
  get start(): number | null {
    const first = this.stops[0]?.slot
    return first ? Math.floor(first.left - frameEdge(this.aspect, first.height) + 1e-6) : null
  }

  /** 队伍到哪儿为止（取整之前）：最后一只没失败的整个出了画面时镜头所在的位置；还没排到时为 null */
  get tail(): number | null {
    const last = this.stops[this.last]?.slot
    return last ? last.right + frameEdge(this.aspect, last.height) : null
  }

  /** 队伍：按给出的先后从左到右排。排开要从哪一只起，由 reset 定 */
  setEntries(entries: LineupEntry[]): void {
    this.stops = entries.map((entry) => {
      const stop: Stop = {
        entry,
        shown: null,
        requested: false,
        failed: false,
        slot: null,
        extent: null,
        scale: 1,
        frame: null,
        passed: false,
      }
      // 构建阶段量过的，现在就知道它占多宽、画面要多高
      if (entry.bounds) this.measure(stop, entry.bounds.idle, entry.bounds.roar)
      return stop
    })
  }

  /** 队伍从第 `index` 只重新排开，别处的模型都放掉 */
  reset(index: number): void {
    this.generation++
    this.source.cancelAll()
    // 精灵球也在被撤回的那些里：还没构建出来的话马上再要
    if (this.ballComing) this.askBall()
    for (const stop of [...this.mounted]) this.release(stop)
    for (const stop of this.stops) {
      stop.slot = null
      stop.failed = false
      stop.requested = false
      stop.passed = false
    }
    this.anchor = index
    this.shift = 0
    this.place()
    this.onChange()
  }

  dispose(): void {
    this.disposed = true
    this.generation++
    this.source.dispose()
    for (const stop of [...this.mounted]) this.release(stop)
    for (const ball of this.balls) disposeModel(ball)
  }

  // ─── 问队伍 ─────────────────────────────────────────────────────────────────

  /**
   * 镜头最多走到哪儿（队伍坐标）：画面的右缘不越过排好的那一段，也不越过还没构建出来的那一只（从正对着的那一只
   * `from` 往前看）；到了队尾就停在路线的终点。`haltAt` 是另外要停下的地方（暂停时跳转过来的目标）。
   * 线落在镜头后面时镜头不倒退，就地等着
   */
  limit(x: number, frameWidth: number, haltAt: number | null, from: number): number {
    const last = this.placed?.last ?? -1
    const stop = this.stops[last]
    if (!stop?.slot) return x
    const final = this.stops[this.last]
    // 终点还没算出来（最后一只刚排到）的话，先按它的中间算
    let line = last >= this.last && final?.slot ? (this.end ?? final.slot.centre) : stop.slot.right - frameWidth / 2
    for (let i = from; this.stops[i]?.slot; i++) {
      const next = this.stops[i]
      if (!next.slot || next.slot.left > x + frameWidth) break
      if (next.slot.left <= x || next.shown || next.failed) continue
      line = Math.min(line, next.slot.left - frameWidth / 2)
      break
    }
    if (haltAt !== null) line = Math.min(line, haltAt)
    return Math.max(line, x)
  }

  /** 沿 `direction` 离 `from` 最近的一只没失败的排好了的；没有了返回 -1 */
  neighbour(from: number, direction: 1 | -1): number {
    for (let i = from + direction; i >= 0 && i < this.stops.length; i += direction) {
      const stop = this.stops[i]
      // 失败的那一只是块空地，不停在它那里
      if (stop.failed) continue
      // 没排好的那一只挡在前面：它后面的都还没排
      return stop.slot ? i : -1
    }
    return -1
  }

  /**
   * 镜头正对着的那一只的序号：中间在镜头左边（或正上）的排好了的里面最靠右的那一只。`arriving` 是镜头还在从
   * 左边走向跳转的目标：这时候对着的是目标，不算它左边那一只
   */
  facing(x: number, from: number, arriving: boolean): number {
    // 按位置猜的话，从目标往回滑一步序号就跟不上了
    if (arriving && from === this.anchor && this.stops[this.anchor]?.slot) return from
    let i = from
    for (;;) {
      const cur = this.stops[i]
      if (!cur?.slot || (!cur.failed && cur.slot.centre <= x)) break
      i--
    }
    // 失败的是块空地，镜头走过它的时候还是对着它前头那一只
    let solid = this.stops[i]?.slot && !this.stops[i].failed ? i : -1
    for (;;) {
      const next = this.stops[i + 1]
      if (!next?.slot || next.slot.centre > x) break
      i++
      if (!next.failed) solid = i
    }
    return Math.max(solid >= 0 ? solid : i, 0)
  }

  /**
   * 排好的那一些各自站在哪儿、画面要多高才装得下：轨道按它铺（两只之间要留的空地排位时已经留出来了）。
   * 构建失败的是块空地，不算
   */
  bands(): Band[] {
    const bands: Band[] = []
    for (const stop of this.stops) {
      const { slot } = stop
      if (slot && !stop.failed) {
        bands.push({ left: slot.left, right: slot.right, base: slot.base, height: slot.height, push: slot.push })
      }
    }
    return bands
  }

  /** 还在排队的请求：离镜头正对着的那一只近的先构建 */
  prioritize(index: number): void {
    const order: string[] = []
    for (let n = 0; n < MAX_REQUESTS; n++) {
      for (const i of [index + n, index - n]) {
        const model = this.stops[i]?.entry.model
        if (model && !order.includes(model)) order.push(model)
      }
    }
    // 精灵球还没构建出来的话它最先：画面一出来就该有它
    if (this.ballComing) order.unshift(BALL)
    this.source.prioritize(order)
  }

  // ─── 每一帧 ─────────────────────────────────────────────────────────────────

  /** 画面里的、和前后各一段里的都要构建好；从镜头正对着的那一只 `index` 往两边找过去 */
  cover(index: number, x: number, frameWidth: number): void {
    this.request(this.stops[index])
    const ahead = x + frameWidth * (0.5 + LOOK_VIEWS)
    const behind = x - frameWidth * (0.5 + BEHIND_VIEWS)
    for (const dir of [1, -1] as const) {
      const atLeast = dir > 0 ? LOOK_AHEAD : LOOK_BEHIND
      // 没排的那一只估的位置：排好的按它真实的远端接着往下估
      let far = x
      for (let n = 1; n <= MAX_REQUESTS; n++) {
        const next = this.stops[index + dir * n]
        if (!next) break
        // 朝着镜头的近端进了范围就要构建：按远端算的话，宽的那只前半截进了画面还没构建好
        const near = next.slot ? (dir > 0 ? next.slot.left : next.slot.right) : far + dir * ASSUMED_WIDTH
        far = next.slot ? (dir > 0 ? next.slot.right : next.slot.left) : near
        const inRange = dir > 0 ? near < ahead : near > behind
        if (!inRange && n > atLeast) break
        // 排好位置的、还离得远的先不构建（构建好了也只会被放掉），进了范围再说
        if (inRange || !next.slot) this.request(next)
      }
    }
  }

  /** 离开画面足够远的模型放掉，回去时再构建到原来的位置上。前面放掉的线和 cover 重新构建的是同一条，不然刚构建好就被放掉 */
  sweep(x: number, frameWidth: number): void {
    const behind = x - (frameWidth * (KEEP_VIEWS + 0.5) + 2)
    const ahead = x + frameWidth * (0.5 + LOOK_VIEWS)
    for (const stop of this.mounted) {
      if (stop.slot && (stop.slot.right < behind || stop.slot.left > ahead)) this.release(stop)
    }
  }

  /**
   * 每一帧：模型还没构建出来的那几只，位置上先由一只精灵球站着；路线的起点、终点上也各有一只。画面外的收起来
   */
  standIns(index: number, x: number, frameWidth: number): void {
    if (!this.ball) {
      if (!this.ballComing && !this.ballFailed) this.askBall()
      return
    }
    const from = x - frameWidth / 2 - 0.5
    const till = x + frameWidth / 2 + 0.5
    /** 站在哪儿：队伍坐标，和朝着镜头挪多少 */
    const spots: [number, number][] = []
    // 路线两头的精灵球站在这一批的前后位置上
    const lead = this.stops[0]?.slot?.push ?? 0
    const trail = this.stops[this.last]?.slot?.push ?? 0
    if (this.start !== null && this.start > from && this.start < till) spots.push([this.start, lead])
    if (this.end !== null && this.end > from && this.end < till) spots.push([this.end, trail])
    for (let i = index; i < this.stops.length; i++) {
      const stop = this.stops[i]
      if (!stop.slot || stop.slot.left > till) break
      if (!stop.shown && !stop.failed && stop.frame) spots.push([stop.slot.centre - stop.frame.offset, stop.frame.push])
    }
    for (let i = index - 1; i >= 0; i--) {
      const stop = this.stops[i]
      if (!stop.slot || stop.slot.right < from) break
      if (!stop.shown && !stop.failed && stop.frame) spots.push([stop.slot.centre - stop.frame.offset, stop.frame.push])
    }
    for (const [n, [at, push]] of spots.entries()) {
      // 不够画的再挂一只，挂过的留着反复用
      if (!this.balls[n] && this.balls.length < MAX_BALLS) this.balls.push(this.mountBall(this.ball))
      const ball = this.balls[n]
      if (!ball) break
      // 包围盒的最低点落在地面上
      ball.root.position.set(at - this.shift, -this.ball.idle.min[1], push)
      ball.root.visible = true
      // 骨骼矩阵是连着摆好的位置一起算的：换了地方就得再走一帧，不然球留在原点上
      ball.root.updateMatrixWorld(true)
      ball.anim.update(0)
    }
    for (let n = spots.length; n < this.balls.length; n++) this.balls[n].root.visible = false
  }

  /** 把挂着的模型写到各自的位置上 */
  position(): void {
    for (const stop of this.mounted) {
      const { shown, slot, frame } = stop
      if (shown && slot && frame) {
        shown.mounted.root.position.set(slot.centre - frame.offset - this.shift, frame.lift, frame.push)
      }
    }
  }

  /** 画面的宽高比变了：装得下一只要多高的画面也跟着变 */
  setAspect(aspect: number): void {
    this.aspect = aspect
    for (const stop of this.stops) {
      if (stop.extent) stop.frame = modelFrame(stop.extent, aspect, this.floorDepth, baseOf(stop.entry))
    }
    this.position()
    this.onChange()
  }

  // ─── 模型：请求、挂上、排进队伍、释放 ────────────────────────────────────────

  /** 量出它占多宽、画面多高才装得下；量过的（构建阶段的、或者上一次构建出来的）不再量 */
  private measure(stop: Stop, idle: ModelExtent, roar: ModelExtent | null): void {
    if (stop.extent) return
    const { extent, scale } = scaleExtent(idle, roar, stop.entry.gigantamax ? GIGANTAMAX_SCALE : 1)
    stop.extent = extent
    stop.scale = scale
    stop.frame = modelFrame(extent, this.aspect, this.floorDepth, baseOf(stop.entry))
  }

  private request(stop: Stop | undefined): void {
    if (!stop || stop.requested || stop.shown || stop.failed) return
    stop.requested = true
    const generation = this.generation
    this.source.load(stop.entry.model).then(
      (data) => {
        if (generation !== this.generation || this.disposed) return
        // 被撤回了：还在画面附近的话，下一帧会重新提出
        if (!data) stop.requested = false
        else this.show(stop, data)
      },
      () => {
        if (generation !== this.generation || this.disposed) return
        stop.failed = true
        this.place()
        this.onChange()
      },
    )
  }

  private show(stop: Stop, data: LineupModelData): void {
    if (stop.shown || this.disposed) return
    this.measure(stop, data.idle, data.roar?.extent ?? null)
    const mounted = mountModel(data.built, this.environment)
    mounted.anim.visibilityGroupIndex = stop.entry.group
    mounted.anim.playClip(data.defaultClip)
    // 超极巨化的模型在数据里只有真实大小的十分之一：放大了再摆
    mounted.root.scale.setScalar(stop.scale)
    stop.shown = {
      mounted,
      roar: data.roar ? { clip: data.roar.clip, seconds: mounted.anim.clips[data.roar.clip].duration } : null,
      defaultClip: data.defaultClip,
    }
    // 排进队伍之前不画
    mounted.root.visible = false
    this.scene.add(mounted.root)
    this.mounted.add(stop)
    // 贴图和着色器程序先交上去：等它进入画面时再上传会卡一下
    for (const d of mounted.disposables) {
      if (d instanceof THREE.Texture) this.renderer.initTexture(d)
    }
    void this.renderer.compileAsync(this.scene, this.camera).catch(() => {})
    const placed = this.placed
    this.place()
    // 没量过的那一只构建出来才知道自己的位置：排位变了轨道才要重算
    const now = this.placed
    if (placed?.first !== now?.first || placed?.last !== now?.last) this.onChange()
  }

  /**
   * 把量过大小的那一些排进队伍：从跳转时对准的那一只起，往两边一只接一只，中间落在整米上。释放过又构建回来的
   * 留着原来的位置，但模型是新挂上的，位置要重新写
   */
  private place(): void {
    const origin = this.stops[this.anchor]
    if (origin && !origin.slot) {
      if (origin.frame) origin.slot = slotOf(origin.frame, 0)
      else if (origin.failed) origin.slot = { ...NOWHERE }
    }
    if (!origin?.slot) {
      this.placed = null
      return
    }
    for (const dir of [1, -1] as const) {
      let beside = besideOf(origin.slot, dir)
      for (let i = this.anchor + dir; i >= 0 && i < this.stops.length; i += dir) {
        const stop = this.stops[i]
        if (stop.slot) {
          // 失败的是块空地，后面的接着它前面的排
          if (!stop.failed) beside = besideOf(stop.slot, dir)
        } else if (stop.failed) {
          stop.slot = { ...NOWHERE, centre: beside.edge, left: beside.edge, right: beside.edge }
        } else if (stop.frame) {
          stop.slot = slotOf(stop.frame, centreBeside(beside, stop.frame, dir, this.aspect))
          beside = besideOf(stop.slot, dir)
        } else {
          // 没构建好的那一只挡着：后面的位置要接着它排
          break
        }
      }
    }
    let first = this.anchor
    let last = this.anchor
    while (this.stops[first - 1]?.slot) first--
    while (this.stops[last + 1]?.slot) last++
    this.placed = { first, last }
    // 释放过又构建回来的是新挂上的模型，位置要重新写
    this.position()
  }

  private release(stop: Stop): void {
    if (!stop.shown) return
    disposeModel(stop.shown.mounted)
    stop.shown = null
    stop.requested = false
    this.mounted.delete(stop)
  }

  // ─── 精灵球 ─────────────────────────────────────────────────────────────────

  /**
   * 精灵球也交给后台线程构建。跳转时会把排着的请求全撤回，撤回了马上再要：回来得晚的那一次不作数
   */
  private askBall(): void {
    const ask = ++this.ballAsk
    this.ballComing = true
    this.source.load(BALL).then(
      (data) => {
        if (ask !== this.ballAsk) return
        this.ballComing = false
        if (data && !this.disposed) this.ball = data
      },
      () => {
        if (ask !== this.ballAsk) return
        this.ballComing = false
        this.ballFailed = true
      },
    )
  }

  private mountBall(data: LineupModelData): MountedModel {
    const mounted = mountModel(data.built, this.environment)
    this.scene.add(mounted.root)
    for (const d of mounted.disposables) {
      if (d instanceof THREE.Texture) this.renderer.initTexture(d)
    }
    void this.renderer.compileAsync(this.scene, this.camera).catch(() => {})
    return mounted
  }
}
