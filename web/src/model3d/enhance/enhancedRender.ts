// ─── 增强渲染：自阴影、物理高光、地面阴影、边缘光、环境光遮蔽 ──────────────────
//
// `ModelViewerEngine` 的渲染扩展（types.ts 的 `ViewerExtension`）。引擎每帧在正式绘制之前把 renderer、
// scene、camera、模型根节点、默认动作全程的包围盒、落地点和光照方向交给这里；其余都在本模块内完成，
// 原版渲染路径的代码和运行时状态都不改。
//
// 做法：
//   - 增强材质是原材质的克隆，着色器换成 enhancedShader.ts 的补丁输出（onBeforeCompile）。切到“增强”只是
//     把每个网格的 material 换成克隆，切回就换回原材质；原材质对象、原着色器源码、three 里已有的程序都
//     原样保留。
//   - 阴影贴图是一张独立的渲染目标：用查看器自己的顶点着色器（蒙皮、顶点位移都与原版一致）把模型画一遍
//     深度，画进本模块自己的场景和相机。范围是模型在默认动作全程的包围球（随模型根节点旋转）。它的深度
//     贴图是阴影贴图，颜色贴图存同一深度的 8 位副本：软阴影滤波（passShaders.ts 的 SOFT_SHADOW，模型的受光面
//     和地面共用）读它得出遮挡物离被遮的点多远。
//   - 所有增强材质共用同一批 uEnh* uniform 对象，每帧只更新一次；替身网格（投影和遮蔽用的深度）直接复用
//     增强材质的 uniforms，所以查看器每帧的上传（mesh.onBeforeRender）同时喂给它们。
//   - 接地平面是扩展放进引擎 scene 的唯一一个对象：一块乘法混合的平面，放在模型的落地点，只在阴影落到的
//     地方压暗背景（着色器见 passShaders.ts）。
//   - 环境光遮蔽：先用主相机把模型画一遍深度，再算遮蔽、模糊，贴图由模型着色器的补丁乘进着色结果。
//
// 覆盖范围（2026-12-09 扫描，全目录 3129 个模型共用到 31 个着色器变体）：补丁挂进了全部 23 个带卡通光照
// 的变体——MT/Standard1st、MT/Standard2nd、MT/StandardGen9、MT/Displacement（2 个受光变体）、
// MT/GroundEffect1st、MT/Bump。火焰 / 烟雾遮罩（MT/Fire*、MT/SmokeMask）和 MT/Displacement 的两个不受光
// 变体没有可挂的光照项，保持原材质，既不接收也不投射。
//
// 与游戏的差别（读自着色器包）：游戏里只有 MT/Standard1st、MT/Bump、MT/Displacement 带 ShadowCaster 通道，
// MT/StandardGen9、MT/Standard2nd、MT/GroundEffect1st 只接收、不投射（也没有 Fallback）。这里所有不透明的
// 受光材质都投射。游戏的高光保留不变，叠加上去的物理高光是同色的（见 enhancedShader.ts）。地面、边缘光
// 和遮蔽在游戏的着色器里都没有对应物，都是查看器自己加的。

import * as THREE from 'three'
import type { MaterialUserData } from '../renderer/materialFactory'
import type { ViewerExtension, ViewerFrameContext } from '../types'
import { CASTER_FS, ENH_UNIFORMS, patchEnhancedShaders } from './enhancedShader'
import { BLUR_FS, GROUND_FS, GROUND_VS, OCCLUSION_FS, SCREEN_VS } from './passShaders'

