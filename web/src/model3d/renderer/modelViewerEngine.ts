import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { buildModel } from '../builder/modelBuilder'
import { findCatalogModel, loadSharedShaderLib } from '../catalog'
import { getBundlesBaseUrl } from '../config'
import type {
  BuiltModel,
  LightingSettings,
  LoadedModelInfo,
  ModelScaleMode,
  ModelViewKey,
  ModelViewParams,
  ModelViewPreset,
  ViewerEngineOptions,
  ViewerExtension,
  ViewerFrameContext,
} from '../types'
import {
  compareTransparent,
  createMeshUvEdgesReader,
  disposeModel,
  ModelEnvironment,
  type MountedModel,
  mountModel,
  updateTransparentOrder,
} from './modelRuntime'
import { homeViewerFraming } from './homeViewerFraming'
import { DEFAULT_LIGHTING } from './sceneLight'

/** The model on show, with what the viewer frames and draws it by */
interface ActiveModelRuntime extends MountedModel {
  /** Extent over the whole default clip, measured once so the default camera never depends on the current frame */
  bounds: THREE.Box3
  /** The model's shader discards everything below its origin (MT/GroundEffect1st), so its bounds count an invisible part */
  cutAtGround: boolean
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
}

const IDENT_QUAT = new THREE.Quaternion()
const DEFAULT_VIEW_DIRECTION = new THREE.Vector3(0.35, 0.22, 1).normalize()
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
/** The only shader that discards everything below the model's origin */
const GROUND_CUT_SHADER = 'MT/GroundEffect1st'
/** How far the top view leans towards the model's front: enough to look straight down without a degenerate up vector */
const TOP_TILT = THREE.MathUtils.degToRad(1)
/** Standard views, as the direction from the look-at point to the camera (+Z is the model's front, +X its left side) */
const VIEW_DIRECTIONS: Record<ModelViewPreset, THREE.Vector3> = {
  front: new THREE.Vector3(0, 0, 1),
  side: new THREE.Vector3(1, 0, 0),
  top: new THREE.Vector3(0, Math.cos(TOP_TILT), Math.sin(TOP_TILT)),
}

export class ModelViewerEngine {
  private readonly canvas: HTMLCanvasElement
  private readonly baseUrl?: string
  private readonly viewDirection: THREE.Vector3
  private readonly renderer: THREE.WebGLRenderer
  private readonly scene: THREE.Scene
  private readonly camera: THREE.PerspectiveCamera
  private readonly controls: OrbitControls
  private readonly grid: THREE.GridHelper
  /** the light, clock, fallback textures and shader programs every model of this viewer is drawn with */
  private readonly environment = new ModelEnvironment()
  private readonly resizeObserver: ResizeObserver
  private readonly timer = new THREE.Timer()

  private readonly tmpRootQuat = new THREE.Quaternion()
  private readonly tmpCamQuat = new THREE.Quaternion()
  private readonly tmpGlideQuat = new THREE.Quaternion()
  private readonly tmpGlideDir = new THREE.Vector3()
  private readonly frameListeners = new Set<() => void>()
  private glide: ViewGlide | null = null

  private lightingSettings: LightingSettings
  private scaleMode: ModelScaleMode
  private autoRotate: boolean
  private current: ActiveModelRuntime | null = null
  private skelHelper: THREE.SkeletonHelper | null = null
  private showSkeleton = false
  private rafId = 0
  private disposed = false
  private loadToken = 0
  private activeAbort: AbortController | null = null
  private readonly onError?: (error: Error) => void
  private readonly extension?: ViewerExtension
  /** what the extension is handed before every frame; one object, so that a frame does not allocate */
  private readonly frameContext: ViewerFrameContext

