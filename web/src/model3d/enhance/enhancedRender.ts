// ─── 增强渲染：自阴影与物理高光 ──────────────────────────────────────────────
//
// `ModelViewerEngine` 的渲染扩展（types.ts 的 `ViewerExtension`）。引擎每帧在正式绘制之前把 renderer、
// scene、camera、模型根节点、默认动作全程的包围盒和光照方向交给这里；其余都在本模块内完成，原版渲染
// 路径的代码和运行时状态都不改。
//
// 做法：
//   - 增强材质是原材质的克隆，着色器换成 enhancedShader.ts 的补丁输出（onBeforeCompile）。切到“增强”只是
//     把每个网格的 material 换成克隆，切回就换回原材质；原材质对象、原着色器源码、three 里已有的程序都
//     原样保留。
//   - 阴影贴图是一张独立的深度贴图：用查看器自己的顶点着色器（蒙皮、顶点位移都与原版一致）把模型画一遍
//     深度，画进本模块自己的场景和渲染目标。范围是模型在默认动作全程的包围球（随模型根节点旋转）。
//   - 所有增强材质共用同一批 uEnh* uniform 对象，每帧只更新一次；投影材质直接复用增强材质的 uniforms，
//     所以查看器每帧的上传（mesh.onBeforeRender）同时喂给两者。
//
// 覆盖范围（2026-12-09 扫描，全目录 3129 个模型共用到 31 个着色器变体）：补丁挂进了全部 23 个带卡通光照
// 的变体——MT/Standard1st、MT/Standard2nd、MT/StandardGen9、MT/Displacement（2 个受光变体）、
// MT/GroundEffect1st、MT/Bump。火焰 / 烟雾遮罩（MT/Fire*、MT/SmokeMask）和 MT/Displacement 的两个不受光
// 变体没有可挂的光照项，保持原材质，既不接收也不投射。
//
// 与游戏的差别（读自着色器包）：游戏里只有 MT/Standard1st、MT/Bump、MT/Displacement 带 ShadowCaster 通道，
// MT/StandardGen9、MT/Standard2nd、MT/GroundEffect1st 只接收、不投射（也没有 Fallback）。这里所有不透明的
// 受光材质都投射。游戏的高光保留不变，叠加上去的物理高光是同色的（见 enhancedShader.ts）。

import * as THREE from 'three'
import type { MaterialUserData } from '../renderer/materialFactory'
import type { ViewerExtension, ViewerFrameContext } from '../types'
import { CASTER_FS, ENH_UNIFORMS, patchEnhancedShaders } from './enhancedShader'

export interface EnhancedRenderSettings {
  /** 增强渲染；关闭时模型按原版着色器绘制 */
  enabled: boolean
  /** 阴影强度 0–1：1 时被遮住的点得不到直射光（游戏的查看器光源是 0.2） */
  shadowStrength: number
  /** 高光强度 0–1：在游戏的高光之上再叠加一个同色的 GGX 高光，0 为不叠加 */
  specularStrength: number
}

type UnityMaterial = THREE.RawShaderMaterial
type UnityMesh = THREE.Mesh<THREE.BufferGeometry, UnityMaterial>

/** Side length of the shadow map, which covers a square around the model */
const SHADOW_MAP_SIZE = 2048
/** How far the shadow camera's square reaches beyond the sphere around the model */
const FRUSTUM_MARGIN = 1.1
/** How far a caster is inset along its normal, in shadow-map texels (Unity's shadow normal bias) */
const NORMAL_BIAS_TEXELS = 1.5
/** How much nearer than the stored depth a surface may lie before it counts as shadowed, in world texels */
const DEPTH_BIAS_TEXELS = 0.5
/** Radius of the 3x3 shadow filter, in texels */
const PCF_TEXELS = 1
/** From this render queue on a material is transparent and does not cast (Unity's AlphaTest queue) */
const TRANSPARENT_QUEUE = 2450
/**
 * What the highlight slider's 1 means, as a multiple of the material's highlight scale. 1 is the strongest that
 * did not look coated in the side-by-side renders of 2026-12-09.
 */