export interface EnhancedRenderSettings {
  /** 增强渲染；关闭时模型按原版着色器绘制 */
  enabled: boolean
  /**
   * 阴影强度 0–1：1 时被遮住的受光面完全退回到材质的暗面色（游戏的查看器光源是 0.2）。模型落在地面上的
   * 阴影由同一个强度给出，深度与模型自己的阴影观感一致；0 为两者都不显示
   */
  shadowStrength: number
  /** 高光强度 0–1：在游戏的高光之上再叠加一个同色的 GGX 高光，0 为不叠加 */
  specularStrength: number
  /** 边缘光强度 0–1：环境在轮廓边缘上的反射，0 为不显示 */
  rimLight: number
  /** 遮蔽强度 0–1：褶皱和部件相接处的环境光遮蔽，0 为不显示 */
  occlusion: number
}

type UnityMaterial = THREE.RawShaderMaterial
type UnityMesh = THREE.Mesh<THREE.BufferGeometry, UnityMaterial>

/** Side length of the shadow map, which covers a square around the model */
const SHADOW_MAP_SIZE = 2048
/** How far the shadow camera's square reaches beyond the sphere around the model */
const FRUSTUM_MARGIN = 1.1
/** How deep the shadow camera is along the light, in model radii (drawShadowMap) */
const SHADOW_DEPTH_RADII = 4
/** How far a caster is inset along its normal, in shadow-map texels (Unity's shadow normal bias) */
const NORMAL_BIAS_TEXELS = 1.5
/** How much nearer than the stored depth a surface may lie before it counts as shadowed, in world texels */
const DEPTH_BIAS_TEXELS = 0.5
/** From this render queue on a material is transparent and does not cast (Unity's AlphaTest queue) */
const TRANSPARENT_QUEUE = 2450
/**
 * What the highlight slider's 1 means, as a multiple of the material's highlight scale. 1 is the strongest that
 * did not look coated in the side-by-side renders of 2026-12-09.
 */
const SPECULAR_GAIN = 4
/**
 * What the rim-light slider's 1 means, as a multiple of the reflection of the environment off a dielectric.
 */
const RIM_GAIN = 2
/** The environment the rim reflects, linear. There is no environment map: a sky above the horizon, the dark below it */
const ENV_SKY = /* @__PURE__ */ new THREE.Color(0.55, 0.66, 0.88)
const ENV_GROUND = /* @__PURE__ */ new THREE.Color(0.05, 0.06, 0.09)
/** A caster one model radius above the point it shadows casts a penumbra this wide, in shadow-map texels */
const PENUMBRA_TEXELS = 48
/** The widest penumbra, in shadow-map texels; the casters of a point are looked for within the same radius */
const MAX_PENUMBRA_TEXELS = 64
/** The shadow camera is `SHADOW_DEPTH_RADII` radii deep, so this is `PENUMBRA_TEXELS` per radius of height */
const PENUMBRA_PER_DEPTH = PENUMBRA_TEXELS * SHADOW_DEPTH_RADII
/** The ground reaches this many model radii out from the landing point on every side */
const GROUND_REACH = 3
/**
 * The shade colour of the game's materials as a share of their lit colour, in luminance, for a model whose
 * materials do not say (shadeRatioOf). Over the 1329 catalog models that have materials named after them, the
 * median of the materials' mean is 0.63 (scanned on 2026-12-09, base layer, in linear light).
 */
const DEFAULT_SHADE_RATIO = 0.63
/**
 * The lit surface the shadow on the ground is made to look as deep as, by its luminance: a mid-tone. See
 * `groundFactor`.
 */
const REFERENCE_LUMINANCE = 0.2
/** How many times the reference surface's drop in lightness the background's may be at most (`groundFactor`) */
const MAX_LIGHTNESS_GAIN = 4
/**
 * The neighbourhood that occludes a point, as a share of the frame's height at the model's distance. Sized from
 * the frame and not from the model, so that it does not grow with a long model.
 */
const OCCLUSION_SCREEN_RADIUS = 0.035
/** An occluder farther in front of a point than this, in multiples of that radius, belongs to another surface */
const OCCLUSION_RANGE = 1.5
/** Resolution of the occlusion, as a share of the canvas's */
const OCCLUSION_SCALE = 0.5

