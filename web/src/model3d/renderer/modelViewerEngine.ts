import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { ModelLibrary } from '../assets/library'
import { DEFAULT_ENHANCED_RENDER_SETTINGS, EnhancedRender } from '../enhance/enhancedRender'
import type {
  BuiltModel,
  EnhancedRenderSettings,
  LightingSettings,
  LoadedModelInfo,
  ModelScaleMode,
  ModelViewKey,
  ModelViewParams,
  ModelViewPreset,
  ViewerEngineOptions,
  ViewerExtension,
  ViewerFrameContext,
  ViewerSettings,
  ViewerState,
  ViewerStatus,
  ViewAxis,
} from '../types'
import { createMeshUvEdgesReader, disposeModel, type MountedModel, mountInto } from './modelRuntime'
import { RenderSurface } from './renderSurface'
import { homeViewerFraming } from './homeViewerFraming'
import { DEFAULT_LIGHTING, type SceneLight } from './sceneLight'

/** The model on show, with what the viewer frames and draws it by */
interface ActiveModelRuntime extends MountedModel {
  /** Extent over the whole default clip, measured once so the default camera never depends on the current frame */
  bounds: THREE.Box3
  /** The model's default camera hints from the game's master data; null when the entry has none */
  view: ModelViewParams | null
}

/** Where a view looks: see `ModelViewerEngine.framing` */
interface Framing {
  target: THREE.Vector3
  dist: number
  ground: THREE.Vector3
  gridScale: number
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

const IDENT_QUAT = new THREE.Quaternion()
const DEFAULT_VIEW_DIRECTION = new THREE.Vector3(0.35, 0.22, 1).normalize()
const FRAME_MARGIN = 1.08
/** 视角坐标系的那三条轴：模型空间的 +X（它的左侧）、+Y（上）、+Z（正面） */
const VIEW_AXES: { key: ModelViewPreset; dir: THREE.Vector3 }[] = [
  { key: 'side', dir: new THREE.Vector3(1, 0, 0) },
  { key: 'top', dir: new THREE.Vector3(0, 1, 0) },
  { key: 'front', dir: new THREE.Vector3(0, 0, 1) },
]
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

export class ModelViewerEngine {
  /** 渲染器、场景、相机、循环和它们的不变量（见 renderSurface.ts） */
  private readonly surface: RenderSurface
  /** 模型从哪来：目录、共享着色器库、构建；一个查看器一个 */
  private readonly library: ModelLibrary
  // 下面几个是 surface 的部件，借出来让这个类的其余部分不必到处写 this.surface.*
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene: THREE.Scene
  private readonly camera: THREE.PerspectiveCamera
  /** the light and clock every model of this viewer is drawn with */
  private readonly light: SceneLight
  private readonly viewDirection: THREE.Vector3
  private readonly controls: OrbitControls
  private readonly grid: THREE.GridHelper
  /** 由引擎持有的增强渲染：页面给设置，不碰它的生命周期 */
  private readonly enhance: EnhancedRender | null

  private readonly tmpRootQuat = new THREE.Quaternion()
  private readonly tmpCamQuat = new THREE.Quaternion()
  private readonly tmpGlideQuat = new THREE.Quaternion()
  private readonly tmpGlideDir = new THREE.Vector3()
  private readonly tmpViewDir = new THREE.Vector3()
  private readonly tmpAxis = new THREE.Vector3()
  /** `axesInView()` 的返回：每帧填同一批对象，免得每帧分配 */
  private readonly viewAxes: ViewAxis[] = VIEW_AXES.map(({ key }) => ({ key, x: 0, y: 0, depth: 0 }))
  private readonly frameListeners = new Set<() => void>()
  /** 状态变了要通知谁（`onStateChange`） */
  private readonly stateListeners = new Set<(state: ViewerState) => void>()
  private glide: ViewGlide | null = null

