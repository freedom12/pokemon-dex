// ─── 增强渲染：自阴影、物理高光、镜面环境反射、地面阴影、环境光遮蔽 ──────────────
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
// 受光材质都投射。游戏的高光保留不变，叠加上去的物理高光是同色的（见 enhancedShader.ts）。地面、镜面环境
// 反射和遮蔽在游戏的着色器里都没有对应物，都是查看器自己加的。

import * as THREE from 'three'
import type { MaterialUserData } from '../renderer/materialFactory'
import { drawPartOf, type DrawPart } from '../renderer/drawPart'
import type { EnhancedRenderSettings, ViewerExtension, ViewerFrameContext } from '../types/viewer'
import { CASTER_FS, ENH_UNIFORMS, patchEnhancedShaders } from './enhancedShader'
import { GROUND_REACH, GroundShadow, luminanceOf } from './groundShadow'
import { FILTER_FS, OCCLUSION_FS, OCCLUSION_MAX_SLICES, SCREEN_VS, SURFACE_FS, TEMPORAL_FS } from './passShaders'
import { ShadowMap } from './shadowMap'

// 设置的类型在 types.ts（它是查看器公共面的一部分），这里再导出一份省得到处换 import
export type { EnhancedRenderSettings }

type UnityMaterial = THREE.RawShaderMaterial
type UnityMesh = THREE.Mesh<THREE.BufferGeometry, UnityMaterial>

/** How far the shadow camera's square reaches beyond the sphere around the model */
const FRUSTUM_MARGIN = 1.1
/** From this render queue on a material is transparent and does not cast (Unity's AlphaTest queue) */
const TRANSPARENT_QUEUE = 2450
/**
 * What the highlight slider's 1 means, as a multiple of the material's highlight scale. 1 is the strongest that
 * did not look coated in the side-by-side renders of 2026-12-09.
 */
const SPECULAR_GAIN = 4
/** The environment a material without a sphere map reflects, linear. There is no environment map: a sky above the horizon, the dark below it */
const ENV_SKY = /* @__PURE__ */ new THREE.Color(0.55, 0.66, 0.88)
const ENV_GROUND = /* @__PURE__ */ new THREE.Color(0.05, 0.06, 0.09)
/**
 * The shade colour of the game's materials as a share of their lit colour, in luminance, for a model whose
 * materials do not say (shadeRatioOf). Over the 1329 catalog models that have materials named after them, the
 * median of the materials' mean is 0.63 (scanned on 2026-12-09, base layer, in linear light).
 */
const DEFAULT_SHADE_RATIO = 0.63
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
  // the user's choice of 2026-12-10
  occlusion: 0.5,
  // the strength of the environment reflection that replaced the rim light
  environmentReflection: 0.3,
  // the environment's diffuse light, tinted by each material's colour map; off by default
  environmentDiffuse: 0.05,
}
/** Keeps the enhanced programs apart from the original ones in three's program cache */
const PROGRAM_CACHE_KEY = 'pokedex-enhanced'
/** The model root's matrix while there is no model */
const IDENTITY_MATRIX = /* @__PURE__ */ new THREE.Matrix4()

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

interface EnhancedPart {
  /** the part's draw protocol: its mesh, and what it uploads before a pass draws it */
  draw: DrawPart
  original: UnityMaterial
  /** null for a shader the patch does not hook into: the part keeps its original material */
  enhanced: UnityMaterial | null
  /** draws the part's depth into the shadow map; null for transparent parts and unpatched shaders */
  caster: UnityMesh | null
  /** draws the part's depth and normal from the main camera, for the occlusion; null where the caster is */
  depth: UnityMesh | null
}

export class EnhancedRender implements ViewerExtension {
  private readonly settings: Required<EnhancedRenderSettings> = {
    ...DEFAULT_ENHANCED_RENDER_SETTINGS,
  }

  /** 阴影贴图：投射体沿光源画一遍深度（见 shadowMap.ts） */
  private readonly shadow = new ShadowMap()
  /** 地面阴影：铺在落地点上、把阴影乘到背景上的那块平面（见 groundShadow.ts） */
  private readonly groundShadow = new GroundShadow(this.shadow)
  /** 投射体都挂在这个场景里，交给 shadow 去画 */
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

  /** world → view, for the environment reflection's matcap lookup; updated every frame */
  private readonly envView = new THREE.Matrix4()