/** The settings without a stored preference; the viewer's menu starts from these too */
export const DEFAULT_ENHANCED_RENDER_SETTINGS: Readonly<Required<EnhancedRenderSettings>> = {
  enabled: false,
  shadowStrength: 1,
  // the user's choice of 2026-12-09, after the white highlight read as oily
  specularStrength: 0.05,
  rimLight: 0.5,
  occlusion: 0.6,
}
/** clip space [-1, 1] → shadow-map coordinates [0, 1] */
const BIAS_MATRIX = /* @__PURE__ */ new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
/** Keeps the enhanced programs apart from the original ones in three's program cache */
const PROGRAM_CACHE_KEY = 'pokedex-enhanced'

/** The sRGB transfer function; the viewer's canvas holds sRGB-encoded values (ColorManagement is off) */
const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const toSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)
/** Relative luminance of linear RGB */
const luminanceOf = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b

/**
 * The game's shade colour of a material as a share of its lit colour, in luminance: `...ConstantColorSd0` over
 * `...ConstantColor0`, of the layers the shader declares (its shading is `lerp(shade, lit, L)`), and the deepest
 * of them: a layer whose shade is its lit colour shows no shadow at all, so the shadow that can be seen on the
 * material is the deepest layer's. The uniforms hold the tints in linear light, the space the shader multiplies
 * them in. Null for a shader without them.
 */
function shadeRatioOf(uniforms: Record<string, THREE.IUniform>): number | null {
  let deepest: number | null = null
  for (const base of ['_ConstantColor', '_L1ConstantColor']) {
    const tint = (name: string): THREE.Vector3 | undefined => {
      const value = uniforms[name]?.value
      return typeof value?.x === 'number' ? value : undefined
    }
    const scale = (name: string): number => {
      const value = uniforms[`${base}${name}`]?.value
      return typeof value === 'number' ? value : 1
    }
    const shadeTint = tint(`${base}Sd0`)
    const litTint = tint(`${base}0`)
    if (!shadeTint || !litTint) continue
    const lit = luminanceOf(litTint.x, litTint.y, litTint.z) * scale('0Val')
    if (lit <= 0) continue
    // a shade brighter than the lit colour would brighten the ground: it stays a shadow
    const ratio = Math.min((luminanceOf(shadeTint.x, shadeTint.y, shadeTint.z) * scale('Sd0Val')) / lit, 1)
    if (deepest === null || ratio < deepest) deepest = ratio
  }
  return deepest
}

/**
 * What the ground multiplies the canvas by where the model's shadow is darkest, for the shadow to look as deep as
 * the model's own. `strength` is the shadow strength times how much the ground faces the light (the game scales
 * its shadow term by N.L, so a surface reaches the shadow in proportion to the light it faces).
 *
 * The game shades `lerp(shade, lit, L)`, so a lit surface the light falls on squarely keeps, in the shadow, the
 * share `1 - strength * (1 - shade)` of its light. The background has no shade colour, and taking the same share
 * of its light would be nearly invisible where it is dark: lightness (CIE L*) is the cube root of luminance, so
 * the same share is a smaller drop in lightness the darker a colour is. So the drop in lightness is matched
 * instead: the background loses as much lightness as a lit surface of `REFERENCE_LUMINANCE` does.
 *
 * `background` is the clear colour, as the canvas shows it (sRGB-encoded); the factor is for that same space.
 */
function groundFactor(background: THREE.Color, strength: number, shade: number): number {
  const linear = [toLinear(background.r), toLinear(background.g), toLinear(background.b)]
  const shown = luminanceOf(background.r, background.g, background.b)
  if (shown <= 1e-4) return 1
  const kept = 1 - strength * (1 - shade)
  const drop = 1 - Math.cbrt(kept)
  const gain = Math.min(
    Math.cbrt(REFERENCE_LUMINANCE / luminanceOf(linear[0], linear[1], linear[2])),
    MAX_LIGHTNESS_GAIN,
  )
  const ratio = Math.max(1 - gain * drop, 0) ** 3
  const shadowed = luminanceOf(toSrgb(linear[0] * ratio), toSrgb(linear[1] * ratio), toSrgb(linear[2] * ratio))
  return shadowed / shown
}

