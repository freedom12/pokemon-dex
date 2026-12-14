// ─── 取景与视角过渡：相机对着模型怎么站、怎么转 ─────────────────────────────────
//
// 从查看器里分出来的一块：给定「现在显示哪只模型、用哪种缩放、用户要哪个视角」，算出相机该放在哪儿、
// 看哪儿、能往哪儿转，以及从当前角度平滑转过去的过程。它只管相机和模型根的朝向，不碰渲染、网格线、
// 状态通知——那些留给宿主（`ModelViewerEngine`）。

import * as THREE from 'three'
import { homeViewerFraming } from './homeViewerFraming'
import type { ModelScaleMode, ModelViewKey, ModelViewParams, ModelViewPreset } from '../types/viewer'

/** 一个模型在默认视角下怎么取景：注视点、距离、落地点、网格大小 */
export interface Framing {
  target: THREE.Vector3
  dist: number
  ground: THREE.Vector3
  gridScale: number
}

/** 取景要知道的模型信息（`MountedModel` 那一型就够，这里是它的一部分） */
export interface FramedModel {
  name: string
  root: THREE.Group
  /** 默认动作全程的包围盒，挂上时量好 */
  bounds: THREE.Box3
  /** 相机提示（注视点高度、俯仰限制、缩放） */
  view: ModelViewParams | null
  facts: { cutAtGround: boolean }
  anim: { measureBounds(box: THREE.Box3): THREE.Box3 }
}

/** A view change on its way: the camera turns from where it was to the view asked for */
interface ViewGlide {
  /** where the camera was, seen from the look-at point */
  fromDir: THREE.Vector3
  /** the turn from there to the view's direction */
  turn: THREE.Quaternion
  fromTarget: THREE.Vector3
  toTarget: THREE.Vector3
  fromRadius: number
  toRadius: number
  /** the model's turn back to the front, wrapped to the shorter way round */
  fromYaw: number
  elapsed: number
  duration: number
  /** the game's pitch limits, set aside for the glide, go back when it arrives */
  restoreLimits: boolean
  /** 这一趟要去的视角：路上就算相机不在任何一个标准视角上，报告的也是它（高亮不闪） */
  toKey: ModelViewKey | null
}

const FRAME_MARGIN = 1.08
/**
 * The view of the `original` scale mode, the same for every model. The models are authored in metres (a 0.6 m
 * Charmander is 0.59 units tall), so one fixed view shows how they really compare: it is 2 m tall and reaches 0.2 m
 * below the ground, which leaves a little ground in front of the model and fits everything up to about 1.8 m tall —
 * four fifths of the entries. Larger ones overrun it, as that mode means them to; one larger than the camera's
 * distance backs the camera off to its bounds, so that it is still something seen and not the inside of a body.
 */
const ORIGINAL_HALF_HEIGHT = 1
const ORIGINAL_TARGET_Y = 0.8
/** How far the top view leans towards the model's front: enough to look straight down without a degenerate up vector */
const TOP_TILT = THREE.MathUtils.degToRad(1)
/** Standard views, as the direction from the look-at point to the camera (+Z is the model's front, +X its left side) */
const VIEW_DIRECTIONS: Record<ModelViewPreset, THREE.Vector3> = {
  front: new THREE.Vector3(0, 0, 1),
  side: new THREE.Vector3(1, 0, 0),
  top: new THREE.Vector3(0, Math.cos(TOP_TILT), Math.sin(TOP_TILT)),
}

const IDENT_QUAT = new THREE.Quaternion()

export interface ViewDirectorOptions {
  camera: THREE.PerspectiveCamera
  controls: { target: THREE.Vector3; minPolarAngle: number; maxPolarAngle: number; update(): void }
  /** 默认相机相对注视点的方向（模型空间，+Z 为正面） */
  viewDirection: THREE.Vector3
  scaleMode: ModelScaleMode
  /**
   * 取景算出来了（`framing()` 的每一次调用）：宿主据此摆网格线、地面阴影和相机的近远平面。
   * 取景会改模型根的高度（原游戏把超级耿鬼抬离地面），所以地面只能在"算取景"这一处跟着走 ——
   * 漏掉任何一条重新取景的路径（换模型/换缩放保住角度的那条），地面就会停在上一只模型的位置上。
   */
  onFraming?: (framing: Framing) => void
  /** 相机开始/结束一次视角过渡、用户把它抓住时调一次：宿主据此通知页面 */
  onViewChange?: () => void
}

