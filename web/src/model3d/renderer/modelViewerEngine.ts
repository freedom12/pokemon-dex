import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { ModelLibrary } from '../assets/library'
import { DEFAULT_ENHANCED_RENDER_SETTINGS, EnhancedRender } from '../enhance/enhancedRender'
import type { BuiltModel, ShaderVariantKey } from '../types/model'
import type {
  EnhancedRenderSettings,
  GroundCutPolicy,
  LightingSettings,
  LoadedModelInfo,
  ModelFloatUsage,
  ModelMaterialSummary,
  ModelNodeInfo,
  ModelNodeRole,
  ModelPartSummary,
  ModelScaleMode,
  ModelSkinInfo,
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
} from '../types/viewer'
import { createMeshUvEdgesReader, disposeModel, type MountedModel, mountInto } from './modelRuntime'
import { RenderSurface } from './renderSurface'
import { ViewDirector, type Framing } from './viewDirector'
import { DEFAULT_LIGHTING, type SceneLight } from './sceneLight'

/** The model on show, with what the viewer frames and draws it by */
interface ActiveModelRuntime extends MountedModel {
  /** Extent over the whole default clip, measured once so the default camera never depends on the current frame */
  bounds: THREE.Box3
  /** The model's default camera hints from the game's master data; null when the entry has none */
  view: ModelViewParams | null
}

/** 默认相机相对注视点的方向（模型空间，+Z 为正面），缺省是略带俯角的 3/4 视角 */
const DEFAULT_VIEW_DIRECTION = new THREE.Vector3(0.35, 0.22, 1).normalize()
/**
 * 地面挡住它下面的东西的那块平面：不画颜色，只写深度。比地面低这么多（米），网格线和地面阴影才不会被它挡住。
 */
