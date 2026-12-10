// ─── 大小对比的场景：宝可梦排成一排，镜头从左往右检阅过去 ──────────────────────
//
// 每只宝可梦按真实大小站在方格地面上，面朝镜头，沿着 x 轴从左到右排开，中间都落在整米上。镜头在它们面前匀速
// 向右移，吼叫线（画面中线右边一点）扫到哪一只的中间，它就吼叫一声，镜头不停。画面多高默认固定；过大的那一
// 只前缘一进默认画面，镜头就开始为它退远、提速，后缘一出默认画面就开始回、减速，前后对称。推拉时横移放慢到
// 原来的速度，退远了横移跟着画面变宽而加快。开始（跳转）时镜头停在目标的左边，画面先空着，目标从右边进画。
//
// 模型只在快进入画面时才构建（后台线程，见 modelSource.ts），离开画面一段距离后释放。它在队伍里的位置要等
// 构建好、量出大小才能定：从跳转的目标那一只起向两边依次排开。前面还没排好时镜头不越过去，排好了接着走。
//
// 队伍的坐标是镜头所在的这一段，隔一段就把原点挪到镜头附近的整米上（方格看不出来），走完整条队伍（几公里）
// 也不会因为坐标太大而抖动。

import * as THREE from 'three'
import {
  compareTransparent,
  disposeModel,
  ModelEnvironment,
  type MountedModel,
  mountModel,
  updateTransparentOrder,
} from '../renderer/modelRuntime'
import { DEFAULT_LIGHTING } from '../renderer/sceneLight'
import { COVE_RADIUS, GridRoom, ROOM_COLOURS } from './gridRoom'
import { type LineupModelData, ModelSource, type ModelExtent } from './modelSource'

/** 队伍里的一只 */
export interface LineupEntry {
  id: string
  name: string
  /** 图鉴里的身高，原样带出来显示 */
  height: string
  /**
   * 图鉴身高，米，只给超极巨化的那一些：它们的模型在数据里只有真实大小的十分之一左右（2026-12-10 量过，
   * 带超极巨化标记的 34 只都是，1.3–3.2 米对 14–75 米），给了这个数就放大到它最长的一条边等于它。别的模型
   * 本来就是按真实大小做的，给 null。
   */
  realSize: number | null
  model: string
  /** 显示模型的哪一组可选部件（霜奶仙的糖饰），和详情页一样 */
  group: number
}

export interface LineupProgress {
  /** 镜头正对着的那一只在队伍里的序号 */
  index: number
  /** 镜头到了队尾，停在最后一只的中间 */
  ended: boolean
}

export interface LineupSceneOptions {
  baseUrl?: string
}

/** 镜头的竖直视角 */
const FOV = 30
/** 画面每高 1 米，镜头离队伍的连线多远 */
const VIEW_DISTANCE = 1 / (2 * Math.tan(THREE.MathUtils.degToRad(FOV / 2)))
/** 墙面在模型原点的连线之后多远；再往回一段是弧形转角，模型的背后要留在转角前的平地上 */
const WALL_DISTANCE = 4
const FLOOR_DEPTH = WALL_DISTANCE - COVE_RADIUS - 0.1
/** 一只要退远才装得下的宝可梦（地面到它的最高点）占画面高度的比例，和画面高度（米）的范围 */
const FILL = 0.72
const MIN_VIEW = 0.5
const MAX_VIEW = 90
/** 默认的画面高度（米）：图鉴身高居中的宝可梦（1.3 米上下）占四分之一，一般大小的同框八九只 */
const DEFAULT_VIEW = 5
/**
 * 要退远才装得下的那一些多留的空地，前后对称：镜头在它的前缘进默认画面时开始退远，在后缘出默认画面时开始
 * 回。前面留出默认画面的一半（减去两边的空隙）：它一进画、前一只正好让开中线，镜头当场开始退远，不在空地上
 * 等它。后面留出同样的一半（退远了很快走完），再加上刹下来的 ZOOM_ROOM 和推拉、吼叫线那一段固定的量：后一只
 * 吼叫时画面刚回到默认。都按它要退的倍数算，退得越少留得越少
 */