/**
 * 相机的取景与过渡。宿主的用法：
 *   - 挂上模型时 `setModel()`，然后 `frameModel()`（或 `frameKeepingOrientation()`）
 *   - 页面要某个预置视角时 `viewFrom(preset, true)`
 *   - 每帧 `advance(dt)` 推进过渡
 *   - 用户抓住相机时 `stop()`（过渡就地结束）
 *   - 每次取景都会通过 `onFraming()` 报到宿主，宿主的网格线与地面阴影在那里跟着摆
 */
export class ViewDirector {
  private readonly camera: THREE.PerspectiveCamera
  private readonly controls: ViewDirectorOptions['controls']
  private readonly viewDirection: THREE.Vector3
  private readonly onChange: () => void
  private readonly onFraming: (framing: Framing) => void

  private scaleMode: ModelScaleMode
  private model: FramedModel | null = null
  private glide: ViewGlide | null = null

  private readonly tmpGlideQuat = new THREE.Quaternion()
  private readonly tmpGlideDir = new THREE.Vector3()
  private readonly tmpViewDir = new THREE.Vector3()
  private readonly tmpSize = new THREE.Vector3()

  constructor(options: ViewDirectorOptions) {
    this.camera = options.camera
    this.controls = options.controls
    this.viewDirection = options.viewDirection
    this.scaleMode = options.scaleMode
    this.onFraming = options.onFraming ?? (() => {})
    this.onChange = options.onViewChange ?? (() => {})
  }

  get mode(): ModelScaleMode {
    return this.scaleMode
  }

  /** 正在转过去的目的地；没在转时为 null */
  get glideKey(): ModelViewKey | null {
    return this.glide?.toKey ?? null
  }

  /** 现在显示哪个模型；null 表示没有模型（取景就无从算起） */
  setModel(model: FramedModel | null): void {
    this.model = model
    if (!model) this.glide = null
  }

  setScaleMode(mode: ModelScaleMode): void {
    this.scaleMode = mode
  }

  /** 默认视角：把模型转回正面，相机回到默认方向 */
  frameDefault(glide = false): void {
    this.aim(this.viewDirection, false, glide)
  }

  /**
   * 按现在相机所在的方向重新取景（换模型时保住用户转到的角度）：
   * 注视点和距离跟着新模型走，方向不变。
   */
  frameKeepingOrientation(): void {
    const direction = this.camera.position.clone().sub(this.controls.target)
    if (direction.lengthSq() < 1e-12) direction.copy(this.viewDirection)
    this.aim(direction.normalize(), true, false)
  }

  /** 转到某个预置视角，保持相机到注视点的距离。俯视角在游戏的俯仰限制之上，所以它会抬高上限，
   *  直到选了别的视角。 */
  viewFrom(preset: ModelViewPreset, glide = false): void {
    const f = this.framing()
    if (!f) return
    const distance = this.camera.position.distanceTo(this.controls.target)
    this.place(VIEW_DIRECTIONS[preset], distance > 0 ? distance : f.dist, f, glide, preset === 'top')
  }

  /** 相机在哪个标准视角上：默认视角或三个预置；都不是时 null */
  currentViewKey(): ModelViewKey | null {
    return this.viewKeyOf(this.tmpViewDir.copy(this.camera.position).sub(this.controls.target).normalize())
  }

  /** 从"注视点看向相机"的方向看，这是哪个标准视角；都不是时 null */
  viewKeyOf(direction: THREE.Vector3): ModelViewKey | null {
    if (direction.distanceToSquared(this.viewDirection) < 1e-6) return 'default'
    for (const preset of Object.keys(VIEW_DIRECTIONS) as ModelViewPreset[]) {
      if (direction.distanceToSquared(VIEW_DIRECTIONS[preset]) < 1e-6) return preset
    }
    return null
  }

  /** Moves a view change on its way along; when it arrives the camera is exactly on the view, with its limits back */
  advance(dt: number): void {
    const g = this.glide
    const model = this.model
    if (!g || !model) {
      this.glide = null
      return
    }
    g.elapsed += dt
    const t = Math.min(g.elapsed / g.duration, 1)
    // easing in and out
    const k = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
    // the camera swings round the look-at point on a great circle, so its distance only changes when it has to
    const dir = this.tmpGlideDir
      .copy(g.fromDir)
      .applyQuaternion(this.tmpGlideQuat.identity().slerpQuaternions(IDENT_QUAT, g.turn, k))
    this.controls.target.lerpVectors(g.fromTarget, g.toTarget, k)
    this.camera.position.copy(this.controls.target).addScaledVector(dir, g.fromRadius + (g.toRadius - g.fromRadius) * k)
    model.root.rotation.y = g.fromYaw * (1 - k)
    if (t < 1) return

    this.glide = null
    this.applyViewLimits(model.view)
    // the top view keeps looking down from above the game's upper pitch limit until another view is chosen
    if (!g.restoreLimits) this.controls.minPolarAngle = 0
    this.onChange()
  }

