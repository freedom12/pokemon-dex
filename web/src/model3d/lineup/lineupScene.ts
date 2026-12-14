// ─── 大小对比的场景：宝可梦排成一排，镜头从左往右检阅过去 ──────────────────────
//
// 每只宝可梦按真实大小站在方格地面上，面朝镜头，沿着 x 轴从左到右排开，根（模型原点）都落在整米上。镜头在它们面前向右
// 检阅，走到哪一只的正中时它正好吼到一半，镜头不停。画面多高默认固定；过大的那些前后各留出一段空地，镜头只在
// 空地里缓入缓出地退远、回来，走完的那一刻它刚到画面中线 —— 它在画面正中的整段时间里画面是定住的，前后的宝可梦
// 过中线时也一样。跳转时镜头直接落在那一只的正中，它就在画面正中；之后接着往右检阅。
//
// 路线有头有尾，两头各站着一只精灵球（队伍里哪一只的模型还没构建出来，位置上也是它先站着）：起点是第一只
// 整个还在画面外时的头一个整米，镜头从对着它开始；终点是最后一只整个出了画面之后的头一个整米，镜头走到那儿停。
//
// 这里只把三样东西串起来，每一帧：
//   队伍（row.ts）      谁站在哪儿，模型什么时候构建、挂上、放掉。位置要量过模型才定，前面还没排好时镜头不越过去
//   轨道（track.ts）    走到哪儿画面多高、横移多快、还要多久走到哪一只，到哪儿为止
//   镜头车（dolly.ts）  沿着轨道走，画面高度、让路跟着轨道变
//
// 队伍的坐标是镜头所在的这一段，隔一段就把原点挪到镜头附近的整米上（方格看不出来），走完整条队伍（几公里）
// 也不会因为坐标太大而抖动。

import * as THREE from 'three'
import type { MountedModel } from '../renderer/modelRuntime'
import { RenderSurface } from '../renderer/renderSurface'
import { DEFAULT_LIGHTING, type SceneLight } from '../renderer/sceneLight'
import { EnhancedRender } from '../enhance/enhancedRender'
import { Dolly } from './dolly'
import { FloorLabel } from './floorLabel'
import { COVE_RADIUS, GridRoom, ROOM_COLOURS } from './gridRoom'
import { ModelSource } from './modelSource'
import { RoarClock } from './roarClock'
import { type LineupEntry, Row } from './row'
import { Track } from './track'

export type { LineupEntry }

export interface LineupProgress {
  /** 镜头正对着的那一只在队伍里的序号 */
  index: number
  /** 镜头到了路线的终点：最后一只已经整个出了画面，正对着终点上的精灵球 */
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
/** 画面的下缘在地面以下，占画面高度的比例：脚下留一条地面 */
const BELOW_FLOOR = 0.12
/** 镜头离队伍坐标的原点超过这么远，就把原点挪过来 */
const REBASE_AT = 200

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

export class LineupScene {
  /** 渲染器、场景、相机、循环和它们的不变量（见 renderSurface.ts） */
  private readonly surface: RenderSurface
  // 下面几个是 surface 的部件，借出来让这个类的其余部分不必到处写 this.surface.*
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene: THREE.Scene
  private readonly camera: THREE.PerspectiveCamera
  private readonly light: SceneLight
  /** 模型都挂在它里面（队伍往这里加，放掉时摘下来）：增强渲染也把它当根节点 */
  private readonly holder = new THREE.Group()
  private enhance: EnhancedRender | null = null
  /** 舞台版本：场上的模型集合变一次加一（见 `stageVersion()`） */
  private stage = 0
  /** 上一版舞台上挂着的模型根节点：和它比得出集合换没换 */
  private readonly stageRoots: THREE.Object3D[] = []
  private readonly room = new GridRoom()
  private readonly row: Row
  private readonly floorLabel: FloorLabel
  private readonly progressListeners = new Set<(progress: LineupProgress) => void>()
  /** 宝可梦开始播吼叫动作的监听：页面据此同步播放叫声 */
  private readonly roarListeners = new Set<(index: number) => void>()
  private lastProgress: LineupProgress | null = null
  private disposed = false

  private readonly dolly = new Dolly()
  private track: Track = new Track([], 1)
  /** 队伍排进了新的一只，或者画面宽高比、速度倍率变了：下一帧重算轨道 */
  private dirty = false
  /** 镜头正对着的那一只 */
  private index = 0
  private readonly roars: RoarClock
  private playing = true
  private speed = 1