  private lightingSettings: LightingSettings
  private scaleMode: ModelScaleMode
  private autoRotate: boolean
  private current: ActiveModelRuntime | null = null
  private modelInfo: LoadedModelInfo | null = null
  /** 舞台上可画的东西变过几次（`ViewerFrameContext.stageVersion`） */
  private stageVersion = 0
  private status: ViewerStatus = 'idle'
  private error: string | null = null
  /** 上一次通知出去的视角，用来判断要不要为相机转动再通知一次 */
  private lastViewKey: ModelViewKey | null = null
  private skelHelper: THREE.SkeletonHelper | null = null
  private showSkeleton = false
  private disposed = false
  private loadToken = 0
  private activeAbort: AbortController | null = null
  private readonly onError?: (error: Error) => void
  private readonly extension?: ViewerExtension
  /** what the extension is handed before every frame; one object, so that a frame does not allocate */
  private readonly frameContext: ViewerFrameContext

  constructor(canvas: HTMLCanvasElement, options: ViewerEngineOptions = {}) {
    this.library = new ModelLibrary({ baseUrl: options.baseUrl })
    this.surface = new RenderSurface({ canvas, backgroundColor: options.backgroundColor })
    this.renderer = this.surface.renderer
    this.scene = this.surface.scene
    this.camera = this.surface.camera
    this.light = this.surface.environment.light
    this.camera.position.set(0, 1, 4)

    this.viewDirection = options.viewDirection
      ? new THREE.Vector3().fromArray(options.viewDirection).normalize()
      : DEFAULT_VIEW_DIRECTION
    this.autoRotate = options.autoRotate ?? false
    this.scaleMode = options.scaleMode ?? 'fit'
    this.onError = options.onError
    this.lightingSettings = { ...DEFAULT_LIGHTING, ...options.lighting }

    // 增强渲染由引擎构造和释放：页面只给设置
    this.enhance = options.enhanced ? new EnhancedRender() : null
    if (this.enhance && options.enhanced) this.enhance.configure(options.enhanced)
    this.extension = options.extension ?? this.enhance ?? undefined
    this.frameContext = {
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      root: null,
      stageVersion: 0,
      bounds: new THREE.Box3(),
      lightDir: this.light.worldDir,
      ground: new THREE.Vector3(),
    }

    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.08
    // taking hold of the camera ends a view change on its way
    this.controls.addEventListener('start', this.stopGlide)
    // 相机转到某个标准视角上（或者转开）时通知一次，页面据此高亮
    this.controls.addEventListener('change', this.onControlsChange)

    this.grid = new THREE.GridHelper(4, 16, 0x4d6285, 0x2c3a54)
    this.grid.visible = options.showGrid ?? false
    this.scene.add(this.grid)

    // 场上有谁：透明排序每帧按它算距离
    this.surface.trackModels(() => (this.current ? [this.current] : []))

    this.applyLightingSettings(this.lightingSettings)
    this.surface.start((dt) => this.tick(dt))
  }

  resize(): void {
    this.surface.resize()
  }

  /**
   * Loads a model by catalog name (e.g. "pm0001_00_00") from the remote repository.
   * `view` carries the model's default camera hints (look-at height, pitch limits). With `keepOrientation` a
   * model that is already on show hands its camera angle to the new one; the first model gets the default view.
   */
  async loadModel(
    modelName: string,
    view: ModelViewParams | null = null,
    keepOrientation = false,
  ): Promise<LoadedModelInfo | null> {
    if (this.disposed) return null
    const token = ++this.loadToken
    this.activeAbort?.abort()
    const abort = new AbortController()
    this.activeAbort = abort
    this.status = 'loading'
    this.error = null
    this.emitState()

    try {
      // 目录、着色器库、构建的顺序都在库里；作废由上面的加载序号管
      const { built, buildTimeMs } = await this.library.load(modelName, { signal: abort.signal })
      // 被后面那次加载取代了：状态归它管，这里什么都不动
      if (this.disposed || token !== this.loadToken) return null
      const info = this.mountBuiltModel(built, buildTimeMs, view, keepOrientation)
      this.status = 'ready'
      this.emitState()
      return info
    } catch (err) {
      if (abort.signal.aborted || this.disposed || token !== this.loadToken) return null
      const error = err instanceof Error ? err : new Error(String(err))
      this.status = 'error'
      this.error = error.message
      this.emitState()
      this.onError?.(error)
      throw error
    }
  }

