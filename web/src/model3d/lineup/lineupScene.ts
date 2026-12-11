// ─── 大小对比的场景：宝可梦排成一排，镜头从左往右检阅过去 ──────────────────────
//
// 每只宝可梦按真实大小站在方格地面上，面朝镜头，沿着 x 轴从左到右排开，中间都落在整米上。镜头在它们面前向右
// 检阅，走到哪一只的正中时它正好吼到一半，镜头不停。画面多高默认固定；过大的那些前后各留出一段空地，镜头只在
// 空地里缓入缓出地退远、回来，走完的那一刻它刚到画面中线 —— 它在画面正中的整段时间里画面是定住的，前后的宝可梦
// 过中线时也一样。开始（跳转）时镜头停在目标的左边，画面先空着，目标从右边进画。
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
import { compareTransparent, ModelEnvironment, updateTransparentOrder } from '../renderer/modelRuntime'
import { DEFAULT_LIGHTING } from '../renderer/sceneLight'
import { Dolly } from './dolly'
import { FloorLabel } from './floorLabel'
import { COVE_RADIUS, GridRoom, ROOM_COLOURS } from './gridRoom'
import { ModelSource } from './modelSource'
import { type LineupEntry, Row, type Stop } from './row'
import { DEFAULT_HEIGHT, frameEdge, Track } from './track'

export type { LineupEntry }

export interface LineupProgress {
  /** 镜头正对着的那一只在队伍里的序号 */
  index: number
  /** 画面中心在它的包围盒里的那一只；两只之间的空地上是刚过去的那一只 */
  entered: number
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
/** 换进吼叫、换回待机各用多久 */
const ROAR_IN = 0.18
const ROAR_OUT = 0.25
/** 跳转过来时镜头停在目标左边的画面外，离画面右缘这么远 */
const ENTER = 2

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

export class LineupScene {
  private readonly canvas: HTMLCanvasElement
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene = new THREE.Scene()
  private readonly camera = new THREE.PerspectiveCamera(FOV, 1, 0.05, 300)
  private readonly environment = new ModelEnvironment()
  private readonly room = new GridRoom()
  private readonly row: Row
  private readonly floorLabel: FloorLabel
  private readonly resizeObserver: ResizeObserver
  private readonly timer = new THREE.Timer()
  private readonly progressListeners = new Set<(progress: LineupProgress) => void>()
  private lastProgress: LineupProgress | null = null
  private rafId = 0
  private disposed = false

  private readonly dolly = new Dolly()
  private track: Track = new Track([], 1)
  /** 队伍排进了新的一只，或者画面宽高比、速度倍率变了：下一帧重算轨道 */
  private dirty = false
  /** 镜头正对着的那一只 */
  private index = 0
  /** 跳转之后还在从左边走向目标；暂停时跳转的，走到了就停在它中间 */
  private approaching = false
  /** 滑过去之后正对着它、等它吼叫的那一只；-1 是没有 */
  private hail = -1
  private readonly roaring = new Set<Stop>()
  private playing = true
  private speed = 1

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
      for (const stop of this.row.mounted) {
        if (stop.shown) updateTransparentOrder(stop.shown.mounted, this.camera)
      }
    }
    this.renderer.setTransparentSort(compareTransparent)
    this.floorLabel = new FloorLabel(this.scene, canvas, this.renderer.capabilities.getMaxAnisotropy())

