// ─── 大小对比的队伍：谁站在哪儿，模型什么时候构建、挂上、放掉 ──────────────────
//
// 每只宝可梦的根（模型原点）在队伍（x 轴）上落在整米的位置，包围盒按相对原点的实际范围向左、右占位。位置和大小
// 多半在构建阶段就量好了（bounds.ts，见 LineupEntry.bounds）：队伍一交进来就整条排开。没量过的那一些等模型构建
// 出来再排，从跳转时对准的那一只起往两边一只接一只，中间不留缺口；没构建好的那一只挡着，它后面的都还没排
// （排位的算法见 layout.ts）。
//
// 模型只在快进入画面时才构建（后台线程，见 modelSource.ts），离开画面足够远就放掉。镜头的右缘不越过还没构建出来
// 的那一只（停线见 limit）。
//
// 位置知道了、模型还没构建出来的那一只，先由一只精灵球站在它的位置上；路线的起点、终点上也各站着一只（见
// balls.ts）。路线的起点是第一只整个还在画面外时镜头所在的整米，终点是最后一只整个出了画面之后的头一个整米。

import * as THREE from 'three'
import { disposeModel, type ModelEnvironment, type MountedModel, mountInto } from '../renderer/modelRuntime'
import { BALL, Balls, type Spot } from './balls'
import { type ModelBounds, scaleExtent } from './bounds'
import {
  type Band,
  DEFAULT_HEIGHT,
  frameEdge,
  GIGANTAMAX_HEIGHT,
  type ModelFrame,
  modelFrame,
  snapMetre,
} from './frame'
import { layout, type Placed, type Slot } from './layout'
import { type LineupModelData, type ModelExtent, ModelSource } from './modelSource'

export type { Slot } from './layout'

/** 队伍里的一只 */
export interface LineupEntry {
  id: string
  name: string
  /** 图鉴里的身高，原样带出来显示 */
  height: string
  /** 形态名；写在名牌上 */
  form?: string
  /** 这一行是单独排出来的雌性那一个：用独立雌性模型，名牌上标 ♀ */
  female?: boolean
  /** 这一行是有独立雌性模型的那一只的雄性（默认）模型：名牌上标 ♂ */
  male?: boolean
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

/** 构建好并挂进场景的模型 */
export interface Shown {
  mounted: MountedModel
  /** 吼叫动作（没有的话是特殊动作）在模型的动作表里是第几个、多长；两个都没有时为 null */
  roar: { clip: number; seconds: number } | null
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
  /** 模型挂到这个组里：增强渲染要一个根节点把模型包起来（见 lineupScene 的 setEnhanced） */
  models: THREE.Group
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
/** 超极巨化的模型在数据里只有真实大小的十分之一左右，统一放大这么多倍 */
const GIGANTAMAX_SCALE = 10

/** 这一只按哪一批的标准画面算：超极巨化的那一批，镜头在十倍的距离上 */
const baseOf = (entry: LineupEntry): number => (entry.gigantamax ? GIGANTAMAX_HEIGHT : DEFAULT_HEIGHT)

export class Row {
  /** 队伍坐标 → 场景坐标的偏移（整米）：镜头走远了把原点挪到附近的整米上，方格看不出挪动 */
  shift = 0
  /** 挂在场景里的那一些 */
  readonly mounted = new Set<Stop>()
  private stops: Stop[] = []
  /** 队伍从这里向两边排开：跳转时对准的那一只 */
  private anchor = 0
  /** 排好的那一段的首尾（序号），中间没有缺口；一只都没排好时为 null */
  private placed: Placed | null = null
  /** 每跳转一次加一：之前提出的请求回来时据此作废 */
  private generation = 0
  private aspect = 1
  private disposed = false
  private readonly balls: Balls
  private readonly source: ModelSource
  private readonly scene: THREE.Scene
  private readonly models: THREE.Group
  private readonly camera: THREE.Camera
  private readonly environment: ModelEnvironment
  private readonly renderer: THREE.WebGLRenderer
  private readonly floorDepth: number
  private readonly onChange: () => void

  constructor(options: RowOptions) {
    this.source = options.source
    this.scene = options.scene
    this.models = options.models
    this.camera = options.camera
    this.environment = options.environment
    this.renderer = options.renderer
    this.floorDepth = options.floorDepth
    this.onChange = options.onChange
    this.balls = new Balls(options)
    // 一开头就构建：排在宝可梦前面，画面一出来就有它
    this.balls.prepare()
  }

  get length(): number {
    return this.stops.length
  }