  private mountBuiltModel(
    built: BuiltModel,
    loadTimeMs: number,
    view: ModelViewParams | null,
    keepOrientation = false,
  ): LoadedModelInfo {
    const hadModel = this.current !== null
    // 旧模型先撤掉再挂新的：同一时刻只有一份几何和贴图在显存里
    this.clearModel()
    const model = mountInto({
      built,
      env: this.surface.environment,
      parent: this.scene,
      preload: { renderer: this.renderer, scene: this.scene, camera: this.camera },
    })
    const { anim, facts } = model

    const defaultClipIndex = facts.defaultClip
    // the default camera frames the whole default clip, so resetting it gives the same view at any frame
    const bounds = anim.sampleClipBounds()
    const runtime: ActiveModelRuntime = {
      ...model,
      bounds,
      view,
    }
    this.current = runtime
    this.stageVersion++
    if (keepOrientation && hadModel) this.frameKeepingOrientation()
    else this.frameModel()

    if (this.skelHelper) this.scene.remove(this.skelHelper)
    this.skelHelper = new THREE.SkeletonHelper(model.root)
    this.skelHelper.visible = this.showSkeleton
    this.scene.add(this.skelHelper)

    const uvEdges = createMeshUvEdgesReader(runtime)
    const info: LoadedModelInfo = {
      name: model.name,
      tris: model.tris,
      meshCount: model.anim.model.meshes.length,
      materialCount: model.anim.model.materials.length,
      loadTimeMs,
      animations: facts.clips,
      defaultClipIndex,
      expressions: facts.expressions,
      textures: model.textures,
      // the layout is the one on show only while this model is
      meshUvEdges: (textureIndex) => (this.current === runtime ? uvEdges(textureIndex) : null),
      problems: built.problems,
    }
    this.modelInfo = info
    return info
  }

  clearModel(): void {
    this.glide = null
    if (!this.current) return
    disposeModel(this.current)
    if (this.skelHelper) {
      this.scene.remove(this.skelHelper)
      this.skelHelper.dispose()
      this.skelHelper = null
    }
    this.current = null
    this.modelInfo = null
    this.stageVersion++
    this.emitState()
  }

  /**
   * Restores the default camera, sized the way the scale mode says (see `framing`). In the game's view, `fit`, it
   * is a fixed frame around the look-at point, so the model has its real size whatever its geometry is. With
   * `glide` the camera turns there from where it is (the view gizmo); a model just loaded is framed at once.
   */
  frameModel(glide = false): void {
    this.aim(this.viewDirection, false, glide)
  }

  // ─── 状态：设置推给引擎，引擎回报状态 ────────────────────────────────────────

  /** 当前的设置与状态（一份快照） */
  getState(): ViewerState {
    const c = this.current
    return {
      playing: c?.anim.playing ?? true,
      speed: c?.anim.speed ?? 1,
      clipIndex: c?.anim.clipIndex ?? -1,
      looping: c?.anim.looping ?? true,
      autoRotate: this.autoRotate,
      showGrid: this.grid.visible,
      showSkeleton: this.showSkeleton,
      scaleMode: this.scaleMode,
      visibilityGroup: c?.anim.visibilityGroupIndex ?? 0,
      lighting: { ...this.lightingSettings },
      enhanced: this.enhance?.getSettings() ?? { ...DEFAULT_ENHANCED_RENDER_SETTINGS },
      status: this.status,
      error: this.error,
      viewKey: this.reportedViewKey(),
      model: this.modelInfo,
    }
  }