  /** 用户抓住了相机：过渡就地结束，相机留在原地，俯仰限制放到够得着它。返回是否真的结束了过渡 */
  stop(): boolean {
    const g = this.glide
    const model = this.model
    this.glide = null
    if (!g || !model) return false
    // midway the camera can be outside the game's pitch limits (on its way down from the top view): from there they still reach it
    const offset = this.camera.position.clone().sub(this.controls.target)
    if (offset.lengthSq() < 1e-12) return false
    const polar = Math.acos(THREE.MathUtils.clamp(offset.normalize().y, -1, 1))
    this.applyViewLimits(model.view)
    this.controls.minPolarAngle = Math.min(this.controls.minPolarAngle, polar)
    this.controls.maxPolarAngle = Math.max(this.controls.maxPolarAngle, polar)
    this.onChange()
    return true
  }

  /**
   * The look-at point, the default camera's distance to it and the ground reference, by scale mode. Also puts the
   * model at the height the mode gives it, and reports the result to the host (`onFraming`): the model's height and
   * the ground move together, so both have to be updated on every path that frames a model again.
   */
  framing(): Framing | null {
    const model = this.model
    if (!model) return null
    const home = this.scaleMode === 'fit' ? homeViewerFraming(model.view, model.name) : null
    const target = new THREE.Vector3()
    const ground = new THREE.Vector3()
    // a perspective camera seeing as much above and below the look-at point as the view is tall
    const viewDistance = (halfHeight: number) => halfHeight / Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)
    let dist: number
    let gridScale: number