  at(index: number): Stop | undefined {
    return this.stops[index]
  }

  /** Stop 在队伍里的序号；不是队伍里的给 -1 */
  indexOf(stop: Stop): number {
    return this.stops.indexOf(stop)
  }

  /** 最后一只没失败的在队伍里的序号 */
  get last(): number {
    let i = this.stops.length - 1
    while (i >= 0 && this.stops[i].failed) i--
    return i
  }

  /** 每只在队伍里的站位（模型原点的位置）；还没排到的给 null */
  origins(): (number | null)[] {
    return this.stops.map((stop) => stop.slot?.origin ?? null)
  }

  /** 还在构建的模型数（外加精灵球）：导出视频时等它归零，画面才不会缺一只 */
  get building(): number {
    let n = this.balls.loading ? 1 : 0
    for (const stop of this.stops) if (stop.requested && !stop.shown && !stop.failed) n++
    return n
  }

  /** 路线的起点（队伍坐标）：第一只整个还在画面外时镜头所在的头一个整米；第一只还没排到时为 null */
  get start(): number | null {
    const stop = this.stops[0]
    const slot = stop?.slot
    if (!slot || !stop.frame) return null
    return snapMetre(slot.left - frameEdge(this.aspect, stop.frame.base), 'down')
  }

  /** 队伍到哪儿为止（取整之前）：最后一只没失败的整个出了画面时镜头所在的位置；还没排到时为 null */
  get tail(): number | null {
    const stop = this.stops[this.last]
    const slot = stop?.slot
    return slot && stop.frame ? slot.right + frameEdge(this.aspect, stop.frame.base) : null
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
    this.balls.dispose()
  }

  // ─── 问队伍 ─────────────────────────────────────────────────────────────────