  /**
   * 把设置推给引擎：逐项判断要不要真的动手（幂等），所以页面可以每次变化都整份推一遍。
   * `keepOrientation` 管换缩放模式时相机是从当前角度过去还是回默认视角 —— 那要页面才知道。
   */
  apply(patch: Partial<ViewerSettings>, options: { keepOrientation?: boolean } = {}): void {
    const c = this.current
    if (patch.scaleMode !== undefined && patch.scaleMode !== this.scaleMode) {
      this.setScaleMode(patch.scaleMode, options.keepOrientation ?? false)
    }
    if (patch.autoRotate !== undefined) this.setAutoRotate(patch.autoRotate)
    if (patch.showGrid !== undefined) this.setShowGrid(patch.showGrid)
    if (patch.showSkeleton !== undefined) this.setShowSkeleton(patch.showSkeleton)
    if (patch.lighting) this.applyLightingSettings(patch.lighting)
    if (patch.enhanced) this.setEnhanced(patch.enhanced)
    if (!c) return
    if (patch.playing !== undefined) this.setPlaying(patch.playing)
    if (patch.speed !== undefined) this.setSpeed(patch.speed)
    if (patch.looping !== undefined) this.setLooping(patch.looping)
    if (patch.visibilityGroup !== undefined) this.setVisibilityGroup(patch.visibilityGroup)
    if (patch.clipIndex !== undefined) this.playClip(patch.clipIndex)
  }

  /** 状态变了就调 `fn`；订阅时先给一份当前的。返回退订 */
  onStateChange(fn: (state: ViewerState) => void): () => void {
    this.stateListeners.add(fn)
    fn(this.getState())
    return () => {
      this.stateListeners.delete(fn)
    }
  }

  private emitState(): void {
    const state = this.getState()
    this.lastViewKey = state.viewKey
    for (const fn of this.stateListeners) fn(state)
  }

  /**
   * Frames the model like frameModel does, but from the direction the camera looks from right now. Switching
   * models keeps the angle the user turned to; the look-at point and the distance follow the new model.
   */
  frameKeepingOrientation(): void {
    const direction = this.camera.position.clone().sub(this.controls.target)
    if (direction.lengthSq() < 1e-12) direction.copy(this.viewDirection)
    this.aim(direction.normalize(), true)
  }

  /** Which standard view the camera is on: the default view or one of the presets; null when it was turned away from all of them */
  currentViewKey(): ModelViewKey | null {
    return this.viewKeyOf(this.tmpViewDir.copy(this.camera.position).sub(this.controls.target).normalize())
  }

  /** 从"注视点看向相机"的方向看，这是哪个标准视角；都不是时 null */
  private viewKeyOf(direction: THREE.Vector3): ModelViewKey | null {
    if (direction.distanceToSquared(this.viewDirection) < 1e-6) return 'default'
    for (const preset of Object.keys(VIEW_DIRECTIONS) as ModelViewPreset[]) {
      if (direction.distanceToSquared(VIEW_DIRECTIONS[preset]) < 1e-6) return preset
    }
    return null
  }

  /** 报给页面的视角：自动旋转时没有哪个视角算选中；平滑转动中报的是目的地 */
  private reportedViewKey(): ModelViewKey | null {
    if (this.autoRotate) return null
    return this.glide?.toKey ?? this.currentViewKey()
  }

  /** 相机转到某个标准视角上（或转开）时通知一次；转的过程中不改，事件很多 */
  private readonly onControlsChange = (): void => {
    const key = this.reportedViewKey()
    if (key === this.lastViewKey) return
    this.emitState()
  }

  private aim(direction: THREE.Vector3, keepAngle: boolean, glide = false): void {
    const c = this.current
    const f = this.framing()
    if (!c || !f) return
    this.placeView(direction, f.dist, f, glide, keepAngle)
    this.camera.near = f.dist / 100
    this.camera.far = f.dist * 100
    this.camera.updateProjectionMatrix()

    this.grid.scale.setScalar(f.gridScale)
    this.grid.position.copy(f.ground)
  }

  /**
   * Turns the camera to a standard view, keeping its distance to the look-at point. The top view looks down
   * from above the game's pitch limits, so it lifts the upper one until another view is chosen. With `glide` the
   * camera turns there from where it is (the view gizmo).
   */
  viewFrom(preset: ModelViewPreset, glide = false): void {
    const c = this.current
    const f = this.framing()
    if (!c || !f) return
    const distance = this.camera.position.distanceTo(this.controls.target)
    this.placeView(VIEW_DIRECTIONS[preset], distance > 0 ? distance : f.dist, f, glide, preset === 'top')
  }