  constructor(canvas: HTMLCanvasElement, options: LineupSceneOptions = {}) {
    this.surface = new RenderSurface({
      canvas,
      fov: FOV,
      near: 0.05,
      far: 300,
      backgroundColor: new THREE.Color(ROOM_COLOURS.paper.x, ROOM_COLOURS.paper.y, ROOM_COLOURS.paper.z),
    })
    this.renderer = this.surface.renderer
    this.scene = this.surface.scene
    this.camera = this.surface.camera
    this.light = this.surface.environment.light

    this.light.apply(DEFAULT_LIGHTING)
    this.scene.add(this.room.surface)
    this.floorLabel = new FloorLabel(this.scene, canvas, this.renderer.capabilities.getMaxAnisotropy())

    this.scene.add(this.holder)
    this.row = new Row({
      source: new ModelSource(options.baseUrl),
      scene: this.scene,
      models: this.holder,
      camera: this.camera,
      environment: this.surface.environment,
      renderer: this.renderer,
      floorDepth: FLOOR_DEPTH,
      onChange: () => {
        this.dirty = true
      },
    })
    this.roars = new RoarClock((stop) => {
      const index = this.row.indexOf(stop)
      if (index < 0) return
      for (const fn of this.roarListeners) fn(index)
    })
    // 透明排序每帧按"场上挂着的模型"算距离：
    // Unity-style transparent draw sorting over every model of the row
    this.surface.trackModels(() => this.shownModels())
    // 画面的宽高比变了：装得下一只宝可梦要的画面高度和相邻间距都跟着变，要重排站位
    this.surface.onResize(() => this.row.setAspect(this.camera.aspect))
    this.row.setAspect(this.camera.aspect)
    this.applyPose()
    this.surface.start((dt, draw) => this.frame(dt, draw))
  }

  /** 场上挂着的模型（透明排序用） */
  private *shownModels(): Generator<MountedModel> {
    for (const stop of this.row.mounted) {
      if (stop.shown) yield stop.shown.mounted
    }
  }

  // ─── 给页面的接口 ───────────────────────────────────────────────────────────

  /** 队伍：按给出的先后从左到右排。镜头先落在路线的起点上，从那儿开始检阅 */
  setEntries(entries: LineupEntry[]): void {
    this.row.setEntries(entries)
    this.seekStart()
  }

  /**
   * 队伍从第 `index` 只重新排开，别处的模型都放掉；镜头直接落在它的站位（模型原点）上，它就在画面正中，从头吼一声
   */
  seek(index: number): void {
    if (!this.row.length) return
    this.jump(clamp(Math.round(index), 0, this.row.length - 1), 'centre')
  }

  /** 镜头跳到路线的起点：第一只整个还在画面右边时镜头所在的头一个整米，那儿摆着一只精灵球 */
  seekStart(): void {
    if (!this.row.length) return
    this.jump(0, 'start')
  }

  /** 镜头跳到路线的终点：最后一只整个出了画面之后的头一个整米，那儿摆着一只精灵球 */
  seekEnd(): void {
    if (!this.row.length) return
    this.jump(Math.max(this.row.last, 0), 'end')
  }

  /**
   * 队伍从第 `index` 只重新排开、轨道重算，然后把镜头放到 `target` 上：它的站位、路线的起点，或者路线的终点。
   * 落在站位上时它就在画面正中，从头吼一声；起点、终点上没有宝可梦（只有一只精灵球），不用吼
   */
  private jump(index: number, target: 'start' | 'centre' | 'end'): void {
    this.row.reset(index)
    this.index = index
    this.retrack()
    const slot = this.row.at(index)?.slot
    const fallback = slot?.origin ?? 0
    const x =
      target === 'start' ? (this.row.start ?? fallback) : target === 'end' ? (this.track.end ?? fallback) : fallback
    if (target === 'centre') this.roars.hailAt(index)
    else this.roars.clearHail()
    this.dolly.placeAt(x, this.track)
    this.row.cover(index, x, this.dolly.height)
    this.row.prioritize(index)
    this.notify()
  }

  setPlaying(playing: boolean): void {
    this.playing = playing
  }

  setSpeed(speed: number): void {
    this.speed = clamp(Number(speed) || 1, 0.25, 8)
    this.dirty = true
  }

  /**
   * 导出视频用：不再自己走 rAF，每一帧由 `advance` 按固定的步长推 —— 画面和动画都只跟步长有关，
   * 同一段输入每次跑出来的帧是一样的
   */
  setManual(manual: boolean): void {
    this.surface.setManual(manual)
  }

