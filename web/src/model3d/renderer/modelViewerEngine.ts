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
  ModelTextureInfo,
  ModelViewKey,
  ModelViewParams,
  ModelViewPreset,
  PreparedShader,
  TextureInfo,
  ViewerEngineOptions,
  ViewerExtension,
  ViewerFrameContext,
} from '../types'
import {
  buildThreeClip,
  ModelAnimationController,
  type RuntimeMesh,
  type RuntimeMeshPartUserData,
  type SortKey,
} from './animationController'
import {
  buildUnityMaterial,
  createDataTextureFromBuffer,
  createDefaultTextures,
  type DefaultTextures,
  type MaterialUserData,
} from './materialFactory'
import { homeViewerFraming } from './homeViewerFraming'
import { prepareShader } from './shaderPatcher'
import { PropertyBlock } from './propertyBlock'
import { RenderPriority } from './renderPriority'

interface Disposable {
  dispose(): void
}

interface ActiveModelRuntime {
  name: string
  root: THREE.Group
  anim: ModelAnimationController
  originNode: THREE.Bone | null
  /** far to near distances of the transparent renderers, with the game's cluster order */
  priority: RenderPriority
  disposables: Disposable[]
  /** Extent over the whole default clip, measured once so the default camera never depends on the current frame */
  bounds: THREE.Box3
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

const DEFAULT_LIGHTING: LightingSettings = {
  azimuth: 35,
  elevation: 40,
  coefficient: 0.5,
  // the game sets 1 (`<CoChangeLayer>d__109.Start`); at 0 MT/Bump adds its top light in full to already bright texels
  antiGlare: 1,
  color: '#ffffff',
  // the game's viewer keeps its light fixed in the world; following the camera is opt-in
  followCamera: false,
}

const IDENT = new THREE.Matrix4()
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
/** How far the top view leans towards the model's front: enough to look straight down without a degenerate up vector */
const TOP_TILT = THREE.MathUtils.degToRad(1)
/** Standard views, as the direction from the look-at point to the camera (+Z is the model's front, +X its left side) */
const VIEW_DIRECTIONS: Record<ModelViewPreset, THREE.Vector3> = {
  front: new THREE.Vector3(0, 0, 1),
  side: new THREE.Vector3(1, 0, 0),
  top: new THREE.Vector3(0, Math.cos(TOP_TILT), Math.sin(TOP_TILT)),
}

function setMatUniform(u: THREE.IUniform<unknown> | undefined, m: THREE.Matrix4): void {
  if (!u) return
  if (u.value instanceof THREE.Matrix4) {
    u.value.copy(m)
  } else {
    u.value = m.elements
  }
}

type UvAttribute = ReturnType<THREE.BufferGeometry['getAttribute']>

/**
 * Where a texture sample's coordinates come from in the MT shaders: one mesh UV set under an affine transform per
 * axis, u' = u · s + o, as the shader computes it (`uv * _Xxx_ST.xy + _Xxx_ST.zw`, then the float offsets).
 */
interface UvTransform {
  /** which `in_TEXCOORD{n}` the vertex shader picks for this sample */
  set: number
  su: number
  ou: number
  sv: number
  ov: number
}

function isSameUv(a: UvTransform, b: UvTransform): boolean {
  return a.set === b.set && a.su === b.su && a.ou === b.ou && a.sv === b.sv && a.ov === b.ov
}

/** What one pass's shader sees: the property block's values first, then the uniforms — what its draws sample with */
interface PassValues {
  vec4(name: string): [number, number, number, number] | null
  float(name: string): number | null
}

function passValues(part: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>): PassValues {
  const uniforms = part.material.uniforms
  const block = (part.userData as RuntimeMeshPartUserData).block
  return {
    vec4: (name) => {
      const u = uniforms[name]
      if (!u) return null
      const driven = block.getVector(name)
      if (driven) return [driven.x, driven.y, driven.z, driven.w]
      const value = u.value
      return value instanceof THREE.Vector4 ? [value.x, value.y, value.z, value.w] : null
    },
    float: (name) => {
      const u = uniforms[name]
      if (!u) return null
      const driven = block.getFloat(name)
      if (driven !== null) return driven
      return typeof u.value === 'number' ? u.value : null
    },
  }
}

/** The uniforms a texture sample's coordinates are computed from */
const UV_INPUT = /_ST$|UvIndex$|Base[UV]$|UVTranslate[UV]$|UVScale[UV]$|^_SwitchEmission/

/** The UV inputs of every pass as sampled right now: an equal string means no UV layout has moved */
function uvSignature(c: ActiveModelRuntime): string {
  const parts: string[] = []
  for (const m of c.anim.meshes) {
    for (const part of m.parts) {
      const v = passValues(part)
      for (const name of Object.keys(part.material.uniforms)) {
        if (!UV_INPUT.test(name)) continue
        const vec = v.vec4(name)
        parts.push(`${name}:${vec ? vec.join() : v.float(name)}`)
      }
    }
  }
  return parts.join(' ')
}

const NO_ST: [number, number, number, number] = [1, 1, 0, 0]

/**
 * The UV transform a slot is sampled with, read off the shader programs. In the Standard shaders every slot takes
 * the colour map's coordinates, `uv[_ColorMapUvIndex] * _Col0Tex_ST + _ColorBaseU/V` — the emission maps too unless
 * their switch sends them to layer 1 — although the material stores its own scale / offset for each slot;
 * `_L1Col0Tex` has its own. The sphere map is not sampled by mesh UVs. Fire, smoke, parallax height and displacement
 * maps use their own `_ST` on their own UV set (fire and smoke scroll theirs). A slot the pass's shader does not
 * declare gives null.
 */
function slotUvTransform(slot: string, v: PassValues): UvTransform | null {
  // uv * st + offset, per axis
  const axes = (st: [number, number, number, number] | null, du: number | null, dv: number | null) => {
    const s = st ?? NO_ST
    return { su: s[0], ou: s[2] + (du ?? 0), sv: s[1], ov: s[3] + (dv ?? 0) }
  }
  const sampled = (set: string, st: string, du: string, dv: string): UvTransform => ({
    set: v.float(set) ?? 0,
    ...axes(v.vec4(st), v.float(du), v.float(dv)),
  })
  const colour = () => sampled('_ColorMapUvIndex', '_Col0Tex_ST', '_ColorBaseU', '_ColorBaseV')
  const layer1 = () => sampled('_Layer1UvIndex', '_L1Col0Tex_ST', '_Layer1BaseU', '_Layer1BaseV')
  // the emission maps switch to layer 1 at 0.5: each by its own switch where the shader has one (the colour map's
  // only in StandardGen9), otherwise by the mask's
  const emission = (own: string) => {
    const sw = v.float(own) ?? v.float('_SwitchEmissionMaskTexUV') ?? 0
    return sw < 0.5 ? colour() : layer1()
  }

  switch (slot) {
    case '_Col0Tex':
      return colour()
    case '_L1Col0Tex':
      return layer1()
    case '_EmissionMaskTex':
    case '_EmissionColorTex':
      return emission(slot === '_EmissionMaskTex' ? '_SwitchEmissionMaskTexUV' : '_SwitchEmissionColorTexUV')
    case '_SphereMapTex':
      return null
    case '_GourndEffectMaskTex': {
      // (uv * a + a.zw - colour offset * a.xy - g.zw) * g.xy
      const a = v.vec4('_Col0Tex_ST')
      const g = v.vec4('_GourndEffectMaskTex_ST')
      if (!a || !g) return null
      const cu = v.float('_ColorBaseU') ?? 0
      const cv = v.float('_ColorBaseV') ?? 0
      return {
        set: v.float('_ColorMapUvIndex') ?? 0,
        su: a[0] * g[0],
        ou: (a[2] - cu * a[0] - g[2]) * g[0],
        sv: a[1] * g[1],
        ov: (a[3] - cv * a[1] - g[3]) * g[1],
      }
    }
    default: {
      const st = v.vec4(`${slot}_ST`)
      if (!st) return null
      const height = slot === '_ParallaxHeightMap'
      const t = {
        set: v.float(height ? '_HeightMapUvIndex' : `_${slot.replace(/Tex$/, '')}UvIndex`) ?? 0,
        ...axes(st, height ? v.float('_HeightBaseU') : null, height ? v.float('_HeightBaseV') : null),
      }
      // (uv - translate) * scale, where the shader has them
      const scroll = (s: number, o: number, axis: 'U' | 'V'): [number, number] => {
        const n = `_${slot.replace(/Tex$/, '')}UV`
        const translate = v.float(`${n}Translate${axis}`)
        if (translate === null) return [s, o]
        const k = v.float(`${n}Scale${axis}`) ?? 1
        return [s * k, (o - translate) * k]
      }
      const [su, ou] = scroll(t.su, t.ou, 'U')
      const [sv, ov] = scroll(t.sv, t.ov, 'V')
      return { set: t.set, su, ou, sv, ov }
    }
  }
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
  private readonly defaults: DefaultTextures
  private readonly resizeObserver: ResizeObserver
  private readonly shaderCache = new Map<string, PreparedShader>()
  private readonly timer = new THREE.Timer()

  private readonly tmpM = new THREE.Matrix4()
  private readonly tmpVP = new THREE.Matrix4()
  private readonly tmpW2O = new THREE.Matrix4()
  private readonly tmpOrig = new THREE.Matrix4()
  private readonly tmpSize = new THREE.Vector2()
  private readonly tmpRootQuat = new THREE.Quaternion()
  private readonly tmpCamQuat = new THREE.Quaternion()
  private readonly tmpGlideQuat = new THREE.Quaternion()
  private readonly tmpGlideDir = new THREE.Vector3()
  private readonly frameListeners = new Set<() => void>()
  private glide: ViewGlide | null = null

  private readonly lightState = {
    localDir: new THREE.Vector3(0.5, 0.6, 0.6).normalize(),
    worldDir: new THREE.Vector3(0.5, 0.6, 0.6).normalize(),
    color: new THREE.Vector4(1, 1, 1, 1),
    coef: DEFAULT_LIGHTING.coefficient,
    glare: DEFAULT_LIGHTING.antiGlare,
    followCamera: DEFAULT_LIGHTING.followCamera,
    time: 0,
  }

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
      lightDir: this.lightState.worldDir,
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

    this.defaults = createDefaultTextures()

    // Unity-style transparent draw sorting: render queue, then far to near by the distances RenderPriority assigns
    this.scene.onBeforeRender = (_r, _s, cam) => {
      const cur = this.current
      if (cur) cur.priority.update(cur.anim.meshes, cam)
    }

    this.renderer.setTransparentSort((a, b) => {
      if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder
      if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder
      const sortA = (a.object.userData as Partial<RuntimeMeshPartUserData>)?.sort
      const sortB = (b.object.userData as Partial<RuntimeMeshPartUserData>)?.sort
      const da = sortA ? sortA.dist : 0
      const db = sortB ? sortB.dist : 0
      if (da !== db) return db - da
      return a.id - b.id
    })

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

  private getPreparedShader(built: BuiltModel, key: string): PreparedShader | null {
    const cached = this.shaderCache.get(key)
    if (cached) return cached
    const variant = built.shaders.get(key)
    if (!variant) return null
    const prepared = prepareShader(variant)
    this.shaderCache.set(key, prepared)
    return prepared
  }

  private mountBuiltModel(
    built: BuiltModel,
    loadTimeMs: number,
    view: ModelViewParams | null,
    keepOrientation = false,
  ): LoadedModelInfo {
    const { model, bin } = built
    const hadModel = this.current !== null
    const f32 = (o: number, l: number) => new Float32Array(bin, o, l / 4)
    const u32 = (o: number, l: number) => new Uint32Array(bin, o, l / 4)
    const u16 = (o: number, l: number) => new Uint16Array(bin, o, l / 2)
    const disposables: Disposable[] = []

    // skeleton nodes
    const root = new THREE.Group()
    const nodes = model.nodes.map((n) => {
      const b = new THREE.Bone()
      b.name = n.name
      b.position.fromArray(n.pos)
      b.quaternion.fromArray(n.rot)
      b.scale.fromArray(n.scl)
      b.userData.rest = {
        pos: b.position.clone(),
        rot: b.quaternion.clone(),
        scl: b.scale.clone(),
      }
      return b
    })
    model.nodes.forEach((n, i) => {
      ;(n.parent >= 0 ? nodes[n.parent] : root).add(nodes[i])
    })

    // textures
    const texInfos = new Map<string, TextureInfo>()
    const textureUses = new Map<string, string[]>()
    for (const m of model.materials) {
      for (const [slot, s] of Object.entries(m.textures)) {
        if (!s.tex) continue
        texInfos.set(s.tex.file, s.tex)
        textureUses.set(s.tex.file, [...(textureUses.get(s.tex.file) ?? []), `${m.name}:${slot}`])
      }
    }
    const texMap = new Map<string, THREE.Texture>()
    const textures: ModelTextureInfo[] = []
    /** the files of `textures`, in the same order */
    const textureFiles: string[] = []
    for (const info of texInfos.values()) {
      const mem = built.textures.get(info.file)
      if (!mem) continue
      const tex = createDataTextureFromBuffer(info, mem)
      texMap.set(info.file, tex)
      disposables.push(tex)
      textureFiles.push(info.file)
      textures.push({
        name: info.name,
        width: mem.w,
        height: mem.h,
        srgb: info.srgb,
        wrapU: info.wrapU,
        wrapV: info.wrapV,
        usedBy: [...(textureUses.get(info.file) ?? [])].sort(),
        rgba: mem.rgba,
      })
    }

    // materials
    const matPasses = model.materials.map((m, mi) => {
      const out: THREE.RawShaderMaterial[] = []
      m.passes.forEach((p, pi) => {
        const sh = this.getPreparedShader(built, p.shader)
        if (!sh) return
        const mat = buildUnityMaterial(m, p, sh, texMap, this.defaults, mi, pi)
        out.push(mat)
        disposables.push(mat)
      })
      return out
    })

    // per-draw Unity built-in uniform injection
    const onBeforeRenderMesh = (
      meshObj: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>,
      renderer: THREE.WebGLRenderer,
      cam: THREE.Camera,
    ) => {
      const u = meshObj.material.uniforms
      const d = meshObj.userData as RuntimeMeshPartUserData
      const o2w = d.skinned ? IDENT : d.node.matrixWorld
      setMatUniform(u.hlslcc_mtx4x4unity_ObjectToWorld, o2w)
      if (u.hlslcc_mtx4x4unity_WorldToObject) {
        setMatUniform(u.hlslcc_mtx4x4unity_WorldToObject, this.tmpW2O.copy(o2w).invert())
      }
      // Unity passes (1, 1, 1, 1), with w = -1 on a mirrored transform; MT/Bump scales the bitangent by w
      if (u.unity_WorldTransformParams) {
        ;(u.unity_WorldTransformParams.value as THREE.Vector4).set(1, 1, 1, o2w.determinant() < 0 ? -1 : 1)
      }
      setMatUniform(
        u.hlslcc_mtx4x4unity_MatrixVP,
        this.tmpVP.multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
      )
      setMatUniform(u.hlslcc_mtx4x4unity_MatrixV, cam.matrixWorldInverse)
      setMatUniform(u.hlslcc_mtx4x4unity_MatrixInvV, cam.matrixWorld)
      setMatUniform(u.hlslcc_mtx4x4glstate_matrix_projection, cam.projectionMatrix)
      setMatUniform(
        u.hlslcc_mtx4x4unity_MatrixMV,
        this.tmpM.multiplyMatrices(cam.matrixWorldInverse, o2w),
      )
      if (u.hlslcc_mtx4x4_worldToOrigin) {
        const on = this.current?.originNode
        setMatUniform(
          u.hlslcc_mtx4x4_worldToOrigin,
          on ? this.tmpOrig.copy(on.matrixWorld).invert() : IDENT,
        )
      }
      if (u._WorldSpaceCameraPos) (u._WorldSpaceCameraPos.value as THREE.Vector3).copy(cam.position)
      if (u._WorldSpaceLightPos0) {
        ;(u._WorldSpaceLightPos0.value as THREE.Vector4).set(
          this.lightState.worldDir.x,
          this.lightState.worldDir.y,
          this.lightState.worldDir.z,
          0,
        )
      }
      if (u._LightColor0) (u._LightColor0.value as THREE.Vector4).copy(this.lightState.color)
      if (u._GlobalLightCoefficient) u._GlobalLightCoefficient.value = this.lightState.coef
      if (u._GlobalAntiGlare) u._GlobalAntiGlare.value = this.lightState.glare
      const time = this.lightState.time
      if (u._Time) {
        ;(u._Time.value as THREE.Vector4).set(time / 20, time, time * 2, time * 3)
      }
      if (u._SinTime) {
        ;(u._SinTime.value as THREE.Vector4).set(
          Math.sin(time / 8),
          Math.sin(time / 4),
          Math.sin(time / 2),
          Math.sin(time),
        )
      }
      if (u._CosTime) {
        ;(u._CosTime.value as THREE.Vector4).set(
          Math.cos(time / 8),
          Math.cos(time / 4),
          Math.cos(time / 2),
          Math.cos(time),
        )
      }
      if (u._ProjectionParams && cam instanceof THREE.PerspectiveCamera) {
        ;(u._ProjectionParams.value as THREE.Vector4).set(1, cam.near, cam.far, 1 / cam.far)
      }
      if (u._ScreenParams) {
        const s = renderer.getSize(this.tmpSize)
        ;(u._ScreenParams.value as THREE.Vector4).set(s.x, s.y, 1 + 1 / s.x, 1 + 1 / s.y)
      }
      u.u_skinned.value = d.skinned ? 1 : 0
      u.u_boneTex.value = d.boneTex || this.defaults.black
      d.block.apply(u)
      meshObj.material.uniformsNeedUpdate = true
    }

    // meshes
    const meshes: RuntimeMesh[] = model.meshes.map((md) => {
      const geo = new THREE.BufferGeometry()
      for (const [k, [size, off, len]] of Object.entries(md.attributes)) {
        const a = new THREE.BufferAttribute(f32(off, len), size)
        geo.setAttribute(k, a)
        if (k === 'a_POSITION0') geo.setAttribute('position', a)
        if (k === 'a_NORMAL0') geo.setAttribute('normal', a)
      }
      if (!md.attributes.a_skinIndex) {
        const n = md.vertexCount
        geo.setAttribute('a_skinIndex', new THREE.BufferAttribute(new Float32Array(n * 4), 4))
        geo.setAttribute('a_skinWeight', new THREE.BufferAttribute(new Float32Array(n * 4), 4))
      }
      if (!md.attributes.in_COLOR0) {
        const c = new Float32Array(md.vertexCount * 4).fill(1)
        geo.setAttribute('in_COLOR0', new THREE.BufferAttribute(c, 4))
      }
      for (let i = 0; i < 4; i++) {
        const key = `in_TEXCOORD${i}`
        if (!md.attributes[key]) {
          geo.setAttribute(
            key,
            md.attributes.in_TEXCOORD0
              ? geo.getAttribute('in_TEXCOORD0')
              : new THREE.BufferAttribute(new Float32Array(md.vertexCount * 2), 2),
          )
        }
      }

      const group = new THREE.Group()
      group.name = md.name

      const skin = md.skin
        ? {
            bones: md.skin.bones.map((i) => nodes[i]),
            inv: md.skin.boneInverses.map((a) => new THREE.Matrix4().fromArray(a)),
          }
        : null
      let boneTex: THREE.DataTexture | null = null
      let boneData: Float32Array | null = null
      if (skin) {
        boneData = new Float32Array(skin.bones.length * 16)
        boneTex = new THREE.DataTexture(
          boneData,
          4,
          skin.bones.length,
          THREE.RGBAFormat,
          THREE.FloatType,
        )
        boneTex.needsUpdate = true
        disposables.push(boneTex)
      }

      const parts: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>[] = []
      const blocks = new Map<number, PropertyBlock>()
      const sort: SortKey = {
        anchor: (md.rootBone >= 0 ? nodes[md.rootBone] : nodes[md.node]) || root,
        center: new THREE.Vector3().fromArray(md.sortCenter || [0, 0, 0]),
        dist: 0,
      }

      for (const sm of md.submeshes) {
        const g = geo.clone()
        for (const k of Object.keys(geo.attributes)) g.setAttribute(k, geo.getAttribute(k))
        g.setIndex(
          new THREE.BufferAttribute(
            sm.indexType === 'u16'
              ? u16(sm.index[0], sm.index[1])
              : u32(sm.index[0], sm.index[1]),
            1,
          ),
        )
        g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6)
        disposables.push(g)

        let block = blocks.get(sm.slot)
        if (!block) {
          block = new PropertyBlock()
          blocks.set(sm.slot, block)
        }

        const passes = sm.material >= 0 ? matPasses[sm.material] : []
        passes.forEach((mat, pi) => {
          const mesh = new THREE.Mesh(g, mat)
          const matUd = mat.userData as MaterialUserData
          mesh.frustumCulled = false
          mesh.renderOrder = matUd.queue * 10 + pi
          const partUd: RuntimeMeshPartUserData = {
            skinned: !!skin,
            node: nodes[md.node],
            boneTex,
            submesh: sm,
            sort,
            block,
          }
          mesh.userData = partUd
          mesh.onBeforeRender = (renderer, _scene, cam) => {
            onBeforeRenderMesh(mesh, renderer, cam)
          }
          group.add(mesh)
          parts.push(mesh)
        })
      }
      disposables.push(geo)
      root.add(group)

      return {
        md,
        group,
        skin,
        boneTex,
        boneData,
        parts,
        blocks,
        sort,
        userVisible: true,
        enabled: true,
      }
    })

    const clips = model.animations.map((a) => buildThreeClip(a, bin, nodes))
    const anim = new ModelAnimationController(model, root, nodes, meshes, clips)
    const priority = new RenderPriority(model.clusters, nodes)

    this.clearModel()
    this.scene.add(root)

    const defaultClipIndex = anim.getDefaultClipIndex()
    anim.playClip(defaultClipIndex)
    // the default camera frames the whole default clip, so resetting it gives the same view at any frame
    const bounds = anim.sampleClipBounds()
    const runtime: ActiveModelRuntime = {
      name: model.name,
      root,
      anim,
      priority,
      originNode: model.originNode >= 0 ? nodes[model.originNode] : null,
      disposables,
      bounds,
      view,
    }
    this.current = runtime
    if (keepOrientation && hadModel) this.frameKeepingOrientation()
    else this.frameModel()

    if (this.skelHelper) this.scene.remove(this.skelHelper)
    this.skelHelper = new THREE.SkeletonHelper(root)
    this.skelHelper.visible = this.showSkeleton
    this.scene.add(this.skelHelper)

    /** the last UV layouts, with the UV inputs they were read at */
    const uvCache = new Map<string, { sig: string; edges: Float32Array | null }>()
    return {
      name: model.name,
      tris: model.tris,
      meshCount: model.meshes.length,
      materialCount: model.materials.length,
      loadTimeMs,
      animations: anim.getOrderedAnimations(),
      defaultClipIndex,
      expressions: anim.getExpressionChannels(),
      textures,
      meshUvEdges: (textureIndex: number) => {
        const file = textureFiles[textureIndex]
        if (!file || this.current !== runtime) return null
        // a driver can move a UV transform from frame to frame: the layout is read again only when one did,
        // so a caller polling it gets the same array while nothing moved
        const sig = uvSignature(runtime)
        const hit = uvCache.get(file)
        if (hit?.sig === sig) return hit.edges
        const edges = this.readMeshUvEdges(runtime, file)
        uvCache.set(file, { sig, edges })
        return edges
      },
    }
  }