  /**
   * Shows the model from `dist` away in `direction` (from the look-at point to the camera), the model turned back
   * to face the front. At once; or, with `glide`, turning there from where the camera is now over a few tenths of
   * a second, the look-at point and the model's turn going along. `aboveLimit` lets the view sit above the game's
   * upper pitch limit: the top view, or such an angle kept from the model before.
   */
  private placeView(
    direction: THREE.Vector3,
    dist: number,
    f: Framing,
    glide: boolean,
    aboveLimit: boolean,
  ): void {
    const c = this.current
    if (!c) return
    this.glide = null
    this.applyViewLimits(c.view)
    const lifted = aboveLimit && direction.y > Math.cos(this.controls.minPolarAngle)

    const fromTarget = this.controls.target
    const fromDir = this.camera.position.clone().sub(fromTarget)
    const fromRadius = fromDir.length()
    if (fromRadius > 1e-9) fromDir.divideScalar(fromRadius)
    // the model's turn back to the front, along the shorter way round
    const yaw = c.root.rotation.y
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
      this.emitState()
      return
    }

    if (lifted) this.controls.minPolarAngle = 0
    c.root.rotation.y = 0
    fromTarget.copy(f.target)
    this.camera.position.copy(f.target).addScaledVector(direction, dist)
    this.controls.update()
    this.emitState()
  }