  /**
   * 走一帧并画出来：`dt` 是这一帧的时长（秒），导出视频时由外面一帧一帧地推。
   * `draw` 为 false 时只推进状态、不渲染（续跑时快速把镜头推到断点用）：动画、吼叫、排位都照走
   */
  advance(dt: number, draw = true): void {
    if (this.disposed) return
    this.surface.advance(dt, draw)
  }

  /** 增强渲染：阴影、高光、环境反射、遮蔽（模型查看页的那一套）。模型是这个场景的，阴影按整条队伍近似 */
  setEnhanced(enabled: boolean): void {
    if (enabled) {
      if (!this.enhance) this.enhance = new EnhancedRender()
      this.enhance.configure({ enabled: true })
    } else {
      this.enhance?.configure({ enabled: false })
    }
  }

  /** 还在构建的模型数：导出时等它归零，画面才不会缺一只 */
  get building(): number {
    return this.row.building
  }

  /**
   * 每只宝可梦站在画面正中时，从路线的起点算起要多少秒（导出视频的时间轴清单用）。
   * 还没排到的、构建失败的给 null
   */
  centreTimes(): (number | null)[] {
    const start = this.row.start
    if (start === null) return []
    return this.row.origins().map((origin) => (origin === null ? null : this.track.secondsBetween(start, origin)))
  }

  /** 上一只 / 下一只：滑到挨着的那一只的站位，它吼叫一声，镜头从那儿接着走 */
  step(direction: 1 | -1): void {
    const to = this.row.neighbour(this.index, direction)
    const target = this.row.at(to)?.slot?.origin
    if (target === undefined) return
    this.roars.hailAt(to)
    this.dolly.glideTo(target, this.frameWidth)
  }

  /**
   * 画面中心在它的包围盒里的那一只：它的名牌到这时候出现。正对着的那一只的站位已经在画面中心左边，它的包围盒
   * 也是，所以只往前找。失败的那只是块空地，不算
   */
  private get entered(): number {
    let i = this.index
    for (let n = i + 1; ; n++) {
      const next = this.row.at(n)
      if (!next?.slot || next.slot.left > this.dolly.x) break
      if (!next.failed) i = n
    }
    return i
  }

  onProgress(fn: (progress: LineupProgress) => void): () => void {
    this.progressListeners.add(fn)
    return () => {
      this.progressListeners.delete(fn)
    }
  }