const GROUND_OCCLUDER_DEPTH = 1e-3
/** 那块平面比默认相机的距离大多少倍：够大就行，它的边看不见（它不画颜色） */
const GROUND_OCCLUDER_SPAN = 6
/** 骨骼高亮球的颜色：在深海背景和骨架线里都跳出来 */
const BONE_HIGHLIGHT_COLOR = 0xffc23d
/** 视角坐标系的那三条轴：模型空间的 +X（它的左侧）、+Y（上）、+Z（正面） */
const VIEW_AXES: { key: ModelViewPreset; dir: THREE.Vector3 }[] = [
  { key: 'side', dir: new THREE.Vector3(1, 0, 0) },
  { key: 'top', dir: new THREE.Vector3(0, 1, 0) },
  { key: 'front', dir: new THREE.Vector3(0, 0, 1) },
]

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
  /**
   * 地面本身：一块不画颜色、只写深度的平面，摆在落地点那一层，于是地面以下的部分被挡住（海地鼠的沙堆、
   * 待机时沉到原点以下的模型都算）。网格线与地面阴影比它高一点点，不受影响。
   */
  private readonly groundOccluder: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>
  /** 地面切怎么喂（见 `GroundCutPolicy`）：挂模型时交给 `mountInto`，量包围盒也跟着它走 */
  private readonly groundCut: GroundCutPolicy
  /** 地面（网格线与地面阴影所在的那个点，世界空间）：每次取景都跟着取景走（`applyFraming`） */
  private readonly ground = new THREE.Vector3()
  /** 相机对着模型怎么站、怎么转（取景、预置视角、平滑过渡都在它里面） */
  private readonly view: ViewDirector
  /** 由引擎持有的增强渲染：页面给设置，不碰它的生命周期 */
  private readonly enhance: EnhancedRender | null

  private readonly tmpRootQuat = new THREE.Quaternion()
  private readonly tmpCamQuat = new THREE.Quaternion()
  private readonly tmpAxis = new THREE.Vector3()
  /** `axesInView()` 的返回：每帧填同一批对象，免得每帧分配 */
  private readonly viewAxes: ViewAxis[] = VIEW_AXES.map(({ key }) => ({ key, x: 0, y: 0, depth: 0 }))
  private readonly frameListeners = new Set<() => void>()
  /** 状态变了要通知谁（`onStateChange`） */
  private readonly stateListeners = new Set<(state: ViewerState) => void>()

  private lightingSettings: LightingSettings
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
  /** 高亮的那根骨骼（节点下标）与它的标记球；骨骼页选中一行时用 */
  private boneHighlightIndex: number | null = null
  private boneHighlight: THREE.Mesh | null = null
  private readonly highlightScale = new THREE.Vector3()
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
    this.onError = options.onError
    this.groundCut = options.groundCut ?? 'origin'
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
    this.view = new ViewDirector({
      camera: this.camera,
      controls: this.controls,
      viewDirection: this.viewDirection,
      scaleMode: options.scaleMode ?? 'fit',
      // 取景一算出来就摆网格线与地面：换模型/换缩放保住角度的那条路径也走这里，不会漏
      onFraming: (framing) => this.applyFraming(framing),
      // 视角变了（到位、转开、过渡结束）：通知页面，别每帧都发
      onViewChange: () => this.emitState(),
    })
    // taking hold of the camera ends a view change on its way
    this.controls.addEventListener('start', this.onTakeHold)
    // 相机转到某个标准视角上（或者转开）时通知一次，页面据此高亮
    this.controls.addEventListener('change', this.onControlsChange)

    this.grid = new THREE.GridHelper(4, 16, 0x4d6285, 0x2c3a54)
    this.grid.visible = options.showGrid ?? false
    this.scene.add(this.grid)

    // 地面挡住它下面的东西：一块不画颜色、只写深度的平面。摆位与大小每次取景跟着落地点走（applyFraming）
    // 只画朝上的那一面（FrontSide）：相机沉到地面以下时这一面被背面剔除，于是它什么也不挡——
    // 否则从下面看模型会被这块平面整个盖住（模型"消失"）
    this.groundOccluder = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.FrontSide }),
    )
    this.groundOccluder.rotation.x = -Math.PI / 2
    // 在地面阴影（renderOrder -1）和模型之前画：先把深度钉住，后面比它低的片元都过不了深度测试
    this.groundOccluder.renderOrder = -2
    this.groundOccluder.frustumCulled = false
    this.scene.add(this.groundOccluder)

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
      groundCut: this.groundCut,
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
    this.view.setModel(runtime)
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
      meshUvEdges: (file) => (this.current === runtime ? uvEdges(file) : null),
      problems: built.problems,
      materials: summarizeMaterials(built, model),
      parts: summarizeParts(built.model),
      nodes: summarizeNodes(built.model),
      skins: summarizeSkins(built.model),
    }
    this.modelInfo = info
    return info
  }

  clearModel(): void {
    this.view.setModel(null)
    if (!this.current) return
    disposeModel(this.current)
    if (this.skelHelper) {
      this.scene.remove(this.skelHelper)
      this.skelHelper.dispose()
      this.skelHelper = null
    }
    this.current = null
    this.modelInfo = null
    this.boneHighlightIndex = null
    if (this.boneHighlight) this.boneHighlight.visible = false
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
      scaleMode: this.view.mode,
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
    if (patch.scaleMode !== undefined && patch.scaleMode !== this.view.mode) {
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
    this.view.frameKeepingOrientation()
  }

  /** Which standard view the camera is on: the default view or one of the presets; null when it was turned away from all of them */
  currentViewKey(): ModelViewKey | null {
    return this.view.currentViewKey()
  }

  /** 报给页面的视角：自动旋转时没有哪个视角算选中；平滑转动中报的是目的地 */
  private reportedViewKey(): ModelViewKey | null {
    if (this.autoRotate) return null
    return this.view.glideKey ?? this.view.currentViewKey()
  }

  /** 相机转到某个标准视角上（或转开）时通知一次；转的过程中不改，事件很多 */
  private readonly onControlsChange = (): void => {
    const key = this.reportedViewKey()
    if (key === this.lastViewKey) return
    this.emitState()
  }

  /** 用户抓住了相机：过渡就地结束（俯仰限制放到够得着当前角度），相机留在原地 */
  private readonly onTakeHold = (): void => {
    // 只有在结束一趟过渡时才通知：只是点一下画布不需要把状态再发一遍
    if (this.view.stop()) this.emitState()
  }

  /**
   * 按某个方向重新取景：注视点、距离、落地点与网格大小按当前缩放模式算，相机放在 direction
   * 那一侧；glide 时从当前位置转过去。
   */
  private aim(direction: THREE.Vector3, aboveLimit: boolean, glide = false): void {
    const f = this.view.framing()
    if (!f) return
    this.view.place(direction, f.dist, f, glide, aboveLimit)
  }

  /**
   * 取景的结果落到场景上：网格线摆到落地点、按取景大小缩放，相机的近远平面按取景距离定。
   * 由 `ViewDirector` 在每次算完取景时调（`onFraming`）—— 模型的落点、地面和相机的距离是同一件事，
   * 只在一处更新，才不会出现"模型抬起来了、地面阴影还留在原处"这种半截状态。
   */
  private applyFraming(f: Framing): void {
    this.camera.near = f.dist / 100
    this.camera.far = f.dist * 100
    this.camera.updateProjectionMatrix()
    this.grid.scale.setScalar(f.gridScale)
    this.grid.position.copy(f.ground)
    this.ground.copy(f.ground)
    // 地面比网格线、地面阴影低一点点：后两者在它的深度上要能画出来
    this.groundOccluder.position.set(f.ground.x, f.ground.y - GROUND_OCCLUDER_DEPTH, f.ground.z)
    this.groundOccluder.scale.setScalar(Math.max(f.dist, 1) * GROUND_OCCLUDER_SPAN)
  }

  /**
   * Turns the camera to a standard view, keeping its distance to the look-at point. The top view looks down
   * from above the game's pitch limits, so it lifts the upper one until another view is chosen. With `glide` the
   * camera turns there from where it is (the view gizmo).
   */
  viewFrom(preset: ModelViewPreset, glide = false): void {
    this.view.viewFrom(preset, glide)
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
    if (mode === this.view.mode) return
    this.view.setScaleMode(mode)
    if (keepOrientation) this.frameKeepingOrientation()
    else this.frameModel()
    this.emitState()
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
  /** 只看这些 submesh（部位下标 + slot，见 `LoadedModelInfo.parts[].slots`）；null 恢复全部 */
  setIsolatedSlots(slots: readonly { part: number; slot: number }[] | null): void {
    this.current?.anim.setIsolatedSlots(slots)
  }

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

  /**
   * 高亮一根骨骼：在这个节点的世界位置放一个小球（不受深度遮挡，模型内部也能看见），
   * null 取消。骨骼页选中某一行时用；球每帧跟着姿态走，所以动画播着也贴得住。
   */
  setBoneHighlight(index: number | null): void {
    this.boneHighlightIndex = index
    this.frameBoneHighlight()
  }

  /** 把高亮球挪到当前姿态下的骨骼位置；没有选中或没有模型时藏起来 */
  private frameBoneHighlight(): void {
    const node = this.boneHighlightIndex === null ? null : this.current?.anim.nodes[this.boneHighlightIndex]
    if (!node) {
      if (this.boneHighlight) this.boneHighlight.visible = false
      return
    }
    if (!this.boneHighlight) {
      const material = new THREE.MeshBasicMaterial({
        color: BONE_HIGHLIGHT_COLOR,
        depthTest: false,
        depthWrite: false,
        toneMapped: false,
      })
      this.boneHighlight = new THREE.Mesh(new THREE.SphereGeometry(1, 16, 12), material)
      // 模型网格的 renderOrder 是"材质队列 × 10 + pass 序号"（见 modelRuntime），最大到几万；
      // 球要排在它们后面，否则先被画出来、再被不透明模型整个盖住
      this.boneHighlight.renderOrder = 1e6
      this.boneHighlight.frustumCulled = false
      this.scene.add(this.boneHighlight)
    }
    node.updateWorldMatrix(true, false)
    node.getWorldPosition(this.boneHighlight.position)
    // 大小跟着模型走：大约是包围盒对角线的 1.5%，远近都一样看得见
    const size = this.current?.bounds.getSize(this.highlightScale).length() ?? 1
    this.boneHighlight.scale.setScalar(Math.max(size * 0.015, 0.003))
    this.boneHighlight.visible = true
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
        // 地面阴影与网格线用同一个落地点（applyFraming 每次取景都会更新它）
        frame.ground.copy(this.ground)
      } else {
        frame.bounds.makeEmpty()
        frame.ground.set(0, 0, 0)
      }
      this.extension.beforeFrame(frame)
    }
    this.frameBoneHighlight()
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
    this.view.advance(dt)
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
    this.controls.removeEventListener('start', this.onTakeHold)
    this.controls.removeEventListener('change', this.onControlsChange)
    this.controls.dispose()
    this.grid.geometry.dispose()
    if (Array.isArray(this.grid.material)) {
      this.grid.material.forEach((m) => m.dispose())
    } else {
      this.grid.material.dispose()
    }
    this.groundOccluder.geometry.dispose()
    this.groundOccluder.material.dispose()
    if (this.boneHighlight) {
      this.scene.remove(this.boneHighlight)
      this.boneHighlight.geometry.dispose()
      const material = this.boneHighlight.material
      if (Array.isArray(material)) material.forEach((m) => m.dispose())
      else material.dispose()
      this.boneHighlight = null
    }
    // 扩展（增强渲染）是引擎造的，引擎释放
    this.extension?.dispose?.()
    // 渲染器、环境、循环和尺寸监听都归 surface
    this.surface.dispose()
  }
}
/** 材质摘要：贴图槽下标与 `modelRuntime` 挂载时的贴图顺序一致 */
function summarizeMaterials(built: BuiltModel, model: MountedModel): ModelMaterialSummary[] {
  const { model: data } = built
  const texIndex = new Map(model.textures.map((t, i) => [t.file, i]))
  // 每个变体 GLSL 里出现过的标识符（按变体缓存），用来判断属性是否真的被采样
  const shaderIdentifiers = new Map<string, Set<string>>()
  const identifiersOf = (key: string): Set<string> | null => {
    const variant = built.shaders.get(key as ShaderVariantKey)
    if (!variant) return null
    let ids = shaderIdentifiers.get(key)
    if (!ids) {
      ids = new Set<string>()
      for (const source of [variant.fs, variant.vs]) {
        const re = /[A-Za-z_][A-Za-z0-9_]*/g
        let m: RegExpExecArray | null
        while ((m = re.exec(source))) ids.add(m[0])
      }
      shaderIdentifiers.set(key, ids)
    }
    return ids
  }
  const materials: ModelMaterialSummary[] = data.materials.map((m, index) => ({
    index,
    name: m.name,
    shaderName: m.shaderName,
    keywords: [...m.keywords],
    queue: m.queue,
    colors: m.colors,
    floats: m.floats,
    floatUsage: floatUsageOf(m, identifiersOf),
    textures: Object.entries(m.textures).map(([slot, s]) => ({
      slot,
      textureIndex: s.tex ? (texIndex.get(s.tex.file) ?? -1) : -1,
      file: s.tex?.file ?? null,
      st: s.st,
    })),
    passes: m.passes.map((p) => ({
      shader: String(p.shader),
      lightMode: p.lightMode,
      cull: p.cull,
      zWrite: p.zWrite,
      zTest: p.zTest,
      src: p.src,
      dst: p.dst,
      srcA: p.srcA,
      dstA: p.dstA,
      queue: p.queue,
    })),
    usedBy: [],
  }))
  for (const part of summarizeParts(data)) {
    for (const s of part.slots) {
      materials[s.material]?.usedBy.push({ part: part.index, partName: part.name, slot: s.slot })
    }
  }
  return materials
}