  /**
   * 镜头最多走到哪儿（队伍坐标）：画面的右缘不越过排好的那一段，也不越过还没构建出来的那一只（从正对着的那一只
   * `from` 往前看）；`end` 是路线的终点（还没算出来时为 null），到了那儿就停。线落在镜头后面时镜头不倒退，就地等着
   */
  limit(x: number, view: number, from: number, end: number | null): number {
    const frameWidth = view * this.aspect
    const last = this.placed?.last ?? -1
    const stop = this.stops[last]
    if (!stop?.slot) return x
    const final = this.stops[this.last]
    // 终点还没算出来（最后一只刚排到）的话，先按它的站位算
    let line = last >= this.last && final?.slot ? (end ?? final.slot.origin) : stop.slot.right - frameWidth / 2
    for (let i = from; this.stops[i]?.slot; i++) {
      const next = this.stops[i]
      if (!next.slot || next.slot.left > x + frameWidth) break
      if (next.slot.left <= x || next.shown || next.failed) continue
      line = Math.min(line, next.slot.left - frameWidth / 2)
      break
    }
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

  /** 镜头正对着的那一只的序号：站位在镜头左边（或正上）的排好了的里面最靠右的那一只 */
  facing(x: number, from: number): number {
    let i = from
    for (;;) {
      const cur = this.stops[i]
      if (!cur?.slot || (!cur.failed && cur.slot.origin <= x)) break
      i--
    }
    // 失败的是块空地，镜头走过它的时候还是对着它前头那一只
    let solid = this.stops[i]?.slot && !this.stops[i].failed ? i : -1
    for (;;) {
      const next = this.stops[i + 1]
      if (!next?.slot || next.slot.origin > x) break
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
      const { slot, frame } = stop
      if (slot && frame && !stop.failed) {
        bands.push({ left: slot.left, right: slot.right, base: frame.base, height: frame.height, push: frame.push })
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
    if (this.balls.loading) order.unshift(BALL)
    this.source.prioritize(order)
  }

  // ─── 每一帧 ─────────────────────────────────────────────────────────────────

  /** 画面里的、和前后各一段里的都要构建好；从镜头正对着的那一只 `index` 往两边找过去 */
  cover(index: number, x: number, view: number): void {
    this.request(this.stops[index])
    const frameWidth = view * this.aspect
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
  sweep(x: number, view: number): void {
    const frameWidth = view * this.aspect
    const behind = x - (frameWidth * (KEEP_VIEWS + 0.5) + 2)
    const ahead = x + frameWidth * (0.5 + LOOK_VIEWS)
    for (const stop of this.mounted) {
      if (stop.slot && (stop.slot.right < behind || stop.slot.left > ahead)) this.release(stop)
    }
  }

  /**
   * 每一帧：模型还没构建出来的那几只，位置上先由一只精灵球站着；路线的起点、终点上也各有一只（`end` 是终点）。
   * 画面外的收起来
   */
  standIns(index: number, x: number, view: number, end: number | null): void {
    this.balls.prepare()
    const frameWidth = view * this.aspect
    const from = x - frameWidth / 2 - 0.5
    const till = x + frameWidth / 2 + 0.5
    const spots: Spot[] = []
    // 路线两头的精灵球站在这一批的前后位置上
    const start = this.start
    const lead = this.stops[0]?.frame?.push ?? 0
    const trail = this.stops[this.last]?.frame?.push ?? 0
    if (start !== null && start > from && start < till) spots.push({ at: start, push: lead })
    if (end !== null && end > from && end < till) spots.push({ at: end, push: trail })
    for (let i = index; i < this.stops.length; i++) {
      const stop = this.stops[i]
      if (!stop.slot || stop.slot.left > till) break
      if (!stop.shown && !stop.failed && stop.frame) {
        spots.push({ at: stop.slot.origin, push: stop.frame.push })
      }
    }
    for (let i = index - 1; i >= 0; i--) {
      const stop = this.stops[i]
      if (!stop.slot || stop.slot.right < from) break
      if (!stop.shown && !stop.failed && stop.frame) {
        spots.push({ at: stop.slot.origin, push: stop.frame.push })
      }
    }
    this.balls.place(spots, this.shift, view)
  }

  /** 把挂着的模型写到各自的位置上 */
  position(): void {
    for (const stop of this.mounted) {
      const { shown, slot, frame } = stop
      if (shown && slot && frame) {
        // 模型原点（根）就站在整米的站位上；包围盒不对称也不把它挪到中间去
        shown.mounted.root.position.set(slot.origin - this.shift, frame.lift, frame.push)
      }
    }
  }

  /**
   * 画面的宽高比变了：装得下一只要多高的画面、相邻两只之间的空地都会跟着变，所以 frame 和站位都要按新比例重算。
   * 已经挂上的模型不动，重排后重新写到新位置上
   */
  setAspect(aspect: number): void {
    if (aspect === this.aspect) return
    this.aspect = aspect
    // 之前的站位是按旧比例算的：清掉，重新从当前的锚点排开
    for (const stop of this.stops) {
      this.reframe(stop)
      stop.slot = null
    }
    this.place()
    this.onChange()
  }

  // ─── 模型：请求、挂上、排进队伍、释放 ────────────────────────────────────────

  /** 量出它占多宽、画面多高才装得下；量过的（构建阶段的、或者上一次构建出来的）不再量 */
  private measure(stop: Stop, idle: ModelExtent, roar: ModelExtent | null): void {
    if (stop.extent) return
    const scale = stop.entry.gigantamax ? GIGANTAMAX_SCALE : 1
    stop.extent = scaleExtent(idle, roar, scale)
    stop.scale = scale
    this.reframe(stop)
  }

  /** 按当前的宽高比，从量好的范围算它在队伍里占的位置和装下它要的画面 */
  private reframe(stop: Stop): void {
    if (stop.extent) stop.frame = modelFrame(stop.extent, this.aspect, this.floorDepth, baseOf(stop.entry))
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
    const mounted = mountInto({
      built: data.built,
      env: this.environment,
      parent: this.models,
      // 排进队伍之前不画
      visible: false,
      visibilityGroup: stop.entry.group,
      // 超极巨化的模型在数据里只有真实大小的十分之一：放大了再摆
      scale: stop.scale,
      preload: { renderer: this.renderer, scene: this.scene, camera: this.camera },
    })
    stop.shown = {
      mounted,
      roar: data.roar ? { clip: data.roar.clip, seconds: mounted.anim.clips[data.roar.clip].duration } : null,
    }
    this.mounted.add(stop)
    const placed = this.placed
    this.place()
    // 没量过的那一只构建出来才知道自己的位置：排位变了轨道才要重算
    const now = this.placed
    if (placed?.first !== now?.first || placed?.last !== now?.last) this.onChange()
  }

  /** 按当前的 frame 和锚点重排队伍（新挂上的模型补进来，或宽高比变了整体重排），并把挂着的模型写到新位置 */
  private place(): void {
    this.placed = layout(this.stops, this.anchor, this.aspect)
    if (this.placed) this.position()
  }

  private release(stop: Stop): void {
    if (!stop.shown) return
    disposeModel(stop.shown.mounted)
    stop.shown = null
    stop.requested = false
    this.mounted.delete(stop)
  }
}