  /**
   * The edges of the UV layout of every submesh whose material samples the texture, where the shader samples them:
   * the mesh UV set its shader picks under the transform that shader applies to the slot (`slotUvTransform`), with
   * the uniform values as of the last frame, and not wrapped into 0..1. Four numbers per edge: u and v of both
   * ends. A submesh drawn by several passes shares one geometry, so each geometry is read once, a layout two slots
   * share is listed once, and an edge is listed once however many triangles share it. Null when no shader samples
   * the texture by mesh UVs (the sphere map).
   */
  private readMeshUvEdges(c: ActiveModelRuntime, file: string): Float32Array | null {
    const { model, meshes } = c.anim
    const materials = model.materials
    const out: number[] = []
    for (let mi = 0; mi < meshes.length; mi++) {
      const parts = new Map<THREE.BufferGeometry, THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>[]>()
      for (const part of meshes[mi].parts) {
        const list = parts.get(part.geometry)
        if (list) list.push(part)
        else parts.set(part.geometry, [part])
      }
      const vertexCount = meshes[mi].md.vertexCount
      for (const [geo, passes] of parts) {
        const submesh = (passes[0].userData as RuntimeMeshPartUserData).submesh
        const mat = materials[submesh.material]
        const texSlots = mat ? Object.entries(mat.textures).filter(([, s]) => s.tex?.file === file) : []
        const index = geo.index
        if (!texSlots.length || !index) continue
        const indices = index.array as ArrayLike<number>
        /** UV sets and transforms already drawn for this geometry */
        const drawn: { uv: UvAttribute; t: UvTransform }[] = []
        for (const [slot] of texSlots) {
          // the first pass whose shader samples the slot
          const part = passes.find((p) => p.material.uniforms[slot])
          const t = part ? slotUvTransform(slot, passValues(part)) : null
          if (!t) continue
          const uv = geo.getAttribute(`in_TEXCOORD${t.set}`) ?? geo.getAttribute('in_TEXCOORD0')
          if (!uv || drawn.some((d) => d.uv === uv && isSameUv(d.t, t))) continue
          drawn.push({ uv, t })
          const values = uv.array as ArrayLike<number>
          const size = uv.itemSize
          const edges = new Set<number>()
          for (let i = 0; i + 2 < indices.length; i += 3) {
            for (let k = 0; k < 3; k++) {
              const a = indices[i + k]
              const b = indices[i + ((k + 1) % 3)]
              const key = Math.min(a, b) * vertexCount + Math.max(a, b)
              if (edges.has(key)) continue
              edges.add(key)
              out.push(
                values[a * size] * t.su + t.ou,
                (size > 1 ? values[a * size + 1] : 0) * t.sv + t.ov,
                values[b * size] * t.su + t.ou,
                (size > 1 ? values[b * size + 1] : 0) * t.sv + t.ov,
              )
            }
          }
        }
      }
    }
    return out.length ? new Float32Array(out) : null
  }