    if (this.scaleMode === 'original') {
      // one view for every model, the model at its own size; the ground stays at the model's origin
      model.root.position.y = 0
      target.set(0, ORIGINAL_TARGET_Y, 0)
      // a model larger than the view would swallow the camera, which then sees nothing: it backs off to the model's bounds
      const radius = model.bounds.getSize(this.tmpSize).length() * 0.5
      dist = Math.max(viewDistance(ORIGINAL_HALF_HEIGHT), radius)
      ground.set(0, 0, 0)
      gridScale = ORIGINAL_HALF_HEIGHT / 1.5
    } else if (home) {
      // the game puts the model's origin on the ground too, so the model moves with the look-at point
      model.root.position.y = home.groundY
      target.set(home.target.x, home.target.y, home.target.z)
      dist = viewDistance(home.halfHeight)
      ground.set(home.target.x, home.groundY, home.target.z)
      gridScale = home.halfHeight / 1.5
    } else {
      // the whole default clip: `auto`, and `fit` for a model without a master-data row (the Gigantamax forms)
      model.root.position.y = 0
      const box = model.bounds.isEmpty() ? model.anim.measureBounds(new THREE.Box3()) : model.bounds.clone()
      if (box.isEmpty()) {
        box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1))
      }
      // a model cut at its origin shows nothing below the ground: that part does not count
      if (model.facts.cutAtGround) box.min.y = Math.max(box.min.y, 0)
      const size = box.getSize(new THREE.Vector3())
      const center = box.getCenter(new THREE.Vector3())
      const radius = Math.max(size.length() * 0.5, 0.05)
      // the game aims at a hand-tuned height per model: the body, not the middle of a long tail or anchor
      const centerY = model.view?.centerY
      target.copy(center)
      if (centerY !== undefined && Number.isFinite(centerY)) target.y = centerY / 100
      dist = this.fitDistance(radius, Math.abs(target.y - center.y))
      ground.set(center.x, box.min.y, center.z)
      gridScale = Math.max(radius, 0.1) / 1.5
    }
    const framing = { target, dist, ground, gridScale }
    this.onFraming(framing)
    return framing
  }

  /**
   * 把相机放到 `direction` 方向、离注视点 `dist` 处，模型转回正面。立刻到位；`glide` 时从当前位置
   * 平滑转过去。`aboveLimit` 允许停在这只模型的上限之上（俯视角，或者用户自己转到的角度）。
   */
  place(direction: THREE.Vector3, dist: number, f: Framing, glide: boolean, aboveLimit: boolean): void {
    const model = this.model
    if (!model) return
    this.glide = null
    this.applyViewLimits(model.view)
    const lifted = aboveLimit && direction.y > Math.cos(this.controls.minPolarAngle)

    const fromTarget = this.controls.target
    const fromDir = this.camera.position.clone().sub(fromTarget)
    const fromRadius = fromDir.length()
    if (fromRadius > 1e-9) fromDir.divideScalar(fromRadius)
    // the model's turn back to the front, along the shorter way round
    const yaw = model.root.rotation.y
    const fromYaw = yaw - Math.round(yaw / (2 * Math.PI)) * 2 * Math.PI
    const turn = fromRadius > 1e-9 ? fromDir.angleTo(direction) : 0
    const moved =
      turn > 1e-4 ||
      Math.abs(fromYaw) > 1e-4 ||
      Math.abs(dist - fromRadius) > 1e-6 * Math.max(dist, fromRadius) ||
      f.target.distanceToSquared(fromTarget) > 1e-12

    if (glide && fromRadius > 1e-9 && moved) {
      // on the way the camera can be outside the game's pitch limits (coming down from the top view): they wait
      this.controls.minPolarAngle = 0
      this.controls.maxPolarAngle = Math.PI
      this.glide = {
        fromDir,
        turn: new THREE.Quaternion().setFromUnitVectors(fromDir, direction),
        fromTarget: fromTarget.clone(),
        toTarget: f.target.clone(),
        fromRadius,
        toRadius: dist,
        fromYaw,
        elapsed: 0,
        // a quarter turn takes a fifth of a second, after a short start-up; long turns are capped
        duration: Math.min(0.18 + (Math.max(turn, Math.abs(fromYaw)) / (Math.PI / 2)) * 0.2, 0.55),
        restoreLimits: !lifted,
        toKey: this.viewKeyOf(direction),
      }
      this.onChange()
      return
    }

    if (lifted) this.controls.minPolarAngle = 0
    model.root.rotation.y = 0
    fromTarget.copy(f.target)
    this.camera.position.copy(f.target).addScaledVector(direction, dist)
    this.controls.update()
    this.onChange()
  }

  private aim(direction: THREE.Vector3, aboveLimit: boolean, glide: boolean): void {
    const f = this.framing()
    if (!f) return
    this.place(direction, f.dist, f, glide, aboveLimit)
  }

  /**
   * Distance along the view axis at which a sphere of `radius` fits the field of view. The sphere surrounds the
   * model's bounds while the camera aims at the look-at point, which is `offset` below or above the bounds centre.
   */
  private fitDistance(radius: number, offset: number): number {
    const halfVertical = THREE.MathUtils.degToRad(this.camera.fov) / 2
    const halfHorizontal = Math.atan(Math.tan(halfVertical) * this.camera.aspect)
    const reach = radius / Math.sin(Math.min(halfVertical, halfHorizontal))
    if (offset < 1e-6) return reach * FRAME_MARGIN

    // sideways the sphere only has to clear the narrower half-angle
    const sideways = Math.sqrt(Math.max(0, reach * reach - offset * offset))

    // up/down its widest tangent as seen from the camera is atan(offset / d) + asin(radius / |camera - centre|)
    const widest = (d: number) => Math.atan(offset / d) + Math.asin(Math.min(1, radius / Math.hypot(d, offset)))
    let lo = 0
    let hi = radius / Math.sin(halfVertical) + offset * 2
    while (widest(hi) > halfVertical) hi *= 2
    for (let i = 0; i < 30; i++) {
      const mid = (lo + hi) / 2
      if (widest(mid) > halfVertical) lo = mid
      else hi = mid
    }
    return Math.max(sideways, hi) * FRAME_MARGIN
  }

  // the game only lets the camera pitch between per-model limits (degrees from the horizon); without master data
  // (the Gigantamax forms) the viewer keeps the limits most of them share
  private applyViewLimits(view: ModelViewParams | null): void {
    const toPolar = (v: number) => Math.PI / 2 - THREE.MathUtils.degToRad(v)
    this.controls.minPolarAngle = toPolar(view?.angleMax ?? 45)
    this.controls.maxPolarAngle = toPolar(view?.angleMin ?? -45)
  }
}