  constructor(canvas: HTMLCanvasElement, options: ViewerEngineOptions = {}) {
    this.canvas = canvas
    this.baseUrl = options.baseUrl
    this.viewDirection = options.viewDirection
      ? new THREE.Vector3().fromArray(options.viewDirection).normalize()
      : DEFAULT_VIEW_DIRECTION
    this.autoRotate = options.autoRotate ?? false
    this.scaleMode = options.scaleMode ?? 'fit'
    this.onError = options.onError
    this.lightingSettings = { ...DEFAULT_LIGHTING, ...options.lighting }

    // Unity shaders already operate in linear space and encode sRGB at fragment exit
    THREE.ColorManagement.enabled = false

    // Opaque WebGL2 back buffer with stencil (matches Unity swap chain and fire/smoke stencil passes)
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
    this.renderer.setClearColor(options.backgroundColor ?? '#1b2438')

    this.scene = new THREE.Scene()
    this.camera = new THREE.PerspectiveCamera(30, 1, 0.01, 1000)
    this.camera.position.set(0, 1, 4)

    this.extension = options.extension
    this.frameContext = {
      renderer: this.renderer,
      scene: this.scene,
      camera: this.camera,
      root: null,
      bounds: new THREE.Box3(),
      lightDir: this.environment.light.worldDir,
      ground: new THREE.Vector3(),
    }

    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.08
    // taking hold of the camera ends a view change on its way
    this.controls.addEventListener('start', this.stopGlide)

    this.grid = new THREE.GridHelper(4, 16, 0x4d6285, 0x2c3a54)
    this.grid.visible = options.showGrid ?? false
    this.scene.add(this.grid)

    // Unity-style transparent draw sorting: render queue, then far to near by the distances RenderPriority assigns
    this.scene.onBeforeRender = (_r, _s, cam) => {
      if (this.current) updateTransparentOrder(this.current, cam)
    }
    this.renderer.setTransparentSort(compareTransparent)

    this.applyLightingSettings(this.lightingSettings)
    this.timer.connect(document)

    const parent = canvas.parentElement ?? canvas
    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(parent)
    this.resize()
    this.startLoop()
  }

  resize(): void {
    if (this.disposed) return
    const target = this.canvas.parentElement ?? this.canvas
    const rect = target.getBoundingClientRect()
    const width = Math.max(1, Math.floor(rect.width))
    const height = Math.max(1, Math.floor(rect.height))
    this.renderer.setSize(width, height, false)
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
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

    try {
      const entry = await findCatalogModel(modelName, this.baseUrl)
      if (this.disposed || token !== this.loadToken) return null
      if (!entry) {
        throw new Error(`Model "${modelName}" was not found in remote catalog`)
      }

      const shaderLib = await loadSharedShaderLib(this.baseUrl)
      if (this.disposed || token !== this.loadToken) return null

      const t0 = performance.now()
      const built = await buildModel(entry, getBundlesBaseUrl(this.baseUrl), shaderLib, abort.signal)
      if (this.disposed || token !== this.loadToken) return null

      const loadTimeMs = performance.now() - t0
      return this.mountBuiltModel(built, loadTimeMs, view, keepOrientation)
    } catch (err) {
      if (abort.signal.aborted || this.disposed || token !== this.loadToken) return null
      const error = err instanceof Error ? err : new Error(String(err))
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
    const model = mountModel(built, this.environment)
    const { anim } = model

    this.clearModel()
    this.scene.add(model.root)

    const defaultClipIndex = anim.getDefaultClipIndex()
    anim.playClip(defaultClipIndex)
    // the default camera frames the whole default clip, so resetting it gives the same view at any frame
    const bounds = anim.sampleClipBounds()
    const runtime: ActiveModelRuntime = {
      ...model,
      bounds,
      cutAtGround: model.anim.model.materials.some((m) => m.shaderName === GROUND_CUT_SHADER),
      view,
    }
    this.current = runtime
    if (keepOrientation && hadModel) this.frameKeepingOrientation()
    else this.frameModel()

    if (this.skelHelper) this.scene.remove(this.skelHelper)
    this.skelHelper = new THREE.SkeletonHelper(model.root)
    this.skelHelper.visible = this.showSkeleton
    this.scene.add(this.skelHelper)

    const uvEdges = createMeshUvEdgesReader(runtime)
    return {
      name: model.name,
      tris: model.tris,
      meshCount: model.anim.model.meshes.length,
      materialCount: model.anim.model.materials.length,
      loadTimeMs,
      animations: anim.getOrderedAnimations(),
      defaultClipIndex,
      expressions: anim.getExpressionChannels(),
      textures: model.textures,
      // the layout is the one on show only while this model is
      meshUvEdges: (textureIndex) => (this.current === runtime ? uvEdges(textureIndex) : null),
    }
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
  }

  /**
   * Restores the default camera, sized the way the scale mode says (see `framing`). In the game's view, `fit`, it
   * is a fixed frame around the look-at point, so the model has its real size whatever its geometry is. With
   * `glide` the camera turns there from where it is (the view gizmo); a model just loaded is framed at once.
   */
  frameModel(glide = false): void {
    this.aim(this.viewDirection, false, glide)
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
    const direction = this.camera.position.clone().sub(this.controls.target).normalize()
    if (direction.distanceToSquared(this.viewDirection) < 1e-6) return 'default'
    for (const preset of Object.keys(VIEW_DIRECTIONS) as ModelViewPreset[]) {
      if (direction.distanceToSquared(VIEW_DIRECTIONS[preset]) < 1e-6) return preset
    }
    return null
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
      }
      return
    }