  clearModel(): void {
    this.glide = null
    if (!this.current) return
    this.scene.remove(this.current.root)
    this.current.anim.mixer.stopAllAction()
    for (const d of this.current.disposables) d.dispose()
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
      const box = c.bounds.isEmpty() ? c.anim.measureBounds(new THREE.Box3()) : c.bounds
      if (box.isEmpty()) {
        box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1))
      }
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
    const az = THREE.MathUtils.degToRad(this.lightingSettings.azimuth)
    const el = THREE.MathUtils.degToRad(this.lightingSettings.elevation)
    this.lightState.localDir
      .set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el))
      .normalize()
    this.lightState.coef = this.lightingSettings.coefficient
    this.lightState.glare = this.lightingSettings.antiGlare
    this.lightState.followCamera = this.lightingSettings.followCamera
    const col = new THREE.Color(this.lightingSettings.color)
    this.lightState.color.set(col.r, col.g, col.b, 1)
  }

  captureScreenshotDataUrl(): string {
    this.renderFrame()
    return this.canvas.toDataURL('image/png')
  }

  private renderFrame(): void {
    if (this.lightState.followCamera) {
      this.lightState.worldDir
        .copy(this.lightState.localDir)
        .applyQuaternion(this.camera.quaternion)
        .normalize()
    } else {
      this.lightState.worldDir.copy(this.lightState.localDir).normalize()
    }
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
      this.lightState.time += dt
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
    Object.values(this.defaults).forEach((t) => t.dispose())
    this.renderer.dispose()
  }
}
