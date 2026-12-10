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
//   - 所有增强材质共用同一批 uEnh* uniform 对象，每帧只更新一次；替身网格（投影用的深度、遮蔽用的深度和
//     法线）直接复用增强材质的 uniforms，所以查看器每帧的上传（mesh.onBeforeRender）同时喂给它们。
//   - 接地平面是扩展放进引擎 scene 的唯一一个对象：一块乘法混合的平面，放在模型的落地点，只在阴影落到的
//     地方压暗背景（着色器见 passShaders.ts）。
//   - 环境光遮蔽：先用主相机把模型再画一遍深度和法线，按地平线算出这一帧的遮蔽，再和之前各帧在同一表面
//     位置上的累积结果合起来（静止几帧后没有噪声），最后按画布分辨率滤波，贴图由模型着色器的补丁乘进
//     着色结果。着色器见 passShaders.ts。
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
import {
  FILTER_FS,
  GROUND_FS,
  GROUND_VS,
  OCCLUSION_FS,
  OCCLUSION_MAX_SLICES,
  SCREEN_VS,
  SURFACE_FS,
  TEMPORAL_FS,
} from './passShaders'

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
/**
 * How much nearer than the shaded point, along the light, a caster has to lie to count as shadowing it, in world
 * texels (Unity's shadow bias)
 */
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
/**
 * The narrowest penumbra of the soft shadow filter, as a share of a pixel of the page (passShaders.ts's
 * `SOFT_SHADOW`). The model's own shadow comes from casters close to the surface, whose penumbra is a fraction of
 * a pixel at the default view. 1.5 softens the model's shadow edges about as much as the ground's are there; 3
 * washed its thinner shadows out (side-by-side renders of 2026-12-10).
 */
const MIN_PENUMBRA_PIXELS = 1.5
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
 * The neighbourhood that occludes a point, as a share of the model's girth (`measureGirth`): the square root of
 * the product of the two shortest sides of the extent of its parts, in world units. Sized from the model and not
 * from the frame, so that it keeps its scale on the model in a close-up instead of growing with the view; from
 * the model as it was modelled, so that it does not grow with a clip; and from the two shortest sides and not
 * the extent's diagonal, so that a long model such as Onix is not occluded over the width of its tail. 0.09 is
 * about a tenth of a model's height on Charizard: the shadow of an arm lying on its belly reaches about a third
 * of the way round the arm. 0.07 read as hardly there in the side-by-side views of 2026-12-10, 0.10 as a shade
 * broader than the first version, which the user found too wide.
 */
const OCCLUSION_RADIUS = 0.09
/**
 * The widest the neighbourhood gets on screen, as a share of the occlusion buffer's height. In a close-up the
 * world radius shrinks to it, so that the occlusion stays where the parts meet and is not looked for over half
 * the screen; in the default view only a model that fills most of the height reaches it.
 */
const OCCLUSION_SCREEN_RADIUS = 0.075
/**
 * How many directions a frame looks along (passShaders.ts's `OCCLUSION_FS`). A frame on its own is noisy: it is
 * averaged with the frames before. The first frame of a model, and the first after the occlusion was off, has
 * nothing to average with, so it looks along every direction the shader holds at once. While the model turns,
 * what comes into view has no average either: with 2 directions a hundredth of the model's pixels were then off
 * the truth by more than 0.06 on Charizard, with 3 by more than 0.04 (2026-12-10).
 */
const OCCLUSION_SLICES = 3
const OCCLUSION_FIRST_SLICES = OCCLUSION_MAX_SLICES
/**
 * The share a frame takes in the average over the frames (passShaders.ts's `TEMPORAL_FS`): 1 / 12 evens out a
 * standing view in about a quarter of a second at 60 frames a second. The lower it is, the stiller the occlusion
 * and the longer it follows a part that moves.
 */
const OCCLUSION_BLEND = 1 / 12
/**
 * How far the surface beside a point may rise and still be taken for the point's own, in texels of the occlusion
 * buffer: the depth buffer tells a neighbouring pixel's place to about half a texel.
 */
const OCCLUSION_BIAS_TEXELS = 0.5
/** Resolution of the occlusion buffer, as a share of the canvas's */
const OCCLUSION_SCALE = 0.5
/** The weight of each of the four neighbours in the filter to the canvas's resolution, beside 1 for the pixel's own */
const OCCLUSION_FILTER_WEIGHT = 0.25