  /** the uniforms every enhanced material and stand-in shares */
  private readonly shared: Record<string, THREE.IUniform> = {
    // 阴影贴图和光源方向由 shadowMap 自己管，这里接进同一份对象
    ...this.shadow.samplers,
    [ENH_UNIFORMS.specular]: {
      value: DEFAULT_ENHANCED_RENDER_SETTINGS.specularStrength * SPECULAR_GAIN,
    },
    [ENH_UNIFORMS.envReflection]: { value: DEFAULT_ENHANCED_RENDER_SETTINGS.environmentReflection },
    [ENH_UNIFORMS.envDiffuse]: { value: DEFAULT_ENHANCED_RENDER_SETTINGS.environmentDiffuse },
    [ENH_UNIFORMS.view]: { value: this.envView },
    [ENH_UNIFORMS.envSky]: { value: ENV_SKY },
    [ENH_UNIFORMS.envGround]: { value: ENV_GROUND },
    [ENH_UNIFORMS.occlusion]: { value: DEFAULT_ENHANCED_RENDER_SETTINGS.occlusion },
    [ENH_UNIFORMS.aoMap]: { value: this.occlusionMapTarget.texture },
    // 0: the texture is not read until the canvas has its size
    [ENH_UNIFORMS.aoScale]: { value: new THREE.Vector2(0, 0) },
  }

  private readonly sphereCenter = new THREE.Vector3()
  private readonly tmpSize = new THREE.Vector3()
  private readonly bufferSize = new THREE.Vector2()
  /** half the diagonal of the model's extent over its default clip, in world units */
  private modelRadius = 1
  /** the model's girth, in world units: the square root of the product of the two shortest sides of its extent */
  private modelGirth = 1
  private readonly tmpBox = new THREE.Box3()
  /** the shade colour of the model's materials as a share of their lit colour, in luminance */
  private modelShade = DEFAULT_SHADE_RATIO