const SPECULAR_GAIN = 4

/** The settings without a stored preference; the viewer's menu starts from these too */
export const DEFAULT_ENHANCED_RENDER_SETTINGS: Readonly<Required<EnhancedRenderSettings>> = {
  enabled: false,
  shadowStrength: 1,
  // the user's choice of 2026-12-09, after the white highlight read as oily
  specularStrength: 0.05,
}
/** clip space [-1, 1] → shadow-map coordinates [0, 1] */
const BIAS_MATRIX = /* @__PURE__ */ new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
/** Keeps the enhanced programs apart from the original ones in three's program cache */
const PROGRAM_CACHE_KEY = 'pokedex-enhanced'

interface EnhancedPart {
  mesh: UnityMesh
  original: UnityMaterial
  /** null for a shader the patch does not hook into: the part keeps its original material */
  enhanced: UnityMaterial | null
  /** draws the part's depth into the shadow map; null for transparent parts and unpatched shaders */
  caster: UnityMesh | null
}

/** Whether the object and all its ancestors are visible, i.e. whether the viewer draws it this frame */
function shownIn(object: THREE.Object3D): boolean {
  for (let o: THREE.Object3D | null = object; o; o = o.parent) {
    if (!o.visible) return false
  }
  return true
}

export class EnhancedRender implements ViewerExtension {
  private readonly settings: Required<EnhancedRenderSettings> = {
    ...DEFAULT_ENHANCED_RENDER_SETTINGS,
  }

  private readonly depthTexture = new THREE.DepthTexture(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE, THREE.UnsignedIntType)
  private readonly shadowTarget = new THREE.WebGLRenderTarget(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE, {
    stencilBuffer: false,
  })
  private readonly shadowCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
  private readonly casterScene = new THREE.Scene()

  /** the uniforms every enhanced material and caster shares */
  private readonly shared: Record<string, THREE.IUniform> = {
    [ENH_UNIFORMS.shadowMap]: { value: this.depthTexture },
    // x = 1: nothing is shadowed until the first enhanced frame
    [ENH_UNIFORMS.shadowParams]: { value: new THREE.Vector4(1, 0, PCF_TEXELS / SHADOW_MAP_SIZE, 0) },
    [ENH_UNIFORMS.shadowMatrix]: { value: new THREE.Matrix4() },
    [ENH_UNIFORMS.lightMatrix]: { value: new THREE.Matrix4() },
    [ENH_UNIFORMS.lightDir]: { value: new THREE.Vector3(0, 1, 0) },
    [ENH_UNIFORMS.normalBias]: { value: 0 },
    [ENH_UNIFORMS.specular]: {
      value: DEFAULT_ENHANCED_RENDER_SETTINGS.specularStrength * SPECULAR_GAIN,
    },
  }

  private readonly sphereCenter = new THREE.Vector3()
  private readonly tmpVector = new THREE.Vector3()
  private readonly tmpSize = new THREE.Vector3()

  private parts: EnhancedPart[] = []
  private root: THREE.Group | null = null
  /** whether the current model has its enhanced materials and casters (built on the first enhanced frame) */
  private built = false
  /** whether the parts draw with their enhanced materials now */
  private active = false
  private frame: ViewerFrameContext | null = null
  private disposed = false

  constructor() {
    // the game samples its shadow map through a comparison sampler (sampler2DShadow); with linear filtering
    // every sample is the hardware's bilinear comparison
    this.depthTexture.minFilter = THREE.LinearFilter
    this.depthTexture.magFilter = THREE.LinearFilter
    this.depthTexture.compareFunction = THREE.LessEqualCompare
    this.shadowTarget.depthTexture = this.depthTexture
  }