interface EnhancedPart {
  mesh: UnityMesh
  original: UnityMaterial
  /** null for a shader the patch does not hook into: the part keeps its original material */
  enhanced: UnityMaterial | null
  /** draws the part's depth into the shadow map; null for transparent parts and unpatched shaders */
  caster: UnityMesh | null
  /** draws the part's depth from the main camera, for the occlusion; null where the caster is */
  depth: UnityMesh | null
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
  /** its depth is the shadow map the model samples; its colour holds the same depth as 8 bits, for the ground */
  private readonly shadowTarget = new THREE.WebGLRenderTarget(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE, {
    stencilBuffer: false,
  })
  private readonly shadowCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
  private readonly casterScene = new THREE.Scene()

  private readonly occlusionDepthTexture = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType)
  private readonly occlusionDepthTarget = new THREE.WebGLRenderTarget(1, 1, {
    depthTexture: this.occlusionDepthTexture,
    stencilBuffer: false,
  })
  /** the occlusion is written into one and blurred into the other */
  private readonly occlusionTargets = [
    new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, stencilBuffer: false }),
    new THREE.WebGLRenderTarget(1, 1, { depthBuffer: false, stencilBuffer: false }),
  ]
  private readonly occlusionSize = new THREE.Vector2()
  private readonly depthScene = new THREE.Scene()

  /** a triangle over the whole target, for the occlusion and its blur */
  private readonly passGeometry = new THREE.BufferGeometry()
  private readonly passScene = new THREE.Scene()
  private readonly passCamera = new THREE.Camera()
  private readonly passMesh: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>
  private readonly occlusionMaterial: THREE.RawShaderMaterial
  private readonly blurMaterial: THREE.RawShaderMaterial

  /** takes the model's shadow on the ground; the only object the extension puts into the engine's scene */
  private readonly ground: THREE.Mesh<THREE.PlaneGeometry, THREE.RawShaderMaterial>
  private groundScene: THREE.Scene | null = null

  /** the uniforms every enhanced material and stand-in shares */
  private readonly shared: Record<string, THREE.IUniform> = {
    [ENH_UNIFORMS.shadowMap]: { value: this.depthTexture },
    // x = 1: nothing is shadowed until the first enhanced frame
    [ENH_UNIFORMS.shadowParams]: { value: new THREE.Vector3(1, 0, 0) },
    [ENH_UNIFORMS.shadowDepth]: { value: this.shadowTarget.texture },
    [ENH_UNIFORMS.penumbra]: {
      value: new THREE.Vector4(MAX_PENUMBRA_TEXELS, PENUMBRA_PER_DEPTH, MAX_PENUMBRA_TEXELS, SHADOW_MAP_SIZE),
    },
    [ENH_UNIFORMS.shadowMatrix]: { value: new THREE.Matrix4() },
    [ENH_UNIFORMS.lightMatrix]: { value: new THREE.Matrix4() },
    [ENH_UNIFORMS.lightDir]: { value: new THREE.Vector3(0, 1, 0) },
    [ENH_UNIFORMS.normalBias]: { value: 0 },
    [ENH_UNIFORMS.specular]: {
      value: DEFAULT_ENHANCED_RENDER_SETTINGS.specularStrength * SPECULAR_GAIN,
    },
    [ENH_UNIFORMS.rim]: { value: DEFAULT_ENHANCED_RENDER_SETTINGS.rimLight * RIM_GAIN },
    [ENH_UNIFORMS.envSky]: { value: ENV_SKY },
    [ENH_UNIFORMS.envGround]: { value: ENV_GROUND },
    [ENH_UNIFORMS.occlusion]: { value: DEFAULT_ENHANCED_RENDER_SETTINGS.occlusion },
    [ENH_UNIFORMS.aoMap]: { value: this.occlusionTargets[0].texture },
    // 0: the texture is not read until the canvas has its size
    [ENH_UNIFORMS.aoScale]: { value: new THREE.Vector2(0, 0) },
  }

  private readonly sphereCenter = new THREE.Vector3()
  private readonly tmpVector = new THREE.Vector3()
  private readonly tmpSize = new THREE.Vector3()
  private readonly bufferSize = new THREE.Vector2()
  /** half the diagonal of the model's extent over its default clip, in world units */
  private modelRadius = 1
  /** the shade colour of the model's materials as a share of their lit colour, in luminance */
  private modelShade = DEFAULT_SHADE_RATIO
  private readonly background = new THREE.Color()

  private parts: EnhancedPart[] = []
  private root: THREE.Group | null = null
  /** whether the current model has its enhanced materials and stand-ins (built on the first enhanced frame) */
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
    // where no caster is drawn the depth stays at its maximum
    this.casterScene.background = new THREE.Color(1, 1, 1)

    this.passGeometry.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3),
    )
    this.occlusionMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SCREEN_VS,
      fragmentShader: OCCLUSION_FS,
      uniforms: {
        uEnhDepth: { value: this.occlusionDepthTexture },
        uEnhProj: { value: new THREE.Matrix4() },
        uEnhInvProj: { value: new THREE.Matrix4() },
        uEnhAoParams: { value: new THREE.Vector4() },
      },
      depthTest: false,
      depthWrite: false,
    })
    this.blurMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SCREEN_VS,
      fragmentShader: BLUR_FS,
      uniforms: {
        uEnhSource: { value: null },
        uEnhDepth: { value: this.occlusionDepthTexture },
        uEnhBlurParams: { value: new THREE.Vector4() },
        uEnhBlurRange: { value: 1 },
      },
      depthTest: false,
      depthWrite: false,
    })
    this.passMesh = new THREE.Mesh(this.passGeometry, this.occlusionMaterial)
    this.passMesh.frustumCulled = false
    this.passScene.add(this.passMesh)

    this.ground = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: GROUND_VS,
        fragmentShader: GROUND_FS,
        uniforms: {
          uEnhViewProj: { value: new THREE.Matrix4() },
          uEnhGroundOrigin: { value: new THREE.Vector4() },
          uEnhGroundFactor: { value: 1 },
          [ENH_UNIFORMS.shadowDepth]: this.shared[ENH_UNIFORMS.shadowDepth],
          [ENH_UNIFORMS.penumbra]: this.shared[ENH_UNIFORMS.penumbra],
          [ENH_UNIFORMS.shadowMap]: this.shared[ENH_UNIFORMS.shadowMap],
          [ENH_UNIFORMS.shadowMatrix]: this.shared[ENH_UNIFORMS.shadowMatrix],
          [ENH_UNIFORMS.shadowParams]: this.shared[ENH_UNIFORMS.shadowParams],
        },
        // what it draws multiplies the canvas: 1 leaves the background, less darkens it. three multiplies
        // (`dst * src + dst * (1 - src.a)`) only for a premultiplied material; the shader writes alpha 1
        transparent: true,
        blending: THREE.MultiplyBlending,
        premultipliedAlpha: true,
        depthWrite: false,
      }),
    )
    // drawn behind the model's transparent parts; three places it by this order, the extension does not move it
    this.ground.renderOrder = -1
    this.ground.frustumCulled = false
    // the plane is placed through its uniforms, not through the mesh
    this.ground.matrixAutoUpdate = false
    this.ground.visible = false
  }

  configure(patch: Partial<EnhancedRenderSettings>): void {
    Object.assign(this.settings, patch)
    const strengths = ['shadowStrength', 'specularStrength', 'rimLight', 'occlusion'] as const
    for (const key of strengths) this.settings[key] = Math.min(Math.max(this.settings[key], 0), 1)
    this.shared[ENH_UNIFORMS.specular].value = this.settings.specularStrength * SPECULAR_GAIN
    this.shared[ENH_UNIFORMS.rim].value = this.settings.rimLight * RIM_GAIN
    this.shared[ENH_UNIFORMS.occlusion].value = this.settings.occlusion
  }

  beforeFrame(frame: ViewerFrameContext): void {
    if (this.disposed) return
    this.frame = frame
    this.attachGround(frame.scene)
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
      if (!this.active) this.ground.visible = false
    }
    if (!this.active) return

    // the enhanced shaders hold these textures in samplers whether or not they are drawn into this frame: until
    // a render target is set up its sampler would sit on an ordinary texture, and for a comparison sampler
    // (the shadow map) WebGL rejects every draw, e.g. on a page that starts with the shadow strength at 0
    frame.renderer.initRenderTarget(this.shadowTarget)
    frame.renderer.initRenderTarget(this.occlusionTargets[0])

    const { shadowStrength, occlusion } = this.settings
    this.shared[ENH_UNIFORMS.lightDir].value.copy(frame.lightDir)
    this.shared[ENH_UNIFORMS.shadowParams].value.x = 1 - shadowStrength
    this.measure(frame)
    // the model's own shadow and its shadow on the ground come out of the same map
    if (shadowStrength > 0) this.drawShadowMap(frame)
    this.placeGround(frame)
    if (occlusion > 0) this.drawOcclusion(frame)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.mount(null)
    this.groundScene?.remove(this.ground)
    this.ground.geometry.dispose()
    this.ground.material.dispose()
    for (const target of [this.shadowTarget, this.occlusionDepthTarget, ...this.occlusionTargets]) {
      target.dispose()
    }
    for (const texture of [this.depthTexture, this.occlusionDepthTexture]) texture.dispose()
    this.passGeometry.dispose()
    this.occlusionMaterial.dispose()
    this.blurMaterial.dispose()
  }

  // ─── model ──────────────────────────────────────────────────────────────────

  private attachGround(scene: THREE.Scene): void {
    if (this.groundScene === scene) return
    this.groundScene?.remove(this.ground)
    this.groundScene = scene
    scene.add(this.ground)
  }

  private mount(root: THREE.Group | null): void {
    for (const part of this.parts) {
      part.enhanced?.dispose()
      if (part.caster) (part.caster.material as UnityMaterial).dispose()
      if (part.depth) (part.depth.material as UnityMaterial).dispose()
    }
    this.casterScene.clear()
    this.depthScene.clear()
    this.parts = []
    this.root = root
    this.built = false
    this.active = false
    this.ground.visible = false
    if (!root) return
    root.traverse((object) => {
      const mesh = object as UnityMesh
      if (!mesh.isMesh || !mesh.material?.isRawShaderMaterial) return
      this.parts.push({ mesh, original: mesh.material, enhanced: null, caster: null, depth: null })
    })
  }

  /** Gives every part its enhanced material and, where it can cast, its stand-ins; once per model */
  private build(): void {
    const built = new Map<UnityMaterial, { material: UnityMaterial | null; surfaceVs: string; casterVs: string }>()
    const shades: number[] = []
    for (const part of this.parts) {
      const { original } = part
      if (!built.has(original)) {
        built.set(original, this.createEnhanced(original))
        // the shadow on the ground is as deep as the shading of the materials that cast it
        const shade = built.get(original)!.material ? shadeRatioOf(original.uniforms) : null
        if (shade !== null) shades.push(shade)
      }
      const { material, surfaceVs, casterVs } = built.get(original)!
      part.enhanced = material
      if (!material) continue
      if ((original.userData as MaterialUserData).queue < TRANSPARENT_QUEUE) {
        // the game's ShadowCaster pass is Cull Off
        part.caster = this.createStandIn(part.mesh, material, casterVs, THREE.DoubleSide, this.shadowCamera)
        this.casterScene.add(part.caster)
        // the depth is the surface's own vertex stage, seen from the camera the main draw uses
        part.depth = this.createStandIn(part.mesh, material, surfaceVs, material.side, null)
        this.depthScene.add(part.depth)
      }
    }
    this.modelShade = shades.length
      ? shades.reduce((sum, shade) => sum + shade, 0) / shades.length
      : DEFAULT_SHADE_RATIO
  }

  private createEnhanced(original: UnityMaterial): {
    material: UnityMaterial | null
    surfaceVs: string
    casterVs: string
  } {
    const shaders = patchEnhancedShaders(original.vertexShader, original.fragmentShader)
    if (!shaders) return { material: null, surfaceVs: '', casterVs: '' }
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
    return { material, surfaceVs: shaders.vs, casterVs: shaders.casterVs }
  }

  /**
   * A mesh that stands in for the part in one of the extension's own passes and draws its depth only. It shares
   * the enhanced material's uniforms and calls the viewer's own per-draw upload (`mesh.onBeforeRender`), with
   * `camera` or the one it is drawn with, so it gets the same skinning, object matrix and material values as the
   * surface.
   */
  private createStandIn(
    mesh: UnityMesh,
    enhanced: UnityMaterial,
    vertexShader: string,
    side: THREE.Side,
    camera: THREE.Camera | null,
  ): UnityMesh {
    const material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader: CASTER_FS,
      uniforms: enhanced.uniforms,
      side,
    })
    const standIn = new THREE.Mesh(mesh.geometry, material) as UnityMesh
    standIn.frustumCulled = false
    const upload = mesh.onBeforeRender
    standIn.onBeforeRender = (renderer, _scene, _camera, geometry, drawn, group) => {
      upload.call(mesh, renderer, this.frame?.scene ?? _scene, camera ?? _camera, geometry, drawn, group)
    }
    return standIn
  }

  /**
   * The sphere around the model's extent over its whole default clip, turned with the model's root: its centre
   * and its radius in world units. Everything the extension adds is sized in that radius.
   */
  private measure(frame: ViewerFrameContext): void {
    const root = frame.root
    this.modelRadius = 1
    if (!root) {
      this.sphereCenter.set(0, 0, 0)
      return
    }
    // the root may have turned since the pose updated its matrices (auto-rotate)
    root.updateWorldMatrix(true, false)
    const box = frame.bounds
    if (box.isEmpty()) return
    box.getCenter(this.sphereCenter)
    box.getSize(this.tmpSize)
    this.modelRadius = this.tmpSize.length() * 0.5 * FRUSTUM_MARGIN || 1
    this.sphereCenter.applyMatrix4(root.matrixWorld)
  }

  // ─── shadow map ─────────────────────────────────────────────────────────────

  /**
   * Draws the model's depth along the light, for its own shadow and for the shadow on the ground. The shadow
   * camera covers the sphere around the model, so the default clip is shadowed whatever way the model is
   * rotated. Its centre is put on the shadow map's texel grid so the texels do not crawl while the model moves.
   */
  private drawShadowMap(frame: ViewerFrameContext): void {
    const camera = this.shadowCamera
    const radius = this.modelRadius
    const center = this.sphereCenter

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
    this.shared[ENH_UNIFORMS.normalBias].value = NORMAL_BIAS_TEXELS * texel
    this.shared[ENH_UNIFORMS.shadowParams].value.y = (DEPTH_BIAS_TEXELS * texel) / (camera.far - camera.near)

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

  /** Lays the ground on the model's landing point, the plane the engine puts its grid on */
  private placeGround(frame: ViewerFrameContext): void {
    const visible = this.settings.shadowStrength > 0 && frame.root !== null
    this.ground.visible = visible
    if (!visible) return
    // the controls have moved the camera since its matrices were last updated
    const camera = frame.camera
    camera.updateMatrixWorld()
    const { uniforms } = this.ground.material
    uniforms.uEnhViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    uniforms.uEnhGroundOrigin.value.set(frame.ground.x, frame.ground.y, frame.ground.z, this.modelRadius * GROUND_REACH)
    // the ground faces up, so it takes the shadow in proportion to the light's height above the horizon
    frame.renderer.getClearColor(this.background)
    const facing = Math.max(frame.lightDir.y, 0)
    uniforms.uEnhGroundFactor.value = groundFactor(
      this.background,
      this.settings.shadowStrength * facing,
      this.modelShade,
    )
  }

  // ─── ambient occlusion ──────────────────────────────────────────────────────

  /**
   * Draws the occlusion of the model as the main camera sees it into `uEnhAoMap`: the model's depth from that
   * camera, the occlusion figured from it, and one blur pass along each axis.
   */
  private drawOcclusion(frame: ViewerFrameContext): void {
    const renderer = frame.renderer
    const camera = frame.camera
    camera.updateMatrixWorld()

    renderer.getDrawingBufferSize(this.bufferSize)
    const width = Math.max(1, Math.floor(this.bufferSize.x * OCCLUSION_SCALE))
    const height = Math.max(1, Math.floor(this.bufferSize.y * OCCLUSION_SCALE))
    if (width !== this.occlusionSize.x || height !== this.occlusionSize.y) {
      this.occlusionSize.set(width, height)
      this.occlusionDepthTarget.setSize(width, height)
      for (const target of this.occlusionTargets) target.setSize(width, height)
    }
    // a canvas pixel's place in gl_FragCoord is its place in the occlusion texture too: both cover the frame
    this.shared[ENH_UNIFORMS.aoScale].value.set(1 / this.bufferSize.x, 1 / this.bufferSize.y)

    const range =
      2 *
      this.sphereCenter.distanceTo(camera.position) *
      Math.tan(THREE.MathUtils.degToRad(camera.fov) / 2) *
      OCCLUSION_SCREEN_RADIUS
    const occlusion = this.occlusionMaterial.uniforms
    occlusion.uEnhProj.value.copy(camera.projectionMatrix)
    occlusion.uEnhInvProj.value.copy(camera.projectionMatrixInverse)
    occlusion.uEnhAoParams.value.set(range, range * OCCLUSION_RANGE, 1 / width, 1 / height)
    const blur = this.blurMaterial.uniforms
    blur.uEnhBlurRange.value = range * OCCLUSION_RANGE

    // the depth of the parts as the main draw shows them
    for (const part of this.parts) {
      if (part.depth) part.depth.visible = shownIn(part.mesh)
    }
    const target = renderer.getRenderTarget()
    renderer.setRenderTarget(this.occlusionDepthTarget)
    renderer.render(this.depthScene, camera)

    this.passMesh.material = this.occlusionMaterial
    renderer.setRenderTarget(this.occlusionTargets[0])
    renderer.render(this.passScene, this.passCamera)

    // every pass reads what the last one wrote
    this.passMesh.material = this.blurMaterial
    this.blurMaterial.uniforms.uEnhSource.value = this.occlusionTargets[0].texture
    this.blurMaterial.uniforms.uEnhBlurParams.value.set(1 / width, 0, camera.near, camera.far)
    renderer.setRenderTarget(this.occlusionTargets[1])
    renderer.render(this.passScene, this.passCamera)
    this.blurMaterial.uniforms.uEnhSource.value = this.occlusionTargets[1].texture
    this.blurMaterial.uniforms.uEnhBlurParams.value.set(0, 1 / height, camera.near, camera.far)
    renderer.setRenderTarget(this.occlusionTargets[0])
    renderer.render(this.passScene, this.passCamera)
    renderer.setRenderTarget(target)
  }
}