/** The settings without a stored preference; the viewer's menu starts from these too */
export const DEFAULT_ENHANCED_RENDER_SETTINGS: Readonly<Required<EnhancedRenderSettings>> = {
  enabled: false,
  shadowStrength: 1,
  // the user's choice of 2026-12-09, after the white highlight read as oily
  specularStrength: 0.05,
  rimLight: 0.5,
  // the user's choice of 2026-12-10
  occlusion: 0.5,
}
/** clip space [-1, 1] → shadow-map coordinates [0, 1] */
const BIAS_MATRIX = /* @__PURE__ */ new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)
/** Keeps the enhanced programs apart from the original ones in three's program cache */
const PROGRAM_CACHE_KEY = 'pokedex-enhanced'
/** The model root's matrix while there is no model */
const IDENTITY_MATRIX = /* @__PURE__ */ new THREE.Matrix4()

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
  /** draws the part's depth and normal from the main camera, for the occlusion; null where the caster is */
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

  private readonly surfaceDepthTexture = new THREE.DepthTexture(1, 1, THREE.UnsignedIntType)
  /** the model's depth and normals as the main camera sees it, at the canvas's resolution */
  private readonly surfaceTarget = new THREE.WebGLRenderTarget(1, 1, {
    depthTexture: this.surfaceDepthTexture,
    stencilBuffer: false,
  })
  /** the occlusion of one frame, at `OCCLUSION_SCALE` of the canvas's resolution */
  private readonly occlusionTarget = new THREE.WebGLRenderTarget(1, 1, {
    depthBuffer: false,
    stencilBuffer: false,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
  })
  /** the occlusion averaged over the frames, read from one and written into the other */
  private readonly historyTargets = [
    new THREE.WebGLRenderTarget(1, 1, {
      depthBuffer: false,
      stencilBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    }),
    new THREE.WebGLRenderTarget(1, 1, {
      depthBuffer: false,
      stencilBuffer: false,
      minFilter: THREE.NearestFilter,
      magFilter: THREE.NearestFilter,
    }),
  ]
  /** the averaged occlusion filtered to the canvas's resolution: the texture the model reads */
  private readonly occlusionMapTarget = new THREE.WebGLRenderTarget(1, 1, {
    depthBuffer: false,
    stencilBuffer: false,
  })
  private readonly occlusionSize = new THREE.Vector2()
  private readonly depthScene = new THREE.Scene()

  /** a triangle over the whole target, for the occlusion passes */
  private readonly passGeometry = new THREE.BufferGeometry()
  private readonly passScene = new THREE.Scene()
  private readonly passCamera = new THREE.Camera()
  private readonly passMesh: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>
  private readonly occlusionMaterial: THREE.RawShaderMaterial
  private readonly temporalMaterial: THREE.RawShaderMaterial
  private readonly filterMaterial: THREE.RawShaderMaterial
  /** what every occlusion pass reads of the camera: the tangent of half its field of view, its near and far plane */
  private readonly cameraParams = new THREE.Vector4()

  /** takes the model's shadow on the ground; the only object the extension puts into the engine's scene */
  private readonly ground: THREE.Mesh<THREE.PlaneGeometry, THREE.RawShaderMaterial>
  private groundScene: THREE.Scene | null = null

  /** the uniforms every enhanced material and stand-in shares */
  private readonly shared: Record<string, THREE.IUniform> = {
    [ENH_UNIFORMS.shadowMap]: { value: this.depthTexture },
    // x = 1: nothing is shadowed until the first enhanced frame; y and z are set on every enhanced frame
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
    [ENH_UNIFORMS.aoMap]: { value: this.occlusionMapTarget.texture },
    // 0: the texture is not read until the canvas has its size
    [ENH_UNIFORMS.aoScale]: { value: new THREE.Vector2(0, 0) },
  }

  private readonly sphereCenter = new THREE.Vector3()
  private readonly tmpVector = new THREE.Vector3()
  private readonly tmpSize = new THREE.Vector3()
  private readonly bufferSize = new THREE.Vector2()
  /** half the diagonal of the model's extent over its default clip, in world units */
  private modelRadius = 1
  /** the model's girth, in world units: the square root of the product of the two shortest sides of its extent */
  private modelGirth = 1
  private readonly tmpBox = new THREE.Box3()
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

  /** the occlusion's average over the frames: whether the last frame left one to go on with */
  private hasHistory = false
  /** the history target the last frame wrote */
  private historyIndex = 0
  /** the count of occlusion frames, for the noise that changes from one to the next */
  private occlusionFrame = 0
  /** view-projection of the frame before, and the model root's matrix then: to find a surface's place in it */
  private readonly prevViewProj = new THREE.Matrix4()
  private readonly prevRoot = new THREE.Matrix4()
  private readonly tmpMatrix = new THREE.Matrix4()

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
    // where no part is drawn the normal is one that faces nothing
    this.depthScene.background = new THREE.Color(0.5, 0.5, 0.5)
    this.occlusionMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SCREEN_VS,
      fragmentShader: OCCLUSION_FS,
      uniforms: {
        uEnhDepth: { value: this.surfaceDepthTexture },
        uEnhNormal: { value: this.surfaceTarget.texture },
        uEnhCamera: { value: this.cameraParams },
        uEnhAoParams: { value: new THREE.Vector4() },
        uEnhAoKernel: { value: new THREE.Vector4() },
        uEnhDepthTexel: { value: new THREE.Vector2() },
      },
      depthTest: false,
      depthWrite: false,
    })
    this.temporalMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SCREEN_VS,
      fragmentShader: TEMPORAL_FS,
      uniforms: {
        uEnhSource: { value: this.occlusionTarget.texture },
        uEnhNormal: { value: this.surfaceTarget.texture },
        uEnhHistory: { value: this.historyTargets[0].texture },
        uEnhInvViewProj: { value: new THREE.Matrix4() },
        uEnhPrevViewProj: { value: new THREE.Matrix4() },
        uEnhCamera: { value: this.cameraParams },
        uEnhTemporal: { value: new THREE.Vector4() },
      },
      depthTest: false,
      depthWrite: false,
    })
    this.filterMaterial = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader: SCREEN_VS,
      fragmentShader: FILTER_FS,
      uniforms: {
        uEnhSource: { value: this.historyTargets[0].texture },
        uEnhDepth: { value: this.surfaceDepthTexture },
        uEnhNormal: { value: this.surfaceTarget.texture },
        uEnhCamera: { value: this.cameraParams },
        uEnhFilter: { value: new THREE.Vector4() },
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
    frame.renderer.initRenderTarget(this.occlusionMapTarget)

    const { shadowStrength, occlusion } = this.settings
    this.shared[ENH_UNIFORMS.lightDir].value.copy(frame.lightDir)
    this.shared[ENH_UNIFORMS.shadowParams].value.x = 1 - shadowStrength
    // the narrowest penumbra is a share of a pixel of the page, and the canvas has `pixelRatio` of those
    this.shared[ENH_UNIFORMS.shadowParams].value.z = MIN_PENUMBRA_PIXELS * frame.renderer.getPixelRatio()
    this.measure(frame)
    // the model's own shadow and its shadow on the ground come out of the same map
    if (shadowStrength > 0) this.drawShadowMap(frame)
    this.placeGround(frame)
    if (occlusion > 0) this.drawOcclusion(frame)
    // the frames after a gap have nothing of this model to average with
    else this.hasHistory = false
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.mount(null)
    this.groundScene?.remove(this.ground)
    this.ground.geometry.dispose()
    this.ground.material.dispose()
    for (const target of [
      this.shadowTarget,
      this.surfaceTarget,
      this.occlusionTarget,
      ...this.historyTargets,
      this.occlusionMapTarget,
    ]) {
      target.dispose()
    }
    for (const texture of [this.depthTexture, this.surfaceDepthTexture]) texture.dispose()
    this.passGeometry.dispose()
    this.occlusionMaterial.dispose()
    this.temporalMaterial.dispose()
    this.filterMaterial.dispose()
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
    this.hasHistory = false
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
        part.caster = this.createStandIn(part.mesh, material, casterVs, CASTER_FS, THREE.DoubleSide, this.shadowCamera)
        this.casterScene.add(part.caster)
        // the depth and the normal are the surface's own vertex stage, seen from the camera the main draw uses
        part.depth = this.createStandIn(part.mesh, material, surfaceVs, SURFACE_FS, material.side, null)
        this.depthScene.add(part.depth)
      }
    }
    this.modelShade = shades.length
      ? shades.reduce((sum, shade) => sum + shade, 0) / shades.length
      : DEFAULT_SHADE_RATIO
    this.measureGirth()
  }

  /**
   * The girth of the model's body, in world units: the square root of the product of the two shortest sides of
   * the extent of its opaque parts in the model's own space (their geometry as it was modelled, each placed by
   * its node). The occlusion's neighbourhood is a share of it (`OCCLUSION_RADIUS`).
   */
  private measureGirth(): void {
    const root = this.root
    this.modelGirth = 1
    if (!root) return
    root.updateWorldMatrix(true, false)
    this.tmpMatrix.copy(root.matrixWorld).invert()
    const extent = new THREE.Box3()
    for (const part of this.parts) {
      if (!part.caster) continue
      const { geometry } = part.mesh
      // three keeps the box on the geometry, as its own culling does with the sphere
      if (!geometry.boundingBox) geometry.computeBoundingBox()
      part.mesh.updateWorldMatrix(true, false)
      this.tmpBox.copy(geometry.boundingBox!).applyMatrix4(this.tmpMatrix).applyMatrix4(part.mesh.matrixWorld)
      extent.union(this.tmpBox)
    }
    if (extent.isEmpty()) return
    extent.getSize(this.tmpSize)
    const sides = [this.tmpSize.x, this.tmpSize.y, this.tmpSize.z].sort((a, b) => a - b)
    this.modelGirth = Math.sqrt(sides[0] * sides[1]) || 1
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
   * A mesh that stands in for the part in one of the extension's own passes and draws with `fragmentShader`, a
   * stage that writes depth and at most the normal. It shares the enhanced material's uniforms and calls the
   * viewer's own per-draw upload (`mesh.onBeforeRender`), with `camera` or the one it is drawn with, so it gets
   * the same skinning, object matrix and material values as the surface.
   */
  private createStandIn(
    mesh: UnityMesh,
    enhanced: UnityMaterial,
    vertexShader: string,
    fragmentShader: string,
    side: THREE.Side,
    camera: THREE.Camera | null,
  ): UnityMesh {
    const material = new THREE.RawShaderMaterial({
      glslVersion: THREE.GLSL3,
      vertexShader,
      fragmentShader,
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
   * and its radius in world units. The shadows are sized in that radius.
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
   * Draws the occlusion of the model as the main camera sees it into `uEnhAoMap`:
   *   1. the model's depth and normals (`drawSurfaces`)
   *   2. the occlusion of this frame (`drawOcclusionPass`), at `OCCLUSION_SCALE` of the canvas's resolution
   *   3. averaged with the frames before, each at the surface position it was written for (`accumulateOcclusion`)
   *   4. filtered to the canvas's resolution, into the map the model reads (`filterOcclusion`)
   * A frame with nothing to average with — the first of a model, the first after the occlusion was off or the
   * canvas changed size — looks along every direction at once instead; it is also the only frame of a page that
   * renders on demand.
   */
  private drawOcclusion(frame: ViewerFrameContext): void {
    const { renderer, camera, root } = frame
    camera.updateMatrixWorld()
    // the root may have turned since the pose updated its matrices (auto-rotate)
    root?.updateWorldMatrix(true, false)

    renderer.getDrawingBufferSize(this.bufferSize)
    const width = Math.max(1, Math.floor(this.bufferSize.x * OCCLUSION_SCALE))
    const height = Math.max(1, Math.floor(this.bufferSize.y * OCCLUSION_SCALE))
    if (width !== this.occlusionSize.x || height !== this.occlusionSize.y) {
      this.occlusionSize.set(width, height)
      this.surfaceTarget.setSize(this.bufferSize.x, this.bufferSize.y)
      this.occlusionTarget.setSize(width, height)
      for (const target of this.historyTargets) target.setSize(width, height)
      this.occlusionMapTarget.setSize(this.bufferSize.x, this.bufferSize.y)
      this.hasHistory = false
    }
    // a canvas pixel's place in gl_FragCoord is its place in the occlusion map too: both cover the frame
    this.shared[ENH_UNIFORMS.aoScale].value.set(1 / this.bufferSize.x, 1 / this.bufferSize.y)
    this.occlusionMaterial.uniforms.uEnhDepthTexel.value.set(1 / this.bufferSize.x, 1 / this.bufferSize.y)
    const projection = camera.projectionMatrix.elements
    this.cameraParams.set(1 / projection[0], 1 / projection[5], camera.near, camera.far)

    const fresh = !this.hasHistory
    const target = renderer.getRenderTarget()
    this.drawSurfaces(renderer, camera)
    this.drawOcclusionPass(renderer, camera, height, fresh ? OCCLUSION_FIRST_SLICES : OCCLUSION_SLICES)
    this.accumulateOcclusion(renderer, camera, root, fresh ? 1 : OCCLUSION_BLEND)
    this.filterOcclusion(renderer)
    renderer.setRenderTarget(target)

    // what the next frame finds this one's surface positions by
    this.prevViewProj.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    this.prevRoot.copy(root?.matrixWorld ?? IDENTITY_MATRIX)
    this.hasHistory = true
    this.occlusionFrame = (this.occlusionFrame + 1) % 64
  }

  /** The depth and the normals of the parts as the main draw shows them, from the main camera */
  private drawSurfaces(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void {
    // the viewer hides parts through their group's visibility (optional parts, animation-driven renderers)
    for (const part of this.parts) {
      if (part.depth) part.depth.visible = shownIn(part.mesh)
    }
    renderer.setRenderTarget(this.surfaceTarget)
    renderer.render(this.depthScene, camera)
  }

  /**
   * The occlusion of this frame over the pre-pass, into `occlusionTarget`. The neighbourhood of a point is
   * `OCCLUSION_RADIUS` of the model's girth wide, and no wider on screen than `OCCLUSION_SCREEN_RADIUS` of the
   * buffer's height; its world width is what that widest comes to at the point, so that the falloff from the
   * occluding surface follows what is looked at.
   */
  private drawOcclusionPass(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    height: number,
    slices: number,
  ): void {
    const { uEnhAoParams, uEnhAoKernel } = this.occlusionMaterial.uniforms
    uEnhAoParams.value.set(
      OCCLUSION_RADIUS * this.modelGirth,
      OCCLUSION_SCREEN_RADIUS * height,
      // the focal length in texels of the buffer: a world radius is this many texels per unit of view depth
      0.5 * height * camera.projectionMatrix.elements[5],
      this.occlusionFrame,
    )
    uEnhAoKernel.value.set(slices, OCCLUSION_BIAS_TEXELS, 1 / this.occlusionSize.x, 1 / this.occlusionSize.y)
    this.passMesh.material = this.occlusionMaterial
    renderer.setRenderTarget(this.occlusionTarget)
    renderer.render(this.passScene, this.passCamera)
  }

  /**
   * Averages the frame's occlusion into `historyTargets`, taking `blend` of the frame. The history is looked up
   * where each surface point was in the frame before: through the inverse of the model root's matrix now and
   * through its matrix then, since the viewer turns the model rather than the camera, and through the
   * view-projection of the frame before. With `blend` 1, or after the canvas was resized, the frame stands alone.
   */
  private accumulateOcclusion(
    renderer: THREE.WebGLRenderer,
    camera: THREE.PerspectiveCamera,
    root: THREE.Group | null,
    blend: number,
  ): void {
    const { uEnhInvViewProj, uEnhPrevViewProj, uEnhTemporal, uEnhHistory } = this.temporalMaterial.uniforms
    uEnhInvViewProj.value.multiplyMatrices(camera.matrixWorld, camera.projectionMatrixInverse)
    if (root) {
      uEnhPrevViewProj.value
        .copy(this.prevViewProj)
        .multiply(this.prevRoot)
        .multiply(this.tmpMatrix.copy(root.matrixWorld).invert())
    } else {
      uEnhPrevViewProj.value.copy(this.prevViewProj)
    }
    uEnhTemporal.value.set(1 / this.occlusionSize.x, 1 / this.occlusionSize.y, blend, 0)
    this.historyIndex = 1 - this.historyIndex
    uEnhHistory.value = this.historyTargets[1 - this.historyIndex].texture
    this.passMesh.material = this.temporalMaterial
    renderer.setRenderTarget(this.historyTargets[this.historyIndex])
    renderer.render(this.passScene, this.passCamera)
  }

  /** Brings the averaged occlusion to the canvas's resolution: the map the model's shaders read */
  private filterOcclusion(renderer: THREE.WebGLRenderer): void {
    const { uEnhSource, uEnhFilter } = this.filterMaterial.uniforms
    uEnhSource.value = this.historyTargets[this.historyIndex].texture
    uEnhFilter.value.set(1 / this.occlusionSize.x, 1 / this.occlusionSize.y, OCCLUSION_FILTER_WEIGHT, 0)
    this.passMesh.material = this.filterMaterial
    renderer.setRenderTarget(this.occlusionMapTarget)
    renderer.render(this.passScene, this.passCamera)
  }
}
