// ─── 地上摆的精灵球：模型还没构建出来的位置上先站一只，路线的起点、终点上也各一只 ────────────
//
// 球比队伍里的模型小得多，按真实大小摆的话，退远到超极巨化那一批（画面十倍高）就只剩几个像素。所以按画面高度
// 放大：它和地上的名牌一样，在画面里始终是那么大。
//
// 球也交给后台线程构建（和模型同一个来源）：跳转时会把排着的请求全撤回，撤回了下一次 prepare 再要一次。

import * as THREE from 'three'
import { disposeModel, type ModelEnvironment, type MountedModel, mountInto } from '../renderer/modelRuntime'
import { DEFAULT_HEIGHT } from './frame'
import { type LineupModelData, ModelSource } from './modelSource'

/** 摆一只球：队伍坐标，和朝镜头挪多少 */
export interface Spot {
  at: number
  push: number
}

/** 精灵球的模型（模型库里的一个物件） */
export const BALL = 'ob0204_00'
/** 同时最多画这么多只 */
const MAX_BALLS = 24

export interface BallsOptions {
  source: ModelSource
  scene: THREE.Scene
  camera: THREE.Camera
  environment: ModelEnvironment
  renderer: THREE.WebGLRenderer
}

export class Balls {
  /** 构建好的球的模型；还没回来或者失败了是 null */
  private data: LineupModelData | null = null
  /** 正在构建；被撤回的那一次回来得晚，据此作废 */
  private coming = false
  private failed = false
  private ask = 0
  private disposed = false
  /** 挂在场景里的那几只，反复用 */
  private readonly mounted: MountedModel[] = []
  private readonly source: ModelSource
  private readonly scene: THREE.Scene
  private readonly camera: THREE.Camera
  private readonly environment: ModelEnvironment
  private readonly renderer: THREE.WebGLRenderer

  constructor(options: BallsOptions) {
    this.source = options.source
    this.scene = options.scene
    this.camera = options.camera
    this.environment = options.environment
    this.renderer = options.renderer
  }

  /** 还在构建：排队的请求把它放到最前 */
  get loading(): boolean {
    return this.coming
  }

  /** 还没有就向后台线程要；被撤回过的（`coming` 已落回 false）下一次会再要一次 */
  prepare(): void {
    if (this.data || this.coming || this.failed || this.disposed) return
    const ask = ++this.ask
    this.coming = true
    this.source.load(BALL).then(
      (data) => {
        if (ask !== this.ask) return
        this.coming = false
        if (data && !this.disposed) this.data = data
      },
      () => {
        if (ask !== this.ask) return
        this.coming = false
        this.failed = true
      },
    )
  }

  /** 摆到这些位置上，多出来的收起来。`shift` 是队伍坐标 → 场景坐标的偏移，`view` 是画面多高 */
  place(spots: Spot[], shift: number, view: number): void {
    const data = this.data
    if (!data) return
    const scale = view / DEFAULT_HEIGHT
    for (const [n, spot] of spots.entries()) {
      // 不够画的再挂一只，挂过的留着反复用
      if (!this.mounted[n] && this.mounted.length < MAX_BALLS) this.mounted.push(this.mount(data))
      const ball = this.mounted[n]
      if (!ball) break
      // 包围盒的最低点落在地面上；放大到和画面成比例
      ball.root.position.set(spot.at - shift, -data.idle.min[1], spot.push)
      ball.root.scale.setScalar(scale)
      ball.root.visible = true
      // 骨骼矩阵是连着摆好的位置一起算的：换了地方就得再走一帧，不然球留在原点上
      ball.root.updateMatrixWorld(true)
      ball.anim.update(0)
    }
    for (let n = spots.length; n < this.mounted.length; n++) this.mounted[n].root.visible = false
  }

  dispose(): void {
    this.disposed = true
    for (const ball of this.mounted) disposeModel(ball)
    this.mounted.length = 0
  }

  private mount(data: LineupModelData): MountedModel {
    return mountInto({
      built: data.built,
      env: this.environment,
      parent: this.scene,
      // 精灵球是道具：不播动作，停在绑定姿势
      playDefaultClip: false,
      preload: { renderer: this.renderer, scene: this.scene, camera: this.camera },
    })
  }
}