  configure(patch: Partial<EnhancedRenderSettings>): void {
    Object.assign(this.settings, patch)
    this.settings.shadowStrength = Math.min(Math.max(this.settings.shadowStrength, 0), 1)
    this.settings.specularStrength = Math.min(Math.max(this.settings.specularStrength, 0), 1)
    this.shared[ENH_UNIFORMS.specular].value = this.settings.specularStrength * SPECULAR_GAIN
  }

  beforeFrame(frame: ViewerFrameContext): void {
    if (this.disposed) return
    this.frame = frame
    if (frame.root !== this.root) this.mount(frame.root)
    if (this.active !== this.settings.enabled) {
      if (this.settings.enabled && !this.built) {
        this.build()
        this.built = true
      }
      for (const part of this.parts) {
        part.mesh.material = this.settings.enabled && part.enhanced ? part.enhanced : part.original
      }
      this.active = this.settings.enabled
    }
    if (!this.active) return

    // the enhanced shaders hold the shadow map in a comparison sampler whether or not it is drawn into this
    // frame: until the render target is set up the sampler would sit on an ordinary texture, and WebGL rejects
    // every draw (e.g. on a page that starts with the shadow strength at 0)
    frame.renderer.initRenderTarget(this.shadowTarget)

    const strength = this.settings.shadowStrength
    this.shared[ENH_UNIFORMS.lightDir].value.copy(frame.lightDir)
    this.shared[ENH_UNIFORMS.shadowParams].value.x = 1 - strength
    if (strength <= 0) return

    const texel = this.fitShadowCamera(frame)
    this.shared[ENH_UNIFORMS.normalBias].value = NORMAL_BIAS_TEXELS * texel
    this.shared[ENH_UNIFORMS.shadowParams].value.y =
      (DEPTH_BIAS_TEXELS * texel) / (this.shadowCamera.far - this.shadowCamera.near)
    // the viewer hides parts through their group's visibility (optional parts, animation-driven renderers)
    for (const part of this.parts) {
      if (part.caster) part.caster.visible = shownIn(part.mesh)
    }
    const renderer = frame.renderer
    const target = renderer.getRenderTarget()
    renderer.setRenderTarget(this.shadowTarget)
    renderer.render(this.casterScene, this.shadowCamera)
    renderer.setRenderTarget(target)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.mount(null)
    this.shadowTarget.dispose()
    this.depthTexture.dispose()
  }

  // ─── model ──────────────────────────────────────────────────────────────────

  private mount(root: THREE.Group | null): void {
    for (const part of this.parts) {
      part.enhanced?.dispose()
      if (part.caster) (part.caster.material as UnityMaterial).dispose()
    }
    this.casterScene.clear()
    this.parts = []
    this.root = root
    this.built = false
    this.active = false
    if (!root) return
    root.traverse((object) => {
      const mesh = object as UnityMesh
      if (!mesh.isMesh || !mesh.material?.isRawShaderMaterial) return
      this.parts.push({ mesh, original: mesh.material, enhanced: null, caster: null })
    })
  }

  /** Gives every part its enhanced material and, where it can cast, its caster; once per model */
  private build(): void {
    const built = new Map<UnityMaterial, { material: UnityMaterial | null; casterVs: string | null }>()
    for (const part of this.parts) {
      const { original } = part
      if (!built.has(original)) built.set(original, this.createEnhanced(original))
      const { material, casterVs } = built.get(original)!
      part.enhanced = material
      if (!material) continue
      if (casterVs && (original.userData as MaterialUserData).queue < TRANSPARENT_QUEUE) {
        part.caster = this.createCaster(part.mesh, material, casterVs)
        this.casterScene.add(part.caster)
      }
    }
  }