  /** Moves a view change on its way along; when it arrives the camera is exactly on the view, with its limits back */
  private advanceGlide(dt: number): void {
    const g = this.glide
    const c = this.current
    if (!g || !c) {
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
    this.camera.position
      .copy(this.controls.target)
      .addScaledVector(dir, g.fromRadius + (g.toRadius - g.fromRadius) * k)
    c.root.rotation.y = g.fromYaw * (1 - k)
    if (t < 1) return

    this.glide = null
    this.applyViewLimits(c.view)
    // the top view keeps looking down from above the game's upper pitch limit until another view is chosen
    if (!g.restoreLimits) this.controls.minPolarAngle = 0
    this.emitState()
  }

  /** Ends a view change on its way — the camera was taken hold of — and leaves the camera where it is */
  private readonly stopGlide = (): void => {
    const g = this.glide
    const c = this.current
    this.glide = null
    if (!g || !c) return
    // midway the camera can be outside the game's pitch limits (on its way down from the top view): from there they still reach it
    const offset = this.camera.position.clone().sub(this.controls.target)
    if (offset.lengthSq() < 1e-12) return
    const polar = Math.acos(THREE.MathUtils.clamp(offset.normalize().y, -1, 1))
    this.applyViewLimits(c.view)
    this.controls.minPolarAngle = Math.min(this.controls.minPolarAngle, polar)
    this.controls.maxPolarAngle = Math.max(this.controls.maxPolarAngle, polar)
    this.emitState()
  }

  /**
   * The look-at point, the default camera's distance to it and the ground reference, by scale mode. Also puts the
   * model at the height the mode gives it.
   */
  private framing(): Framing | null {
    const c = this.current
    if (!c) return null
    const home = this.scaleMode === 'fit' ? homeViewerFraming(c.view, c.name) : null
    const target = new THREE.Vector3()
    const ground = new THREE.Vector3()
    // a perspective camera seeing as much above and below the look-at point as the view is tall
    const viewDistance = (halfHeight: number) =>
      halfHeight / Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)
    let dist: number
    let gridScale: number

    if (this.scaleMode === 'original') {
      // one view for every model, the model at its own size; the ground stays at the model's origin
      c.root.position.y = 0
      target.set(0, ORIGINAL_TARGET_Y, 0)
      // a model larger than the view would swallow the camera, which then sees nothing: it backs off to the model's bounds
      const radius = c.bounds.getSize(new THREE.Vector3()).length() * 0.5
      dist = Math.max(viewDistance(ORIGINAL_HALF_HEIGHT), radius)
      ground.set(0, 0, 0)
      gridScale = ORIGINAL_HALF_HEIGHT / 1.5
    } else if (home) {
      // the game puts the model's origin on the ground too, so the model moves with the look-at point
      c.root.position.y = home.groundY
      target.set(home.target.x, home.target.y, home.target.z)
      dist = viewDistance(home.halfHeight)
      ground.set(home.target.x, home.groundY, home.target.z)
      gridScale = home.halfHeight / 1.5
    } else {
      // the whole default clip: `auto`, and `fit` for a model without a master-data row (the Gigantamax forms)
      c.root.position.y = 0
      const box = c.bounds.isEmpty() ? c.anim.measureBounds(new THREE.Box3()) : c.bounds.clone()
      if (box.isEmpty()) {
        box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1))
      }
      // a model cut at its origin shows nothing below the ground: that part does not count
      if (c.facts.cutAtGround) box.min.y = Math.max(box.min.y, 0)
      const size = box.getSize(new THREE.Vector3())
      const center = box.getCenter(new THREE.Vector3())
      const radius = Math.max(size.length() * 0.5, 0.05)
      // the game aims at a hand-tuned height per model: the body, not the middle of a long tail or anchor
      const centerY = c.view?.centerY
      target.copy(center)
      if (centerY !== undefined && Number.isFinite(centerY)) target.y = centerY / 100
      dist = this.fitDistance(radius, Math.abs(target.y - center.y))
      ground.set(center.x, box.min.y, center.z)
      gridScale = Math.max(radius, 0.1) / 1.5
    }
    return { target, dist, ground, gridScale }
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
    const widest = (d: number) =>
      Math.atan(offset / d) + Math.asin(Math.min(1, radius / Math.hypot(d, offset)))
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

  /**
   * Re-aims the camera with new view hints (e.g. the female model's look-at height); it goes back to the default
   * view unless the current angle is to be kept.
   */
  setModelView(view: ModelViewParams | null, keepOrientation = false): void {
    if (!this.current) return
    this.current.view = view
    if (keepOrientation) this.frameKeepingOrientation()
    else this.frameModel()
  }

  /**
   * Sizes models the way `mode` says from now on (see `ModelScaleMode`) and frames the one on show again: from the
   * direction the camera looks from now when `keepOrientation` is set, otherwise the default view.
   */
  setScaleMode(mode: ModelScaleMode, keepOrientation = false): void {
    if (mode === this.scaleMode) return
    this.scaleMode = mode
    if (keepOrientation) this.frameKeepingOrientation()
    else this.frameModel()
  }

  /**
   * 三条模型坐标轴在相机里朝哪（视角坐标系用）：x 向右、y 向上、depth 朝向相机。
   * 跟着模型自己的旋转，所以自动旋转时也一起转。数组与其中的对象每帧是同一批，读完就用，别存起来。
   */
  axesInView(): readonly ViewAxis[] {
    if (this.current) this.current.root.getWorldQuaternion(this.tmpRootQuat)
    else this.tmpRootQuat.identity()
    this.camera.getWorldQuaternion(this.tmpCamQuat).invert()
    for (let i = 0; i < VIEW_AXES.length; i++) {
      const v = this.tmpAxis
        .copy(VIEW_AXES[i].dir)
        .applyQuaternion(this.tmpRootQuat)
        .applyQuaternion(this.tmpCamQuat)
      const axis = this.viewAxes[i]
      axis.x = v.x
      axis.y = v.y
      axis.depth = v.z
    }
    return this.viewAxes
  }

  /** Runs `fn` after every rendered frame until the returned function is called */
  onFrame(fn: () => void): () => void {
    this.frameListeners.add(fn)
    return () => {
      this.frameListeners.delete(fn)
    }
  }

  // ─── 播放、表情与场景控制 API ────────────────────────────────────────────

  playClip(index: number): void {
    if (!this.current) return
    if (this.current.anim.clipIndex === index) return
    this.current.anim.playClip(index)
    this.emitState()
  }

  setPlaying(playing: boolean): void {
    if (!this.current || this.current.anim.playing === playing) return
    this.current.anim.playing = playing
    this.emitState()
  }

  setLooping(looping: boolean): void {
    if (!this.current || this.current.anim.looping === looping) return
    this.current.anim.looping = looping
    // 循环模式是动作对象上的设置：换一下就得重放同一个动作
    this.current.anim.playClip(this.current.anim.clipIndex)
    this.emitState()
  }

  setSpeed(speed: number): void {
    if (!this.current || this.current.anim.speed === speed) return
    this.current.anim.speed = speed
    this.emitState()
  }

  /**
   * The base clip's playhead, in seconds into the clip, the clip's length and its frame count; null in the bind
   * pose or with no model
   */
  getClipTime(): { time: number; duration: number; frames: number } | null {
    return this.current ? this.current.anim.getClipTime() : null
  }

  /** Moves the base clip's playhead to `time` seconds into the clip: the viewer's progress bar */
  setClipTime(time: number): void {
    this.current?.anim.seek(time)
  }

  setExpression(layerIndex: number, clipIndex: number, stepTime: number | null): void {
    if (!this.current) return
    if (stepTime === null) {
      this.current.anim.setExpression(layerIndex, null)
    } else {
      this.current.anim.setExpression(layerIndex, { clip: clipIndex, time: stepTime + 1e-4 })
    }
  }

  /** Shows another of the model's visibility groups, such as Alcremie's sweets; takes effect on the next frame.
   *  Models without several groups ignore it. */
  setVisibilityGroup(index: number): void {
    if (!this.current || this.current.anim.visibilityGroupIndex === index) return
    this.current.anim.visibilityGroupIndex = index
    this.emitState()
  }

  setBackgroundColor(hex: string): void {
    this.surface.setClearColor(hex)
  }

  setShowGrid(visible: boolean): void {
    if (this.grid.visible === visible) return
    this.grid.visible = visible
    this.emitState()
  }

  setShowSkeleton(visible: boolean): void {
    if (this.showSkeleton === visible) return
    this.showSkeleton = visible
    if (this.skelHelper) this.skelHelper.visible = visible
    this.emitState()
  }

  setAutoRotate(enabled: boolean): void {
    if (this.autoRotate === enabled) return
    this.autoRotate = enabled
    // 自动旋转时模型一直在转，没有哪个视角算选中
    this.emitState()
  }

  applyLightingSettings(patch: Partial<LightingSettings>): void {
    this.lightingSettings = { ...this.lightingSettings, ...patch }
    this.light.apply(this.lightingSettings)
    this.emitState()
  }

  /** 增强渲染的设置（引擎持有那个扩展；没有时什么都不做） */
  setEnhanced(patch: Partial<EnhancedRenderSettings>): void {
    this.enhance?.configure(patch)
    this.emitState()
  }

  captureScreenshotDataUrl(): string {
    this.renderFrame()
    return this.surface.canvas.toDataURL('image/png')
  }

  private renderFrame(): void {
    this.light.update(this.camera)
    this.controls.update()
    // the render extension (enhanced rendering) draws its own passes and picks the model's materials right here
    if (this.extension) {
      const frame = this.frameContext
      frame.root = this.current?.root ?? null
      frame.stageVersion = this.stageVersion
      if (this.current) {
        frame.bounds.copy(this.current.bounds)
        frame.ground.copy(this.grid.position)
      } else {
        frame.bounds.makeEmpty()
        frame.ground.set(0, 0, 0)
      }
      this.extension.beforeFrame(frame)
    }
    this.renderer.render(this.scene, this.camera)
    for (const fn of this.frameListeners) fn()
  }

  /** 一帧：动画、自动旋转、视角过渡，然后交给扩展和渲染器 */
  private tick(dt: number): void {
    if (this.current) {
      this.current.anim.update(dt)
      if (this.autoRotate) {
        this.current.root.rotation.y += dt * 0.5
      }
    }
    this.advanceGlide(dt)
    this.renderFrame()
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.loadToken++
    this.activeAbort?.abort()
    this.frameListeners.clear()
    this.stateListeners.clear()
    this.clearModel()
    this.controls.removeEventListener('start', this.stopGlide)
    this.controls.removeEventListener('change', this.onControlsChange)
    this.controls.dispose()
    this.grid.geometry.dispose()
    if (Array.isArray(this.grid.material)) {
      this.grid.material.forEach((m) => m.dispose())
    } else {
      this.grid.material.dispose()
    }
    // 扩展（增强渲染）是引擎造的，引擎释放
    this.extension?.dispose?.()
    // 渲染器、环境、循环和尺寸监听都归 surface
    this.surface.dispose()
  }
}