/** 每个浮点属性的去向：着色器 GLSL 里出现过 → shader；只被 ShaderLab pass state 引用 → state；其余 unused */
function floatUsageOf(
  m: BuiltModel['model']['materials'][number],
  identifiersOf: (key: string) => Set<string> | null,
): Record<string, ModelFloatUsage> {
  const stateProps = new Set(m.stateProps ?? [])
  const usage: Record<string, ModelFloatUsage> = {}
  for (const name of Object.keys(m.floats)) {
    let usedByShader = false
    for (const p of m.passes) {
      const ids = identifiersOf(String(p.shader))
      if (ids?.has(name)) {
        usedByShader = true
        break
      }
    }
    usage[name] = usedByShader ? 'shader' : stateProps.has(name) ? 'state' : 'unused'
  }
  return usage
}

/**
 * 节点树摘要（骨架页用）：父级、层级、本地位置与缩放，以及这个节点在模型里扮演什么角色——
 * 挂网格（mesh）、蒙皮骨骼（bone）、ShaderProperty 驱动（uv）、显隐驱动（vis）、模型原点（origin）、
 * 透明簇（cluster）。角色只是"这个节点被谁用到"，一个节点可以同时是网格挂载点和驱动节点。
 */
function summarizeNodes(model: BuiltModel['model']): ModelNodeInfo[] {
  const roles = new Map<number, Set<ModelNodeRole>>()
  const add = (i: number, role: ModelNodeRole): void => {
    if (i < 0 || i >= model.nodes.length) return
    const set = roles.get(i) ?? new Set<ModelNodeRole>()
    set.add(role)
    roles.set(i, set)
  }
  for (const mesh of model.meshes) add(mesh.node, 'mesh')
  for (const mesh of model.meshes) for (const bone of mesh.skin?.bones ?? []) add(bone, 'bone')
  for (const d of model.shaderDrivers) {
    add(d.node, 'uv')
    add(d.overrideNode, 'uv')
  }
  for (const d of model.visDrivers) add(d.node, 'vis')
  add(model.originNode, 'origin')
  for (const c of model.clusters) add(c.node, 'cluster')

  // 层级：从每个节点往上走到已知层级或根，再自上而下补出来（父子顺序不保证，环也不至于死循环）
  const depths = new Map<number, number>()
  for (let i = 0; i < model.nodes.length; i++) {
    if (depths.has(i)) continue
    const chain: number[] = []
    const seen = new Set<number>()
    let cur = i
    while (cur >= 0 && cur < model.nodes.length && !depths.has(cur) && !seen.has(cur)) {
      seen.add(cur)
      chain.push(cur)
      const parent = model.nodes[cur].parent
      cur = parent === cur ? -1 : parent
    }
    let depth = cur >= 0 && depths.has(cur) ? (depths.get(cur) ?? 0) + 1 : 0
    for (let k = chain.length - 1; k >= 0; k--) depths.set(chain[k], depth++)
  }

  return model.nodes.map((n, index) => ({
    index,
    name: n.name,
    parent: n.parent,
    depth: depths.get(index) ?? 0,
    pos: [n.pos[0], n.pos[1], n.pos[2]],
    scl: [n.scl[0], n.scl[1], n.scl[2]],
    active: n.active,
    roles: [...(roles.get(index) ?? [])],
  }))
}