  private parts: EnhancedPart[] = []
  /** 这些部件是从哪个根节点、哪一版舞台收集来的（见 `ViewerFrameContext.stageVersion`） */
  private stageRoot: THREE.Group | null = null
  private stageVersion = -1
  /** whether the current model has its enhanced materials and stand-ins (built on the first enhanced frame) */
  private built = false
  /** whether the parts draw with their enhanced materials now */
  private active = false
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
  }

  /** 现在的设置（一份拷贝：调用方改它不该影响正在画的东西） */
  getSettings(): EnhancedRenderSettings {
    return { ...this.settings }
  }

  configure(patch: Partial<EnhancedRenderSettings>): void {
    Object.assign(this.settings, patch)
    const strengths = [
      'shadowStrength',
      'specularStrength',
      'environmentReflection',
      'environmentDiffuse',
      'occlusion',
    ] as const
    for (const key of strengths) this.settings[key] = Math.min(Math.max(this.settings[key], 0), 1)
    this.shared[ENH_UNIFORMS.specular].value = this.settings.specularStrength * SPECULAR_GAIN
    this.shared[ENH_UNIFORMS.envReflection].value = this.settings.environmentReflection
    this.shared[ENH_UNIFORMS.envDiffuse].value = this.settings.environmentDiffuse
    this.shared[ENH_UNIFORMS.occlusion].value = this.settings.occlusion
  }

  beforeFrame(frame: ViewerFrameContext): void {
    if (this.disposed) return

    // 舞台换了（根节点换了，或者里面的模型增删/替换）：重新收一遍部件
    if (frame.root !== this.stageRoot || frame.stageVersion !== this.stageVersion) {
      this.stageRoot = frame.root
      this.stageVersion = frame.stageVersion
      this.mount(frame.root)
    }
    if (this.active !== this.settings.enabled) {
      if (this.settings.enabled && !this.built) {
        this.build()
        this.built = true
      }
      for (const part of this.parts) {
        part.draw.object.material = this.settings.enabled && part.enhanced ? part.enhanced : part.original
      }
      this.active = this.settings.enabled
      if (!this.active) this.groundShadow.visible = false
    }
    if (!this.active) return

    // the environment reflection looks the material's sphere map up by the view-space normal: this frame's world → view
    frame.camera.updateWorldMatrix(true, false)
    this.envView.copy(frame.camera.matrixWorld).invert()

    // the enhanced shaders hold these textures in samplers whether or not they are drawn into this frame: until
    // a render target is set up its sampler would sit on an ordinary texture, and for a comparison sampler
    // (the shadow map) WebGL rejects every draw, e.g. on a page that starts with the shadow strength at 0
    this.shadow.init(frame.renderer)
    frame.renderer.initRenderTarget(this.occlusionMapTarget)

    const { shadowStrength, occlusion } = this.settings
    this.shadow.setLightDir(frame.lightDir)
    this.measure(frame)
    // the model's own shadow and its shadow on the ground come out of the same map
    if (shadowStrength > 0) this.drawShadowMap(frame)
    this.groundShadow.attachTo(frame.scene)
    this.groundShadow.update({
      renderer: frame.renderer,
      camera: frame.camera,
      origin: frame.ground,
      reach: this.modelRadius * GROUND_REACH,
      strength: shadowStrength,
      shade: this.modelShade,
    })
    if (occlusion > 0) this.drawOcclusion(frame)
    // the frames after a gap have nothing of this model to average with
    else this.hasHistory = false
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.mount(null)
    this.groundShadow.dispose()
    this.shadow.dispose()
    for (const target of [this.surfaceTarget, this.occlusionTarget, ...this.historyTargets, this.occlusionMapTarget]) {
      target.dispose()
    }
    this.surfaceDepthTexture.dispose()
    this.passGeometry.dispose()
    this.occlusionMaterial.dispose()
    this.temporalMaterial.dispose()
    this.filterMaterial.dispose()
  }

  // ─── model ──────────────────────────────────────────────────────────────────

  private mount(root: THREE.Group | null): void {
    for (const part of this.parts) {
      part.enhanced?.dispose()
      if (part.caster) (part.caster.material as UnityMaterial).dispose()
      if (part.depth) (part.depth.material as UnityMaterial).dispose()
    }
    this.casterScene.clear()
    this.depthScene.clear()
    this.parts = []
    this.built = false
    this.active = false
    this.hasHistory = false
    this.groundShadow.visible = false
    if (!root) return
    root.traverse((object) => {
      const mesh = object as UnityMesh
      if (!mesh.isMesh || !mesh.material?.isRawShaderMaterial) return
      // 只收模型网格：它们的绘制协议挂在 userData.part 上（drawPart.ts）
      const draw = drawPartOf(mesh)
      if (draw) this.parts.push({ draw, original: mesh.material, enhanced: null, caster: null, depth: null })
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
        part.caster = this.createStandIn(part.draw, material, casterVs, CASTER_FS, THREE.DoubleSide, null)
        this.casterScene.add(part.caster)
        // the depth and the normal are the surface's own vertex stage, seen from the camera the main draw uses
        part.depth = this.createStandIn(part.draw, material, surfaceVs, SURFACE_FS, material.side, null)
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
    const root = this.stageRoot
    this.modelGirth = 1
    if (!root) return
    root.updateWorldMatrix(true, false)
    this.tmpMatrix.copy(root.matrixWorld).invert()
    const extent = new THREE.Box3()
    for (const part of this.parts) {
      if (!part.caster) continue
      const { object } = part.draw
      const { geometry } = object
      // three keeps the box on the geometry, as its own culling does with the sphere
      if (!geometry.boundingBox) geometry.computeBoundingBox()
      object.updateWorldMatrix(true, false)
      this.tmpBox.copy(geometry.boundingBox!).applyMatrix4(this.tmpMatrix).applyMatrix4(object.matrixWorld)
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
    // the sphere map is only sampled where the material binds a real one: the slot otherwise holds a 1×1 default
    const sphereMap = original.uniforms._SphereMapTex?.value as THREE.Texture | undefined
    const sphereWidth = (sphereMap?.image as { width?: number } | null | undefined)?.width ?? 0
    material.uniforms[ENH_UNIFORMS.hasSphereMap] = { value: sphereWidth > 1 ? 1 : 0 }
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
   * part's draw protocol (`part.upload`), with `camera` or the one it is drawn with, so it gets the same skinning,
   * object matrix and material values as the surface.
   */
  private createStandIn(
    draw: DrawPart,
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
    const standIn = new THREE.Mesh(draw.geometry, material) as UnityMesh
    standIn.frustumCulled = false
    standIn.onBeforeRender = (renderer, _scene, drawnWith) => {
      draw.upload(renderer, camera ?? drawnWith)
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
    // the viewer hides parts through their group's visibility (optional parts, animation-driven renderers)
    for (const part of this.parts) {
      if (part.caster) part.caster.visible = part.draw.shown()
    }
    this.shadow.update({
      renderer: frame.renderer,
      casters: this.casterScene,
      center: this.sphereCenter,
      radius: this.modelRadius,
      lightDir: frame.lightDir,
      strength: this.settings.shadowStrength,
      pixelRatio: frame.renderer.getPixelRatio(),
    })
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
      if (part.depth) part.depth.visible = part.draw.shown()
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