const ZOOM_ROOM = 0.05
const ZOOM_ROOM_BASE = 2
/** 画面的下缘在地面以下，占画面高度的比例：脚下留一条地面 */
const BELOW_FLOOR = 0.12
/** 横移的速度跟着画面宽走：走完一个画面宽用这么多秒，进画、到正中、出画各三秒半，吼叫来得及演完 */
const SECONDS_PER_VIEW = 7
/** 吼叫线在画面中线右边这么远（每一只自己那个画面宽的比例）：镜头到跟前时它正吼到一半 */
const ROAR_EARLY = 0.2
/** 画面还在推拉时横移放慢到默认速度的这么多（不跟着画面变宽而加快）：推拉和横移叠在一起就是那种来回猛推的感觉 */
const ZOOM_SLOW = 0.5
/** 离目标还差这么多（比例）以上算“还在推拉” */
const ZOOM_TAIL = 0.15
/** 横移的加减速，米/秒²；走得快的时候按大约一秒提到巡航速度算 */
const ACCEL = 1.2
/** 不管画面多宽，行进方向前面至少提前构建多少只，后面多少只 */
const LOOK_AHEAD = 6
const LOOK_BEHIND = 2
/** 前面多备出画面宽的多少（镜头才不用等），后面多少（够回头） */
const LOOK_VIEWS = 1
const BEHIND_VIEWS = 0.25
/** 离开画面超过画面宽的这个倍数才放掉 */
const KEEP_VIEWS = 0.75
/** 一帧里往一边最多看到多少只 */
const MAX_REQUESTS = 40
/** 还没构建好的模型先按这个宽度估它要占的位置（中间落在整米上，一般大小的隔两米多） */
const ASSUMED_WIDTH = 2.5
/** 镜头离队伍坐标的原点超过这么远，就把原点挪过来 */
const REBASE_AT = 200
/** 换进吼叫、换回待机各用多久 */
const ROAR_IN = 0.18
const ROAR_OUT = 0.25
/** 画面高度的进退、镜头让路跟着目标走得多快（临界阻尼，1/秒）：差价越大越慢，不超出默认画面时是 EASE，超出去的倍数取对数再放慢 */
const EASE = 8
const EASE_LOG = 0.9
/** 跳转过来时镜头停在目标左边的画面外，离画面右缘这么远 */
const ENTER = 2

/** 一只宝可梦量出来的尺寸，和由它定下的：在队伍里占多宽、画面多高才装得下它 */
interface Frame {
  /** 包围盒沿着队伍方向的一半宽 */
  half: number
  /** 和挨着的那一只之间留多少空地：跟着体型走，但不无限放大 */
  gap: number
  /** 要退远才装得下的，前面多留的空地：它进画到镜头开始退远的那一段（前一只正好让开中线）；不用退远时为 0 */
  lead: number
  /** 要退远才装得下的，后面多留的空地：镜头退回来的那一段；不用退远时为 0 */
  trail: number
  /** 模型包围盒的中心相对它原点的偏移：队伍里对齐的是中心 */
  centre: number
  /** 背后会进到转角里的，朝镜头挪了多少 */
  z: number
  /** 包围盒的最低点在地面以下多深：模型抬高这些，不陷进地面 */
  lift: number
  /** 装得下它的画面高度（米） */
  view: number
}

/** 在队伍里占的一段：中间落在整米上 */
interface Slot {
  centre: number
  left: number
  right: number
  /** 和左右挨着的两只之间留的空地，和要退远才多留的那一部分 */
  gap: number
  lead: number
  trail: number
}

interface Shown {
  mounted: MountedModel
  /** 吼叫动作（没有的话是特殊攻击的动作）在模型的动作表里是第几个；两个都没有时为 null */
  roar: { clip: number } | null
  defaultClip: number
  extent: ModelExtent
  frame: Frame
}

interface Stop {
  entry: LineupEntry
  /** 构建好并挂进场景的模型 */
  shown: Shown | null
  requested: boolean
  /** 构建失败：在队伍里不占位置，镜头也不对准它 */
  failed: boolean
  /** 在队伍里的位置；还没排到时为 null，释放之后留着 */
  slot: Slot | null
  /** 吼叫线已经扫过它中间；镜头退回去再过来，它再吼一次 */
  passed: boolean
}

/** 镜头沿着队伍的位置和速度，队伍坐标 */
interface Motion {
  x: number
  v: number
}

/** 跟着目标走的数（见 follow） */
interface Spring {
  value: number
  vel: number
}

/** 上一只 / 下一只时镜头滑过去的那一段 */
interface Glide {
  from: number
  to: number
  elapsed: number
  duration: number
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)
const lerp = (a: number, b: number, k: number) => a + (b - a) * k