/** 每个蒙皮网格的骨骼摘要：骨骼数、根骨骼、顶点数 */
function summarizeSkins(model: BuiltModel['model']): ModelSkinInfo[] {
  const out: ModelSkinInfo[] = []
  model.meshes.forEach((mesh, index) => {
    if (!mesh.skin) return
    out.push({
      mesh: index,
      meshName: mesh.name,
      rootBoneIndex: mesh.rootBone,
      rootBone: mesh.rootBone >= 0 ? (model.nodes[mesh.rootBone]?.name ?? '') : '',
      bones: mesh.skin.bones.length,
      vertices: mesh.vertexCount,
    })
  })
  return out
}

/** 一个模型的部位摘要：每个网格一项，带它的材质槽与 ShaderProperty 驱动 */
function summarizeParts(model: BuiltModel['model']): ModelPartSummary[] {
  const groupOf = new Map<number, number>()
  model.visibilityGroups.forEach((meshes, g) => {
    for (const m of meshes) if (!groupOf.has(m)) groupOf.set(m, g)
  })
  return model.meshes.map((mesh, index) => ({
    index,
    name: mesh.name,
    nodeName: model.nodes[mesh.node]?.name ?? '',
    vertices: mesh.vertexCount,
    tris: mesh.submeshes.reduce((sum, sm) => sum + sm.count / 3, 0),
    enabled: mesh.enabled,
    group: groupOf.get(index) ?? -1,
    slots: mesh.submeshes.map((sm) => ({ slot: sm.slot, material: sm.material, tris: sm.count / 3 })),
    drivers: model.shaderDrivers
      .filter((d) => d.mesh === index)
      .map((d) => ({ slot: d.slot, property: d.property, propertyType: d.propertyType })),
  }))
}