  /** 宝可梦开始播吼叫动作时回调，参数是它在队伍里的序号；返回取消监听 */
  onRoar(fn: (index: number) => void): () => void {
    this.roarListeners.add(fn)
    return () => {
      this.roarListeners.delete(fn)
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.enhance?.dispose()
    this.row.dispose()
    this.floorLabel.dispose()
    this.progressListeners.clear()
    this.roarListeners.clear()
    this.room.dispose()
    // 渲染器、环境、循环和尺寸监听都归 surface
    this.surface.dispose()
  }

  // ─── 每一帧 ─────────────────────────────────────────────────────────────────

  /** 走一帧：`dt` 是这一帧的时长（秒）；`draw` 为 false 时不渲染。时钟由 surface 推进 */
  private frame(dt: number, draw = true): void {
    if (this.dirty) this.retrack()
    this.dolly.advance(dt, this.track, this.halt(), this.playing)
    const x = this.dolly.x
    if (Math.abs(x - this.row.shift) >= REBASE_AT) this.rebase()
    this.row.cover(this.index, x, this.dolly.height)
    this.row.sweep(x, this.dolly.height)
    this.row.standIns(this.index, x, this.dolly.height, this.track.end)
    this.roars.update(this.row, this.track, this.dolly)
    const facing = this.row.facing(x, this.index)
    if (facing !== this.index) {
      this.index = facing
      this.row.prioritize(facing)
    }
    this.animate(dt)
    this.applyPose()
    if (draw) {
      if (this.enhance) this.enhanceFrame()
      this.floorLabel.update(this.row, x, this.entered, this.dolly.height, this.camera, dt)
      this.renderer.render(this.scene, this.camera)
    }
    this.notify()
  }

  /**
   * 增强渲染：阴影、高光、环境反射、遮蔽。它按"一个模型的包围盒和落脚点"工作，这里用整段队伍可见部分的
   * 包围盒顶上 —— 阴影和地面阴影是按整条队伍近似的，不是逐只精确
   */
  private enhanceFrame(): void {
    const enhance = this.enhance
    if (!enhance) return
    enhance.beforeFrame({
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      root: this.holder,
      // 场上的模型集合变了（多的、少的、换了某一只）：舞台版本加一，扩展据此重新收一遍部件
      stageVersion: this.stageVersion(),
      bounds: this.mountedBounds(),
      lightDir: this.light.worldDir,
      // 地面阴影落在镜头正下方：整条队伍共用一块，避免每只都画一块
      ground: new THREE.Vector3(this.dolly.x - this.row.shift, 0, this.dolly.push),
    })
  }

  /**
   * 舞台的版本：场上挂着的模型的根节点，和上次比变了就加一。看的是身份而不是数量 ——
   * 数量不变但换了某一只（一只放掉、另一只挂上）也要让增强渲染重收
   */
  private stageVersion(): number {
    const roots = this.stageRoots
    let n = 0
    for (const stop of this.row.mounted) {
      if (!stop.shown) continue
      if (roots[n] !== stop.shown.mounted.root) {
        roots.length = 0
        for (const other of this.row.mounted) {
          if (other.shown) roots.push(other.shown.mounted.root)
        }
        return ++this.stage
      }
      n++
    }
    if (roots.length !== n) {
      roots.length = n
      return ++this.stage
    }
    return this.stage
  }

  /** 挂着的那几只合起来的包围盒：增强渲染的阴影相机按它铺 */
  private mountedBounds(): THREE.Box3 {
    const box = new THREE.Box3()
    const root = this.holder
    root.updateWorldMatrix(true, true)
    for (const stop of this.row.mounted) {
      if (stop.shown) box.expandByObject(stop.shown.mounted.root)
    }
    return box.isEmpty() ? box.setFromCenterAndSize(new THREE.Vector3(), new THREE.Vector3(1, 1, 1)) : box
  }

  /** 画面能看到多宽，米 */
  private get frameWidth(): number {
    return this.dolly.height * this.camera.aspect
  }

  /** 镜头到了路线的终点（停线是渐近的，差一微米以内就算到了） */
  private get ended(): boolean {
    const end = this.track.end
    return end !== null && this.dolly.x >= end - 1e-6
  }

  /**
   * 镜头前面要停下的那条线（队伍坐标）：排好的那一段的尽头、还没构建出来的那一只，或者是路线的终点
   */
  private halt(): number {
    return this.row.limit(this.dolly.x, this.dolly.height, this.index, this.track.end)
  }

  /** 按现在的队伍重算轨道，连同路线到哪儿为止 */
  private retrack(): void {
    this.dirty = false
    this.track = new Track(this.row.bands(), this.camera.aspect, this.speed, this.row.tail)
  }

  /** 队伍坐标的原点挪到镜头附近的整米上：模型都站在整米上，挪完还站在粗线上，方格在画面里不变 */
  private rebase(): void {
    this.row.shift = Math.round(this.dolly.x)
    this.row.position()
  }

  // ─── 画面里的模型 ───────────────────────────────────────────────────────────

  private animate(dt: number): void {
    const half = this.frameWidth / 2
    const x = this.dolly.x
    for (const stop of this.row.mounted) {
      const shown = stop.shown
      // 还没排进队伍的不画
      if (!shown || !stop.slot) continue
      // 画面外的模型不画也不动（各只的待机不会同时起步），回到画面里接着走；吼着的照常走，进画面时才接得上
      const visible = stop.slot.right > x - half - 0.5 && stop.slot.left < x + half + 0.5
      const root = shown.mounted.root
      if (root.visible !== visible) root.visible = visible
      if (visible || this.roars.isRoaring(stop)) shown.mounted.anim.update(dt)
    }
  }

  // ─── 画面 ───────────────────────────────────────────────────────────────────

  private applyPose(): void {
    this.light.update(this.camera)
    const view = this.dolly.height
    const push = this.dolly.push
    // 镜头平视，正对队伍
    this.camera.position.set(this.dolly.x - this.row.shift, view * (0.5 - BELOW_FLOOR), push + view * VIEW_DISTANCE)
    this.camera.quaternion.identity()
    const z = this.camera.position.z
    // 镜头和队伍之间那段距离只跟画面高度有关（让路把镜头和模型一起往那边挪，这一段不变）
    this.camera.near = clamp(view * VIEW_DISTANCE * 0.03, 0.02, 1)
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

  private notify(): void {
    const progress: LineupProgress = { index: this.index, ended: this.ended }
    const last = this.lastProgress
    if (last && last.index === progress.index && last.ended === progress.ended) return
    this.lastProgress = progress
    for (const fn of this.progressListeners) fn(progress)
  }
}
