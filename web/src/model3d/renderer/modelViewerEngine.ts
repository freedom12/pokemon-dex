import * as THREE from 'three'
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js'
import { buildModel } from '../builder/modelBuilder'
import { findCatalogModel, loadSharedShaderLib } from '../catalog'
import { getBundlesBaseUrl } from '../config'
import type {
  BuiltModel,
  LightingSettings,
  LoadedModelInfo,
  ModelViewParams,
  PreparedShader,
  TextureInfo,
  ViewerEngineOptions,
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

const DEFAULT_LIGHTING: LightingSettings = {
  azimuth: 35,
  elevation: 40,
  coefficient: 0.6,
  antiGlare: 0,
  color: '#ffffff',
  followCamera: true,
}

const IDENT = new THREE.Matrix4()
const DEFAULT_VIEW_DIRECTION = new THREE.Vector3(0.35, 0.22, 1).normalize()
const FRAME_MARGIN = 1.08

function setMatUniform(u: THREE.IUniform<unknown> | undefined, m: THREE.Matrix4): void {
  if (!u) return
  if (u.value instanceof THREE.Matrix4) {
    u.value.copy(m)
  } else {
    u.value = m.elements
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
  private autoRotate: boolean
  private current: ActiveModelRuntime | null = null
  private skelHelper: THREE.SkeletonHelper | null = null
  private showSkeleton = false
  private rafId = 0
  private disposed = false
  private loadToken = 0
  private activeAbort: AbortController | null = null
  private readonly onError?: (error: Error) => void

  constructor(canvas: HTMLCanvasElement, options: ViewerEngineOptions = {}) {
    this.canvas = canvas
    this.baseUrl = options.baseUrl
    this.viewDirection = options.viewDirection
      ? new THREE.Vector3().fromArray(options.viewDirection).normalize()
      : DEFAULT_VIEW_DIRECTION
    this.autoRotate = options.autoRotate ?? false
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

    this.controls = new OrbitControls(this.camera, canvas)
    this.controls.enableDamping = true
    this.controls.dampingFactor = 0.08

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
   * `view` carries the model's default camera hints (look-at height, pitch limits).
   */
  async loadModel(
    modelName: string,
    view: ModelViewParams | null = null,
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
      return this.mountBuiltModel(built, loadTimeMs, view)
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
  ): LoadedModelInfo {
    const { model, bin } = built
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
    for (const m of model.materials) {
      for (const slot of Object.values(m.textures)) {
        if (slot.tex) texInfos.set(slot.tex.file, slot.tex)
      }
    }
    const texMap = new Map<string, THREE.Texture>()
    for (const info of texInfos.values()) {
      const mem = built.textures.get(info.file)
      if (!mem) continue
      const tex = createDataTextureFromBuffer(info, mem)
      texMap.set(info.file, tex)
      disposables.push(tex)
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
    this.applyViewLimits(view)
    this.current = {
      name: model.name,
      root,
      anim,
      priority,
      originNode: model.originNode >= 0 ? nodes[model.originNode] : null,
      disposables,
      bounds,
      view,
    }
    this.frameModel()

    if (this.skelHelper) this.scene.remove(this.skelHelper)
    this.skelHelper = new THREE.SkeletonHelper(root)
    this.skelHelper.visible = this.showSkeleton
    this.scene.add(this.skelHelper)

    return {
      name: model.name,
      tris: model.tris,
      meshCount: model.meshes.length,
      materialCount: model.materials.length,
      loadTimeMs,
      animations: anim.getOrderedAnimations(),
      defaultClipIndex,
      expressions: anim.getExpressionChannels(),
    }
  }

  clearModel(): void {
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
   * Restores the default camera. With the master data's model scale it is the game's view: a fixed frame around
   * the look-at point, so the model has its real size whatever its geometry is. A model without that scale
   * (the Gigantamax forms have no master-data row) is framed by its extent over the whole default clip instead.
   */
  frameModel(): void {
    const c = this.current
    if (!c) return
    const home = homeViewerFraming(c.view, c.name)
    const target = new THREE.Vector3()
    const ground = new THREE.Vector3()
    let dist: number
    let gridScale: number

    if (home) {
      // the game puts the model's origin on the ground too, so the model moves with the look-at point
      c.root.position.y = home.groundY
      target.set(home.target.x, home.target.y, home.target.z)
      // a perspective camera seeing as much at the look-at point as the game's view does
      dist = home.halfHeight / Math.tan(THREE.MathUtils.degToRad(this.camera.fov) / 2)
      ground.set(home.target.x, home.groundY, home.target.z)
      gridScale = home.halfHeight / 1.5
    } else {
      c.root.position.y = 0
      const box = c.bounds.isEmpty() ? c.anim.measureBounds(new THREE.Box3()) : c.bounds
      if (box.isEmpty()) {
        box.set(new THREE.Vector3(-1, 0, -1), new THREE.Vector3(1, 2, 1))
      }
      const size = box.getSize(new THREE.Vector3())
      const center = box.getCenter(new THREE.Vector3())
      const radius = Math.max(size.length() * 0.5, 0.05)

      // the game aims at a hand-tuned height per model: the body, not the middle of a long tail or anchor
      target.copy(center)
      const centerY = c.view?.centerY
      if (centerY !== undefined && Number.isFinite(centerY)) target.y = centerY / 100
      dist = this.fitDistance(radius, Math.abs(target.y - center.y))

      ground.set(center.x, box.min.y, center.z)
      gridScale = Math.max(radius, 0.1) / 1.5
    }

    c.root.rotation.y = 0
    this.controls.target.copy(target)
    this.camera.position.copy(target).addScaledVector(this.viewDirection, dist)
    this.camera.near = dist / 100
    this.camera.far = dist * 100
    this.camera.updateProjectionMatrix()

    this.grid.scale.setScalar(gridScale)
    this.grid.position.copy(ground)
    this.controls.update()
  }

  /**
   * Distance along the view axis at which a sphere of `radius` fits the field of view. The sphere
   * surrounds the model's bounds while the camera aims at the look-at point, which is `offset`
   * below or above the bounds centre.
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

  // the game only lets the camera pitch between per-model limits (degrees from the horizon)
  private applyViewLimits(view: ModelViewParams | null): void {
    const min = view?.angleMin
    const max = view?.angleMax
    const toPolar = (v: number | undefined) =>
      v !== undefined && Number.isFinite(v) ? Math.PI / 2 - THREE.MathUtils.degToRad(v) : null
    this.controls.minPolarAngle = toPolar(max) ?? 0
    this.controls.maxPolarAngle = toPolar(min) ?? Math.PI
  }

  /** Re-aims the default camera with new view hints (e.g. the female model's look-at height) */
  setModelView(view: ModelViewParams | null): void {
    if (!this.current) return
    this.current.view = view
    this.applyViewLimits(view)
    this.frameModel()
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
    this.renderer.render(this.scene, this.camera)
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
    this.clearModel()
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