    this.row = new Row({
      source: new ModelSource(options.baseUrl),
      scene: this.scene,
      camera: this.camera,
      environment: this.environment,
      renderer: this.renderer,
      floorDepth: FLOOR_DEPTH,
      onChange: () => {
        this.dirty = true
      },
    })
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
    this.row.setEntries(entries)
    this.seek(start)
  }

  /**
   * 队伍从第 `index` 只重新排开，别处的模型都放掉；镜头停在它左边的画面外（它的左缘还在画面右缘外），走着
   * 去接它。回到第一只就是回到路线的起点
   */
  seek(index: number): void {
    if (!this.row.length) return
    const i = clamp(Math.round(index), 0, this.row.length - 1)
    this.row.reset(i)
    this.index = i
    this.hail = -1
    this.approaching = true
    // 停在它左边的画面外：它的左缘还在画面右缘外 ENTER 米（按它那一批的画面算，过大的那一只才不会被切掉）
    const target = this.row.at(i)?.slot
    const start = (target?.left ?? 0) - frameEdge(this.camera.aspect, target?.height ?? DEFAULT_HEIGHT) - ENTER
    this.retrack()
    this.dolly.placeAt(start, this.track)
    this.row.cover(this.index, start, this.frameWidth)
    this.row.prioritize(this.index)
    this.notify()
  }

  setPlaying(playing: boolean): void {
    this.playing = playing
  }

  setSpeed(speed: number): void {
    this.speed = clamp(Number(speed) || 1, 0.25, 8)
    this.dirty = true
  }

  /** 上一只 / 下一只：滑到挨着的那一只的中间，它吼叫一声，镜头从那儿接着走 */
  step(direction: 1 | -1): void {
    const to = this.row.neighbour(this.index, direction)
    const target = this.row.at(to)?.slot?.centre
    if (target === undefined) return
    this.hail = to
    this.approaching = false
    this.dolly.glideTo(target, this.frameWidth)
  }

  get progress(): LineupProgress {
    return { index: this.index, entered: this.entered, ended: this.ended }
  }

  /**
   * 画面中心在它的包围盒里的那一只：它的名牌到这时候出现。正对着的那一只的中间已经在画面中心左边，它的包围盒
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

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    cancelAnimationFrame(this.rafId)
    this.timer.dispose()
    this.resizeObserver.disconnect()
    this.row.dispose()
    this.floorLabel.dispose()
    this.progressListeners.clear()
    this.roaring.clear()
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
    if (this.dirty) this.retrack()
    // 跳转之后哪怕是暂停着也走着去接目标
    this.dolly.advance(dt, this.track, this.halt(), this.playing || this.approaching)
    const x = this.dolly.x
    if (Math.abs(x - this.row.shift) >= REBASE_AT) this.rebase()
    // 接到跳转的目标了（停线是渐近的，差一毫米以内就算到了）
    const origin = this.row.at(this.row.origin)
    if (this.approaching && origin?.slot && x >= origin.slot.centre - 1e-3) this.approaching = false
    this.row.cover(this.index, x, this.frameWidth)
    this.row.sweep(x, this.frameWidth)
    this.row.standIns(this.index, x, this.frameWidth)
    this.salute()
    const facing = this.row.facing(x, this.index, this.approaching)
    if (facing !== this.index) {
      this.index = facing
      this.row.prioritize(facing)
    }
    this.animate(dt)
    this.applyPose()
    this.floorLabel.update(this.row, x, this.entered, this.dolly.height, this.camera, dt)
    this.renderer.render(this.scene, this.camera)
    this.notify()
    this.rafId = requestAnimationFrame(this.tick)
  }

  /** 画面能看到多宽，米 */
  private get frameWidth(): number {
    return this.dolly.height * this.camera.aspect
  }

  /** 镜头到了路线的终点（停线是渐近的，差一微米以内就算到了） */
  private get ended(): boolean {
    return this.row.end !== null && this.dolly.x >= this.row.end - 1e-6
  }

  /**
   * 镜头前面要停下的那条线（队伍坐标）：排好的那一段的尽头、还没构建出来的那一只，或者是路线的终点
   */
  private halt(): number {
    const origin = this.row.at(this.row.origin)
    // 暂停时跳转过来的：走到目标中间就停
    const until = !this.playing && this.approaching ? (origin?.slot?.centre ?? null) : null
    return this.row.limit(this.dolly.x, this.frameWidth, until, this.index)
  }

  /** 按现在的队伍重算轨道，连同路线到哪儿为止 */
  private retrack(): void {
    this.dirty = false
    this.track = new Track(this.row.bands(), this.camera.aspect, this.speed, this.row.tail)
    this.row.end = this.track.end
  }

  /** 队伍坐标的原点挪到镜头附近的整米上：模型都站在整米上，挪完还站在粗线上，方格在画面里不变 */
  private rebase(): void {
    this.row.shift = Math.round(this.dolly.x)
    this.row.position()
  }

  // ─── 吼叫 ───────────────────────────────────────────────────────────────────

  /** 镜头快到哪一只的中间了，它就吼叫一声；滑过去正对着的那一只等滑到了、从头吼 */
  private salute(): void {
    const hailed = this.hail >= 0 ? this.row.at(this.hail) : undefined
    for (const stop of this.row.mounted) {
      if (stop.slot && stop.shown && !stop.passed && stop !== hailed && this.due(stop)) {
        stop.passed = true
        this.startRoar(stop, this.lateBy(stop))
      }
    }
    if (hailed?.shown && !this.dolly.gliding) {
      hailed.passed = true
      this.startRoar(hailed, 0)
    }
  }

  /**
   * 该轮到它吼了吗：镜头走得到它的中间，而且照轨道走过去，走到它的中间时吼叫正好播到一半。镜头已经过了的
   * 不补吼
   */
  private due(stop: Stop): boolean {
    const { slot, shown } = stop
    if (!slot || !shown?.roar || slot.centre > this.dolly.reach) return false
    const left = this.secondsTo(slot.centre)
    return left >= 0 && left <= shown.roar.seconds / 2
  }

  /**
   * 照镜头现在的速度走到 `to` 要多久：轨道上的时间，加上镜头现在比轨道慢的话（刚起步、刚接着走）把速度提上来
   * 差的那一点。匀加速提到轨道的速度，比一路按轨道的速度走多出来 (差的速度)² / (3 · 轨道速度²)
   */
  private secondsTo(to: number): number {
    const want = this.track.speedAt(this.dolly.x)
    const short = Math.max(0, want - this.dolly.v)
    return this.track.secondsBetween(this.dolly.x, to) + (short * short) / (3 * want * want)
  }

  /** 已经过了该起吼的那一点多久（模型构建出来晚了）：这么久之后才轮到它吼的，从动作里对应的那一点接着吼 */
  private lateBy(stop: Stop): number {
    const shown = stop.shown
    if (!shown?.roar || !stop.slot) return 0
    const late = shown.roar.seconds / 2 - this.secondsTo(stop.slot.centre)
    return late > 0.05 ? Math.min(late, shown.roar.seconds / 2) : 0
  }

  /** 吼起来；`into` 大于 0 就不从动作的头儿起，从第 `into` 秒起 */
  private startRoar(stop: Stop, into: number): void {
    if (this.hail >= 0 && this.row.at(this.hail) === stop) this.hail = -1
    const shown = stop.shown
    if (!shown?.roar) return
    const { anim } = shown.mounted
    anim.looping = false
    anim.playClipBlended(shown.roar.clip, ROAR_IN)
    if (into > 0) anim.seek(into)
    this.roaring.add(stop)
  }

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
      if (visible || this.roaring.has(stop)) shown.mounted.anim.update(dt)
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

  // ─── 画面 ───────────────────────────────────────────────────────────────────

  private applyPose(): void {
    const view = this.dolly.height
    const push = this.dolly.push
    // 镜头平视，正对队伍
    this.camera.position.set(this.dolly.x - this.row.shift, view * (0.5 - BELOW_FLOOR), push + view * VIEW_DISTANCE)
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
    // 画面的宽高比变了：装得下一只宝可梦要的画面高度也跟着变
    this.row.setAspect(width / height)
  }

  private notify(): void {
    const progress = this.progress
    const last = this.lastProgress
    if (last && last.index === progress.index && last.entered === progress.entered && last.ended === progress.ended) {
      return
    }
    this.lastProgress = progress
    for (const fn of this.progressListeners) fn(progress)
  }
}