  private createEnhanced(original: UnityMaterial): { material: UnityMaterial | null; casterVs: string | null } {
    const shaders = patchEnhancedShaders(original.vertexShader, original.fragmentShader)
    if (!shaders) return { material: null, casterVs: null }
    const material = original.clone()
    for (const [name, uniform] of Object.entries(this.shared)) material.uniforms[name] = uniform
    // the strength of the added highlight is the game's own highlight scale of the material
    material.uniforms[ENH_UNIFORMS.specularScale] = { value: original.uniforms._SpecularScale?.value ?? 0 }
    material.onBeforeCompile = (parameters) => {
      parameters.vertexShader = shaders.vs
      parameters.fragmentShader = shaders.fs
    }
    // the clone still carries the original shader strings: this key keeps its program apart from theirs
    material.customProgramCacheKey = () => PROGRAM_CACHE_KEY
    return { material, casterVs: shaders.casterVs }
  }

  /**
   * A mesh that draws the part's depth into the shadow map. It shares the enhanced material's uniforms and calls
   * the viewer's own per-draw upload (`mesh.onBeforeRender`) with the shadow camera, so the caster gets the same
   * skinning, object matrix and material values as the surface.
   */
  private createCaster(mesh: UnityMesh, enhanced: UnityMaterial, casterVs: string): UnityMesh {
    const material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: casterVs,
      fragmentShader: CASTER_FS,
      uniforms: enhanced.uniforms,
      // the game's ShadowCaster pass is Cull Off
      side: THREE.DoubleSide,
      colorWrite: false,
    })
    const caster = new THREE.Mesh(mesh.geometry, material) as UnityMesh
    caster.frustumCulled = false
    const upload = mesh.onBeforeRender
    const shadowCamera = this.shadowCamera
    caster.onBeforeRender = (renderer, _scene, _camera, geometry, drawn, group) => {
      upload.call(mesh, renderer, this.frame?.scene ?? _scene, shadowCamera, geometry, drawn, group)
    }
    return caster
  }

  // ─── shadow camera ──────────────────────────────────────────────────────────

  /**
   * Aims the shadow camera at the model and returns the world size of a shadow-map texel. The camera covers the
   * sphere around the model's extent over its whole default clip, turned with the model's root, so the default
   * clip is shadowed whatever way the model is rotated. Its centre is put on the shadow map's texel grid so the
   * texels do not crawl while the model moves.
   */
  private fitShadowCamera(frame: ViewerFrameContext): number {
    const root = frame.root
    const camera = this.shadowCamera
    if (!root) return 1
    // the root may have turned since the pose updated its matrices (auto-rotate)
    root.updateWorldMatrix(true, false)

    const box = frame.bounds
    const center = this.sphereCenter.setFromMatrixPosition(root.matrixWorld)
    let radius = 1
    if (!box.isEmpty()) {
      box.getCenter(center)
      box.getSize(this.tmpSize)
      radius = this.tmpSize.length() * 0.5 * FRUSTUM_MARGIN || 1
      center.applyMatrix4(root.matrixWorld)
    }

    const light = frame.lightDir
    camera.up.set(0, 1, 0)
    if (Math.abs(light.y) > 0.999) camera.up.set(0, 0, 1)
    camera.position.copy(center).addScaledVector(light, radius * 3)
    camera.lookAt(center)
    camera.left = -radius
    camera.right = radius
    camera.top = radius
    camera.bottom = -radius
    camera.near = radius
    camera.far = radius * 5
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()

    // snap: shift the camera in its own image plane until the centre lies on a texel corner
    const texel = (2 * radius) / SHADOW_MAP_SIZE
    const e = camera.matrixWorld.elements
    const x = e[0] * center.x + e[1] * center.y + e[2] * center.z
    const y = e[4] * center.x + e[5] * center.y + e[6] * center.z
    camera.position.addScaledVector(this.tmpVector.set(e[0], e[1], e[2]), Math.round(x / texel) * texel - x)
    camera.position.addScaledVector(this.tmpVector.set(e[4], e[5], e[6]), Math.round(y / texel) * texel - y)
    camera.updateMatrixWorld()

    this.shared[ENH_UNIFORMS.lightMatrix].value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    this.shared[ENH_UNIFORMS.shadowMatrix].value
      .copy(BIAS_MATRIX)
      .multiply(camera.projectionMatrix)
      .multiply(camera.matrixWorldInverse)
    return texel
  }
}