    if (lifted) this.controls.minPolarAngle = 0
    c.root.rotation.y = 0
    fromTarget.copy(f.target)
    this.camera.position.copy(f.target).addScaledVector(direction, dist)
    this.controls.update()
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
      if (c.cutAtGround) box.min.y = Math.max(box.min.y, 0)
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
   * Where a model-space axis points in the camera's frame: x to the right of the screen, y up, z toward the
   * camera, each from -1 to 1. It follows the model's own rotation, so the axes turn with auto-rotate.
   */
  modelAxisInView(axis: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    if (this.current) this.current.root.getWorldQuaternion(this.tmpRootQuat)
    else this.tmpRootQuat.identity()
    this.camera.getWorldQuaternion(this.tmpCamQuat).invert()
    return out.copy(axis).applyQuaternion(this.tmpRootQuat).applyQuaternion(this.tmpCamQuat)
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
    this.current?.anim.playClip(index)
  }

  setPlaying(playing: boolean): void {
    if (this.current) this.current.anim.playing = playing
  }

  setLooping(looping: boolean): void {
    if (!this.current) return
    this.current.anim.looping = looping
    this.current.anim.playClip(this.current.anim.clipIndex)
  }

  setSpeed(speed: number): void {
    if (this.current) this.current.anim.speed = speed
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
    if (this.current) this.current.anim.visibilityGroupIndex = index
  }

  setBackgroundColor(hex: string): void {
    this.renderer.setClearColor(hex)
  }

  setShowGrid(visible: boolean): void {
    this.grid.visible = visible
  }

  setShowSkeleton(visible: boolean): void {
    this.showSkeleton = visible
    if (this.skelHelper) this.skelHelper.visible = visible
  }

  setAutoRotate(enabled: boolean): void {
    this.autoRotate = enabled
  }

  applyLightingSettings(patch: Partial<LightingSettings>): void {
    this.lightingSettings = { ...this.lightingSettings, ...patch }
    this.environment.light.apply(this.lightingSettings)
  }

  captureScreenshotDataUrl(): string {
    this.renderFrame()
    return this.canvas.toDataURL('image/png')
  }

  private renderFrame(): void {
    this.environment.light.update(this.camera)
    this.controls.update()
    // the render extension (enhanced rendering) draws its own passes and picks the model's materials right here
    if (this.extension) {
      const frame = this.frameContext
      frame.root = this.current?.root ?? null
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

  private startLoop(): void {
    const tick = (timestamp: number) => {
      if (this.disposed) return
      this.timer.update(timestamp)
      const dt = Math.min(this.timer.getDelta(), 0.1)
      this.environment.light.time += dt
      if (this.current) {
        this.current.anim.update(dt)
        if (this.autoRotate) {
          this.current.root.rotation.y += dt * 0.5
        }
      }
      this.advanceGlide(dt)
      this.renderFrame()
      this.rafId = requestAnimationFrame(tick)
    }
    this.rafId = requestAnimationFrame(tick)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.loadToken++
    this.activeAbort?.abort()
    cancelAnimationFrame(this.rafId)
    this.timer.dispose()
    this.resizeObserver.disconnect()
    this.frameListeners.clear()
    this.clearModel()
    this.controls.removeEventListener('start', this.stopGlide)
    this.controls.dispose()
    this.grid.geometry.dispose()
    if (Array.isArray(this.grid.material)) {
      this.grid.material.forEach((m) => m.dispose())
    } else {
      this.grid.material.dispose()
    }
    this.environment.dispose()
    this.renderer.dispose()
  }
}