/** 起止的速度和加速度都是 0：起步和停下都没有顿挫 */
function smootherstep(t: number): number {
  const x = clamp(t, 0, 1)
  return x * x * x * (x * (x * 6 - 15) + 10)
}

/** 临界阻尼的弹簧：跟着目标走，起停都没有速度突变；`rate` 是 easeRate 给的 */
function follow(s: Spring, target: number, dt: number, rate: number): void {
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

/** 弹簧的快慢：差价是默认画面高度的 `zoom` 倍时，超极巨那种六倍左右的约 1.3 秒走到九成，一倍半的半秒多 */
function easeRate(zoom: number): number {
  return EASE / (1 + EASE_LOG * Math.log(Math.max(zoom, 1)))
}

/** 两个范围的并；`b` 没有时就是 `a` */
function union(a: ModelExtent, b: ModelExtent | null | undefined): ModelExtent {
  const min: [number, number, number] = [...a.min]
  const max: [number, number, number] = [...a.max]
  if (b) {
    for (let i = 0; i < 3; i++) {
      min[i] = Math.min(min[i], b.min[i])
      max[i] = Math.max(max[i], b.max[i])
    }
  }
  return { min, max }
}

/** 一个范围最长的一条边，米 */
function longestSide(extent: ModelExtent): number {
  return Math.max(extent.max[0] - extent.min[0], extent.max[1] - extent.min[1], extent.max[2] - extent.min[2])
}

function frameOf(extent: ModelExtent, aspect: number): Frame {
  const spanX = extent.max[0] - extent.min[0]
  const top = Math.max(extent.max[1], 0.1)
  // 高的决定画面多高；又宽又扁的还要放得下它的宽度
  const view = Math.max(clamp(top / FILL, MIN_VIEW, MAX_VIEW), spanX / (FILL * aspect))
  // 空隙跟着体型走，但不无限放大
  const gap = clamp(spanX * 0.15, 0.125, 0.75)
  // 默认画面的一半：镜头从前缘进画退到后缘出画
  const edge = (DEFAULT_VIEW * aspect) / 2
  // 要退远才装得下的才多留空地，按它要退的倍数算
  const pull = view > DEFAULT_VIEW ? clamp(4 * (view / DEFAULT_VIEW - 1), 0, 1) : 0
  return {
    half: spanX / 2,
    gap,
    lead: Math.max(0, edge - 1) * pull,
    trail: (edge + view * aspect * ZOOM_ROOM + ZOOM_ROOM_BASE) * pull,
    centre: (extent.min[0] + extent.max[0]) / 2,
    z: Math.max(0, -extent.min[2] - FLOOR_DEPTH),
    lift: Math.max(0, -extent.min[1]),
    view,
  }
}

export class LineupScene {
  private readonly canvas: HTMLCanvasElement
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 300)
  private readonly environment = new ModelEnvironment()
  private readonly room = new GridRoom()
  private readonly source: ModelSource
  private readonly resizeObserver: ResizeObserver
  private readonly timer = new THREE.Timer()
  private readonly progressListeners = new Set<(progress: LineupProgress) => void>()
  private lastProgress: LineupProgress | null = null
  private rafId = 0
  private disposed = false

  private entries: Stop[] = []
  /** 队伍从这里向两边排开：跳转时对准的那一只 */
  private origin = 0
  /** 镜头正对着的那一只 */
  private index = 0
  /** 队伍坐标里的哪一点在世界坐标的原点上 */
  private shift = 0
  /** 排好的那一段的首尾（序号），中间没有缺口；一只都没排好时为 null */
  private placed: { first: number; last: number } | null = null
  private motion: Motion = { x: 0, v: 0 }
  /** 画面能看到多高（米），和为了不钻进朝镜头挪过来的模型、镜头再让出的距离 */
  private readonly view: Spring = { value: DEFAULT_VIEW, vel: 0 }
  private readonly push: Spring = { value: 0, vel: 0 }
  /** 上面两个这一刻的目标 */
  private readonly target = { view: DEFAULT_VIEW, push: 0 }
  private glide: Glide | null = null
  /** 跳转之后还在从左边走向目标；暂停时跳转的，走到了就停在它中间 */
  private approaching = false
  /** 滑过去之后正对着它、等它吼叫的那一只；-1 是没有 */
  private hail = -1
  private readonly roaring = new Set<Stop>()
  private playing = true
  private speed = 1
  /** 每跳转一次加一：之前提出的请求回来时据此作废 */
  private generation = 0
  private readonly mounted = new Set<Stop>()

  constructor(canvas: HTMLCanvasElement, options: LineupSceneOptions = {}) {
    this.canvas = canvas
    // Unity shaders already operate in linear space and encode sRGB at fragment exit
    THREE.ColorManagement.enabled = false
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: true,
      stencil: true,
      preserveDrawingBuffer: true,
    })
    if (!gl) {
      throw new Error('WebGL2 is not supported in this browser')
    }
    this.renderer = new THREE.WebGLRenderer({
      canvas,
      context: gl,
      antialias: true,
      stencil: true,
      preserveDrawingBuffer: true,
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace
    this.renderer.setClearColor(new THREE.Color(ROOM_COLOURS.paper.x, ROOM_COLOURS.paper.y, ROOM_COLOURS.paper.z))

    this.environment.light.apply(DEFAULT_LIGHTING)
    this.scene.add(this.room.surface)
    // Unity-style transparent draw sorting over every model of the row
    this.scene.onBeforeRender = () => {
      for (const stop of this.mounted) updateTransparentOrder(stop.shown!.mounted, this.camera)
    }
    this.renderer.setTransparentSort(compareTransparent)

    this.source = new ModelSource(options.baseUrl)
    this.timer.connect(document)

    const parent = canvas.parentElement ?? canvas
    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(parent)
    this.resize()
    this.applyPose()
    this.rafId = requestAnimationFrame(this.tick)
  }

  // ─── 给页面的接口 ───────────────────────────────────────────────────────────

  /** 队伍：按给出的先后从左到右排。镜头立刻对准第 `start` 只（缺省是第一只） */
  setEntries(entries: LineupEntry[], start = 0): void {
    this.entries = entries.map((entry) => ({
      entry,
      shown: null,
      requested: false,
      failed: false,
      slot: null,
      passed: false,
    }))
    this.seek(start)
  }

  /** 队伍从第 `index` 只重新排开，别处的模型都放掉；镜头停在它左边的画面外，走着去接它 */
  seek(index: number): void {
    if (!this.entries.length) return
    const i = clamp(Math.round(index), 0, this.entries.length - 1)
    this.generation++
    this.source.cancelAll()
    for (const stop of [...this.mounted]) this.release(stop)
    for (const stop of this.entries) {
      stop.slot = null
      stop.failed = false
      stop.requested = false
      stop.passed = false
    }
    this.origin = i
    this.index = i
    this.hail = -1
    this.shift = 0
    this.placed = null
    this.glide = null
    this.approaching = true
    this.motion = { x: (-DEFAULT_VIEW * this.camera.aspect) / 2 - ENTER, v: 0 }
    this.ensureCoverage()
    this.prioritize()
    this.notify()
  }

  setPlaying(playing: boolean): void {
    this.playing = playing
  }

  setSpeed(speed: number): void {
    this.speed = clamp(Number(speed) || 1, 0.25, 8)
  }

  /** 上一只 / 下一只：滑到挨着的那一只的中间，它吼叫一声，镜头从那儿接着走 */
  step(direction: 1 | -1): void {
    const to = this.neighbour(this.index, direction)
    if (to < 0) return
    const from = this.motion.x
    const target = this.entries[to].slot!.centre
    this.hail = to
    this.approaching = false
    this.glide = {
      from,
      to: target,
      elapsed: 0,
      duration: clamp(0.6 + (1.2 * Math.abs(target - from)) / this.frameWidth(), 0.6, 2.4),
    }
    this.notify()
  }

  get progress(): LineupProgress {
    return { index: this.index, ended: this.ended }
  }

  onProgress(fn: (progress: LineupProgress) => void): () => void {
    this.progressListeners.add(fn)
    return () => {
      this.progressListeners.delete(fn)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.generation++
    cancelAnimationFrame(this.rafId)
    this.timer.dispose()
    this.resizeObserver.disconnect()
    this.source.dispose()
    for (const stop of [...this.mounted]) this.release(stop)
    this.progressListeners.clear()
    this.room.dispose()
    this.environment.dispose()
    this.renderer.dispose()
  }

  // ─── 每一帧 ─────────────────────────────────────────────────────────────────

  private readonly tick = (timestamp: number): void => {
    if (this.disposed) return
    this.timer.update(timestamp)
    const dt = Math.max(0, Math.min(this.timer.getDelta(), 0.1))
    // 暂停时着色器里的火苗、烟照常流动
    this.environment.light.time += dt
    this.move(dt)
    if (Math.abs(this.motion.x - this.shift) >= REBASE_AT) this.rebase()
    // 接到跳转的目标了
    const origin = this.entries[this.origin]
    if (this.approaching && origin?.slot && this.motion.x >= origin.slot.centre) this.approaching = false
    this.fitView(dt)
    this.animateModels(dt)
    this.ensureCoverage()
    this.sweep()
    this.salute()
    this.track()
    this.applyPose()
    this.renderer.render(this.scene, this.camera)
    this.rafId = requestAnimationFrame(this.tick)
  }

  /** 镜头沿着队伍走一步：匀速向右，暂停、前面还没排好、到了队尾都是缓缓停下，再接着走也是缓缓起步 */
  private move(dt: number): void {
    const glide = this.glide
    const m = this.motion
    if (glide) {
      glide.elapsed += dt
      const k = smootherstep(glide.elapsed / glide.duration)
      m.x = lerp(glide.from, glide.to, k)
      m.v = 0
      if (k >= 1) this.glide = null
      return
    }
    const cruise = this.cruiseSpeed()
    // 加速和刹车都按眼前较快的那个算：退远了走到一半开始推拉，刹下来才利落
    const accel = Math.max(ACCEL, 1.5 * Math.max(cruise, m.v))
    // 离前面那道线还剩多远：按匀减速算出来的限速，挨着它时正好停下
    const room = this.limit() - m.x
    // 跳转之后哪怕是暂停着也走着去接目标
    const moving = this.playing || this.approaching
    const want = Math.min(moving ? cruise : 0, room > 0 ? Math.sqrt(2 * accel * room) : 0)
    m.v += clamp(want - m.v, -accel * dt, accel * dt)
    m.x += m.v * dt
  }

  /** 横移的速度（米/秒）：跟着画面宽走，退远了画面里滚过的快慢不变；画面还在推拉的那段时间放慢到默认速度的一部分 */
  private cruiseSpeed(): number {
    const zoom = clamp(
      Math.max(
        Math.abs(this.target.view - this.view.value) / (ZOOM_TAIL * Math.max(this.target.view, this.view.value)),
        Math.abs(this.target.push - this.push.value) / 2,
      ),
      0,
      1,
    )
    const frame = (this.frameWidth() / SECONDS_PER_VIEW) * this.speed
    const slow = (DEFAULT_VIEW * this.camera.aspect * ZOOM_SLOW * this.speed) / SECONDS_PER_VIEW
    return lerp(frame, slow, zoom)
  }

  /**
   * 镜头最多走到哪儿（队伍坐标）：画面的右缘不超出排好的那一段；到了队尾就停在最后一只的中间。线落在镜头
   * 后面（刚跳转过来、画面刚变宽）时镜头不倒退，就地等着
   */
  private limit(): number {
    const last = this.placed?.last ?? -1
    const stop = this.entries[last]
    if (!stop?.slot) return this.motion.x
    let line = last >= this.lastEntry() ? stop.slot.centre : stop.slot.right - this.frameWidth() / 2
    // 暂停时跳转过来的：走到目标中间就停
    const halt = !this.playing && this.approaching ? this.entries[this.origin].slot?.centre : undefined
    if (halt !== undefined) line = Math.min(line, halt)
    return Math.max(line, this.motion.x)
  }

  /** 最后一只没失败的在队伍里的序号 */
  private lastEntry(): number {
    let i = this.entries.length - 1
    while (i >= 0 && this.entries[i].failed) i--
    return i
  }

  private get ended(): boolean {
    const stop = this.entries[this.lastEntry()]
    return !!stop?.slot && this.motion.x >= stop.slot.centre - 1e-6
  }

  /**
   * 这一刻在场上（前缘进了默认画面、后缘还没出去）的每一只都要装得下：定下画面高度，和镜头要为挪到前面的模型
   * 让出多少
   */
  private fitView(dt: number): void {
    const x = this.motion.x
    // 默认画面的一半：大的前缘到了右边那一点就开始退远，后缘到了左边那一点才开始回，前后对称
    const edge = (DEFAULT_VIEW * this.camera.aspect) / 2
    let view = DEFAULT_VIEW
    let push = 0
    for (const stop of this.mounted) {
      const { slot, shown } = stop
      if (!slot || !shown) continue
      if (slot.left <= x + edge && slot.right >= x - edge) {
        view = Math.max(view, shown.frame.view)
        push = Math.max(push, shown.frame.z)
      }
    }
    this.target.view = view
    this.target.push = push
    follow(this.view, view, dt, easeRate(Math.max(view, this.view.value) / DEFAULT_VIEW))
    follow(this.push, push, dt, easeRate(1 + Math.max(push, this.push.value) / DEFAULT_VIEW))
  }

  private animateModels(dt: number): void {
    const [left, right] = this.viewRange()
    for (const stop of this.mounted) {
      const shown = stop.shown
      // 还没排进队伍的不画
      if (!shown || !stop.slot) continue
      // 画面外的模型不画也不动（各只的待机不会同时起步），回到画面里接着走
      const visible = stop.slot.right > left - 0.5 && stop.slot.left < right + 0.5
      const root = shown.mounted.root
      if (root.visible !== visible) root.visible = visible
      if (visible) shown.mounted.anim.update(dt)
    }
    // 吼叫播完了就换回待机
    for (const stop of this.roaring) {
      const shown = stop.shown
      const time = shown?.mounted.anim.getClipTime()
      if (!shown || !time || time.time >= time.duration - 1e-3) {
        if (shown) {
          shown.mounted.anim.looping = true
          shown.mounted.anim.playClipBlended(shown.defaultClip, ROAR_OUT)
        }
        this.roaring.delete(stop)
      }
    }
  }

  private applyPose(): void {
    const view = this.view.value
    const push = this.push.value
    // 镜头平视，正对队伍
    this.camera.position.set(this.motion.x - this.shift, view * (0.5 - BELOW_FLOOR), push + view * VIEW_DISTANCE)
    this.camera.quaternion.identity()
    const z = this.camera.position.z
    this.camera.near = clamp((z - push) * 0.03, 0.02, 1)
    this.camera.far = z + WALL_DISTANCE + 80
    this.camera.updateProjectionMatrix()
    const halfTan = Math.tan(THREE.MathUtils.degToRad(FOV / 2))
    const toWall = z + WALL_DISTANCE
    this.room.fit(
      this.camera.position.x,
      toWall * halfTan * this.camera.aspect * 1.2 + 5,
      z,
      WALL_DISTANCE,
      this.camera.position.y + toWall * halfTan * 1.3 + 5,
    )
  }

  private resize(): void {
    if (this.disposed) return
    const rect = (this.canvas.parentElement ?? this.canvas).getBoundingClientRect()
    const width = Math.max(1, Math.floor(rect.width))
    const height = Math.max(1, Math.floor(rect.height))
    this.renderer.setSize(width, height, false)
    this.camera.aspect = width / height
    // 画面的宽高比变了：放得下一只宝可梦要的画面高度也跟着变
    for (const stop of this.mounted) {
      if (stop.shown) stop.shown.frame = frameOf(stop.shown.extent, this.camera.aspect)
    }
    for (const stop of this.mounted) this.position(stop)
  }

  // ─── 时间线上的几步 ─────────────────────────────────────────────────────────

  /** 沿 `direction` 离 `from` 最近的一只没失败的排好了的；没有了返回 -1 */
  private neighbour(from: number, direction: 1 | -1): number {
    for (let i = from + direction; i >= 0 && i < this.entries.length; i += direction) {
      const stop = this.entries[i]
      // 失败的那一只在队伍里不占位置，不停在它那里
      if (stop.failed) continue
      // 没排好的那一只挡在前面：它后面的都还没排
      return stop.slot ? i : -1
    }
    return -1
  }

  /** 吼叫线扫到哪一只的中间，它就吼叫一声；滑到、跳到正对着的那一只不用扫过也算 */
  private salute(): void {
    for (const stop of this.mounted) {
      const { slot, shown } = stop
      if (!slot || !shown) continue
      const passed = this.roarLine(shown) >= slot.centre
      if (passed === stop.passed) continue
      stop.passed = passed
      this.startRoar(stop)
    }
    if (this.hail < 0 || this.glide) return
    const stop = this.entries[this.hail]
    if (stop.shown && stop.slot) {
      this.startRoar(stop)
    } else if (stop.failed) {
      this.hail = -1
    }
  }

  /**
   * 吼叫线：画面中线右边一点的那条，横移时从左往右扫过队伍。按每一只自己那个画面算：大的退远了，它的线离中线
   * 也远；别的那些还是按默认画面算，不会在它退远的画面里小小地就先吼完
   */
  private roarLine(shown: Shown): number {
    return this.motion.x + ROAR_EARLY * Math.max(DEFAULT_VIEW, shown.frame.view) * this.camera.aspect
  }

  private startRoar(stop: Stop): void {
    if (this.hail >= 0 && this.entries[this.hail] === stop) this.hail = -1
    const shown = stop.shown
    if (!shown?.roar) return
    shown.mounted.anim.looping = false
    shown.mounted.anim.playClipBlended(shown.roar.clip, ROAR_IN)
    this.roaring.add(stop)
  }

  /**
   * 镜头正对着的那一只：中间在镜头左边（或正上）的排好了的里面最靠右的那一只。刚跳转过来时镜头还在目标
   * 的左边，这时候对着的就是目标，不算它左边那一只
   */
  private track(): void {
    const x = this.motion.x
    let i = this.index
    const origin = this.entries[this.origin]
    const approaching = i === this.origin && !!origin?.slot && origin.slot.centre > x
    for (let cur = this.entries[i]; !approaching && cur?.slot && cur.slot.centre > x; cur = this.entries[i]) i--
    for (let next = this.entries[i + 1]; next?.slot && next.slot.centre <= x; next = this.entries[i + 1]) i++
    if (i !== this.index) {
      this.index = i
      this.prioritize()
    }
    this.notify()
  }

  /** 队伍坐标的原点挪到镜头附近的整米上：模型都站在整米上，挪完还站在粗线上，方格在画面里不变 */
  private rebase(): void {
    this.shift = Math.round(this.motion.x)
    for (const stop of this.mounted) this.position(stop)
  }

  private prioritize(): void {
    const order: string[] = []
    for (let n = 0; n < MAX_REQUESTS; n++) {
      for (const i of [this.index + n, this.index - n]) {
        const entry = this.entries[i]?.entry
        if (entry && !order.includes(entry.model)) order.push(entry.model)
      }
    }
    this.source.prioritize(order)
  }

  // ─── 模型：请求、挂上、排进队伍、释放 ────────────────────────────────────────

  /** 画面能看到多宽，米 */
  private frameWidth(): number {
    return this.view.value * this.camera.aspect
  }

  /** 镜头左右看得到的范围，队伍坐标 */
  private viewRange(): [number, number] {
    const half = this.frameWidth() / 2
    return [this.motion.x - half, this.motion.x + half]
  }

  /** 画面里的、和前后各一段里的都要构建好；从镜头正对着的那一只往两边找过去 */
  private ensureCoverage(): void {
    this.request(this.entries[this.index])
    const [left, right] = this.viewRange()
    const width = this.frameWidth()
    const ahead = right + width * LOOK_VIEWS
    const behind = left - width * BEHIND_VIEWS
    for (const dir of [1, -1] as const) {
      const atLeast = dir > 0 ? LOOK_AHEAD : LOOK_BEHIND
      let edge = this.motion.x
      for (let n = 1; n <= MAX_REQUESTS; n++) {
        const next = this.entries[this.index + dir * n]
        if (!next) break
        // 排好的按它真实的边算，没排的按估计的宽度
        edge = next.slot ? (dir > 0 ? next.slot.right : next.slot.left) : edge + dir * ASSUMED_WIDTH
        const inRange = dir > 0 ? edge < ahead : edge > behind
        if (!inRange && n > atLeast) break
        this.request(next)
      }
    }
  }

  private request(stop: Stop): void {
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
      },
    )
  }

  private show(stop: Stop, data: LineupModelData): void {
    if (stop.shown || this.disposed) return
    const mounted = mountModel(data.built, this.environment)
    mounted.anim.visibilityGroupIndex = stop.entry.group
    mounted.anim.playClip(data.defaultClip)
    const extent = union(data.idle, data.roar?.extent)
    // 超极巨化的模型不按真实大小做：放到图鉴身高那么大，后面量它、排它用的都是放大后的
    const scale = stop.entry.realSize ? stop.entry.realSize / longestSide(extent) : 1
    if (scale !== 1) {
      mounted.root.scale.setScalar(scale)
      for (let i = 0; i < 3; i++) {
        extent.min[i] *= scale
        extent.max[i] *= scale
      }
    }
    stop.shown = {
      mounted,
      roar: data.roar ? { clip: data.roar.clip } : null,
      defaultClip: data.defaultClip,
      extent,
      frame: frameOf(extent, this.camera.aspect),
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
    this.place()
  }

  /**
   * 把构建好的模型排进队伍：从跳转时对准的那一只起，往两边一只接一只，中间都落在整米上（往右挪到下一个整米，
   * 往左挪到上一个）。释放过又构建回来的留着原来的位置，但模型是新挂上的，位置要重新写
   */
  private place(): void {
    // 新排进去的：镜头已经过了它中间的算吼过了，还在前头的下一帧按吼叫线算
    const assign = (stop: Stop, slot: Slot): void => {
      stop.slot = slot
      stop.passed = slot.centre < this.motion.x
    }
    const origin = this.entries[this.origin]
    if (origin && !origin.slot) {
      if (origin.shown) {
        const { half, gap, lead, trail } = origin.shown.frame
        assign(origin, { centre: 0, left: -half, right: half, gap, lead, trail })
      } else if (origin.failed) {
        assign(origin, { centre: 0, left: 0, right: 0, gap: 0, lead: 0, trail: 0 })
      }
    }
    if (origin?.slot) {
      for (const dir of [1, -1] as const) {
        // 前一只没失败的在这一侧的边，它的空地，和它这一旁为镜头多留的空地
        let edge = dir > 0 ? origin.slot.right : origin.slot.left
        let gap = origin.slot.gap
        let extra = dir > 0 ? origin.slot.trail : origin.slot.lead
        for (let i = this.origin + dir; ; i += dir) {
          const stop = this.entries[i]
          if (!stop) break
          if (stop.slot) {
            // 释放过的留着原来的位置，后面的接着它排
            if (!stop.failed) {
              edge = dir > 0 ? stop.slot.right : stop.slot.left
              gap = stop.slot.gap
              extra = dir > 0 ? stop.slot.trail : stop.slot.lead
            }
          } else if (stop.failed) {
            assign(stop, { centre: edge, left: edge, right: edge, gap: 0, lead: 0, trail: 0 })
          } else if (stop.shown) {
            const { half, gap: own, lead, trail } = stop.shown.frame
            const mine = dir > 0 ? lead : trail
            // 多留的空地只为一头是一般大小的时候给的：大的挨着大的，镜头本来就在远处，挨着排就行
            const room = extra > 0 && mine > 0 ? 0 : extra + mine
            const need = edge + dir * (gap + own + room + half)
            // 浮点误差别把正好在整米上的推到下一个整米去
            const centre = dir > 0 ? Math.ceil(need - 1e-6) : Math.floor(need + 1e-6)
            assign(stop, { centre, left: centre - half, right: centre + half, gap: own, lead, trail })
            edge = centre + dir * half
            gap = own
            extra = dir > 0 ? trail : lead
          } else {
            // 没构建好的那一只挡着：后面的位置要接着它排
            break
          }
        }
      }
      let first = this.origin
      let last = this.origin
      while (this.entries[first - 1]?.slot) first--
      while (this.entries[last + 1]?.slot) last++
      this.placed = { first, last }
      // 释放过又构建回来的是新挂上的模型，位置要重新写
      for (const stop of this.mounted) this.position(stop)
    }
    this.notify()
  }

  private position(stop: Stop): void {
    const shown = stop.shown
    const { slot } = stop
    if (!shown || !slot) return
    shown.mounted.root.position.set(slot.centre - shown.frame.centre - this.shift, shown.frame.lift, shown.frame.z)
  }

  /** 离开画面足够远的模型放掉，回去时再构建到原来的位置上 */
  private sweep(): void {
    const [left, right] = this.viewRange()
    const keep = this.frameWidth() * KEEP_VIEWS + 2
    for (const stop of this.mounted) {
      if (!stop.slot) continue
      if (stop.slot.right < left - keep || stop.slot.left > right + keep) this.release(stop)
    }
  }

  private release(stop: Stop): void {
    if (!stop.shown) return
    this.roaring.delete(stop)
    disposeModel(stop.shown.mounted)
    stop.shown = null
    stop.requested = false
    this.mounted.delete(stop)
  }

  private notify(): void {
    const progress = this.progress
    const last = this.lastProgress
    if (last && last.index === progress.index && last.ended === progress.ended) {
      return
    }
    this.lastProgress = progress
    for (const fn of this.progressListeners) fn(progress)
  }
}
