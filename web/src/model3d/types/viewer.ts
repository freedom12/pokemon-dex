// ─── 查看器公共面：页面与引擎之间传的东西
//
// 取景提示、光照、设置与状态、加载回来的模型信息。这些是"给页面看"的形状，和解码产物分开放：
// 解码层不该依赖它们。

import type * as THREE from 'three'
import type { AnimationItemInfo, BuildProblem, ExpressionChannelInfo } from './model'

export interface LightingSettings {
  /** Direction toward the light, in degrees: 0° azimuth is +Z (model front), 90° is +X; elevation is above the horizon. The game's viewer light is 30° / 50° */
  azimuth: number
  elevation: number
  /** Weight of the toon shadow in the game's shader (`_GlobalLightCoefficient`): 0 leaves the flat base colour, 1 gives unlit faces the full shadow tint. Not a brightness */
  coefficient: number
  /** The game's `_GlobalAntiGlare` (it sets 1): scales the rim / sphere highlight layer, and MT/Bump's top light, by `1 − glare × min(luminance, 1)`, so already bright pixels gain no extra highlight */
  antiGlare: number
  color: string
  followCamera: boolean
}

/** Per-model default camera hints from the game's pokemonModel.json; null when the entry has no master-data row */
export interface ModelViewParams {
  /** Height of the look-at point above the model origin (viewCenterYFix) */
  centerY?: number
  /** Camera elevation limits from the horizon (viewAngleMin / viewAngleMax) */
  angleMin: number
  angleMax: number
  /** The model's scale in the game's viewer, scale1/100 * scaleView/100. With it the camera takes the game's
   *  fixed view instead of fitting the bounds (see renderer/homeViewerFraming) */
  scale?: number
}

/**
 * How the default camera sizes a model (`ModelViewerEngine.setScaleMode`):
 * - `original`: one fixed view for every model, the model at its own size. The models are authored in metres (a
 *   0.6 m Charmander is 0.59 units tall), so their relative sizes are the real ones and a large one may overrun the view
 * - `fit`: the game's model viewer, which scales the model by its master data and never measures it
 * - `auto`: the model's extent over its whole default clip, as large as the view holds
 */
export type ModelScaleMode = 'original' | 'fit' | 'auto'

/** A standard view: the camera in front of the model, at its left side, or above it */
export type ModelViewPreset = 'front' | 'side' | 'top'

/** The default view or one of the standard views */
export type ModelViewKey = ModelViewPreset | 'default'

/**
 * 游戏的地面切割怎么处理：`MT/GroundEffect1st` 在原点空间里弃掉模型原点以下的片元（超级耿鬼的待机动作会扎进
 * 地面半米）。游戏本体里那个矩阵从未被写入、恒为零，切割在游戏里其实是死代码；视图默认按原意裁到模型自己的
 * 地面。`origin` 是查看器的重建，`off` 与出货版本一致，但会连带让地面遮罩整只变洋红。
 * 见 docs/renderer.md#ground-cut-policy。
 */
export type GroundCutPolicy = 'origin' | 'off'

/** 增强渲染的开关与强度。缺省值在 `enhance/enhancedRender.ts`（`DEFAULT_ENHANCED_RENDER_SETTINGS`） */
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
  /** 遮蔽强度 0–1：褶皱和部件相接处的环境光遮蔽，0 为不显示 */
  occlusion: number
  /**
   * 镜面环境反射强度 0–1：材质自带的球面环境图（`_SphereMapTex`）在掠射角上的反射，材质没有时用查看器
   * 自己的天空/地面；取代了原来单独的边缘光
   */
  environmentReflection: number
  /**
   * 环境漫反射强度 0–1：半球天空/地面照到表面上的漫反射光，按材质颜色图的 albedo 着色并乘环境光遮蔽；
   * 阴影里也能看到环境的散射光，0 为不显示
   */
  environmentDiffuse: number
}

/**
 * 查看器的设置：页面持有，整份推给引擎（`ModelViewerEngine.apply`）。
 * 每个字段都是"想要的样子"，引擎自己判断要不要真的动手（幂等），所以页面可以每次变化都全量推一遍。
 */
export interface ViewerSettings {
  playing: boolean
  speed: number
  /** 正在播的动作，`-1` 是绑定姿势 */
  clipIndex: number
  looping: boolean
  autoRotate: boolean
  showGrid: boolean
  showSkeleton: boolean
  scaleMode: ModelScaleMode
  /** 显示模型的哪一组可选部件（霜奶仙的糖饰） */
  visibilityGroup: number
  /** 光照：只写要改的那几项，其余保持引擎当前的值 */
  lighting: Partial<LightingSettings>
  enhanced: EnhancedRenderSettings
}

export type ViewerStatus = 'idle' | 'loading' | 'ready' | 'error'

/** 引擎此刻的状态：设置的实际值 + 加载状态 + 它自己算出来的视角 */
export interface ViewerState extends Omit<ViewerSettings, 'lighting'> {
  /** 当前生效的完整光照设置 */
  lighting: LightingSettings
  status: ViewerStatus
  /** `status` 为 `error` 时的说明 */
  error: string | null
  /**
   * 相机在哪个标准视角上：默认视角或三个预置；转过之后、自动旋转时是 null。
   * 平滑转到某个视角的过程里给的是目的地，所以高亮不会在动画中间闪掉
   */
  viewKey: ModelViewKey | null
  /** 正在显示的模型；没有时为 null */
  model: LoadedModelInfo | null
}

export interface ViewerEngineOptions {
  /** 远程资源根地址，默认来自 config.ts */
  baseUrl?: string
  /** 背景颜色（十六进制 CSS 字符串），默认与深海主题背景融合 */
  backgroundColor?: string
  /** 是否显示地面参考网格 */
  showGrid?: boolean
  /** 默认相机相对注视点的方向（模型空间，+Z 为正面），缺省为略带俯角的 3/4 视角 */
  viewDirection?: [number, number, number]
  /** 默认相机如何给模型取景，缺省为 fit（原游戏查看器的取景） */
  scaleMode?: ModelScaleMode
  /**
   * 地面切怎么喂，缺省为 `origin`（见 `GroundCutPolicy`）。它同时决定量包围盒时要不要把原点以下当作看不见：
   * 切掉的部分不该撑大取景范围，`off` 时那些部分会真的画出来，就要算进去。
   */
  groundCut?: GroundCutPolicy
  /** 是否自动旋转 */
  autoRotate?: boolean
  /** 初始光照参数 */
  lighting?: Partial<LightingSettings>
  /** 错误回调 */
  onError?: (error: Error) => void
  /**
   * 增强渲染的设置。给了就由引擎自己构造、配置和释放那个扩展（页面不必再持有它），
   * 之后用 `setEnhanced` / `apply({ enhanced })` 改。
   */
  enhanced?: Partial<EnhancedRenderSettings>
  /** 渲染扩展（如别的叠加层）；引擎负责在 `dispose` 里释放它。给了它就忽略 `enhanced` */
  extension?: ViewerExtension
}

/** 引擎每帧交给渲染扩展的画面。对象都是引擎自己的，扩展只读；每帧是同一个实例 */
export interface ViewerFrameContext {
  renderer: THREE.WebGLRenderer
  scene: THREE.Scene
  camera: THREE.PerspectiveCamera
  /** 当前模型的根节点；没有模型时为 null。一个场景里有很多模型时（队伍）是它们共同的父节点 */
  root: THREE.Group | null
  /**
   * `root` 里可画的东西变过几次：模型挂上、放掉、换一只都加一。扩展据此决定要不要重新收集部件，
   * 不必每帧遍历，也不会被"数量没变"骗过去
   */
  stageVersion: number
  /** 模型在默认动作全程的包围盒（根节点空间）；没有模型时为空包围盒。多模型时是它们的并集 */
  bounds: THREE.Box3
  /** 指向光源的方向（世界空间），即模型着色器计算光照用的那一个 */
  lightDir: THREE.Vector3
  /**
   * 模型脚下的落地点（世界空间）：引擎在这里放网格线、地面阴影，并挡住地面以下的部分（不画颜色、只写深度的
   * 那块平面在它下面一点点）；没有模型时为原点
   */
  ground: THREE.Vector3
}

/**
 * 引擎渲染之上的可选叠加层（增强渲染）。引擎每帧在姿势、相机、光照都更新完之后、正式绘制之前调用
 * `beforeFrame`；扩展可以在自己的渲染目标里画自己的通道，也可以给模型网格换材质，除此之外引擎的
 * 渲染不变。没有扩展时，引擎的行为与加入这个接口之前完全相同。
 */
export interface ViewerExtension {
  beforeFrame(frame: ViewerFrameContext): void
  /** 引擎释放自己时调用：扩展的渲染目标、材质、贴图在这里释放 */
  dispose?(): void
}

/** 模型的一条坐标轴在相机里朝哪：x 向右、y 向上、depth 朝向相机，各在 -1..1 */
export interface ViewAxis {
  /** 这个方向对应的标准视角 */
  key: ModelViewPreset
  x: number
  y: number
  depth: number
}

export interface LoadedModelInfo {
  name: string
  tris: number
  meshCount: number
  materialCount: number
  loadTimeMs: number
  animations: AnimationItemInfo[]
  defaultClipIndex: number
  expressions: ExpressionChannelInfo[]
  textures: ModelTextureInfo[]
  /**
   * The UV layout of every submesh whose material samples texture `index` of `textures`, where the shader samples
   * it: the mesh UV set the shader picks, under the transform that shader applies to the slot, with the uniform
   * values as of the last frame, and not wrapped into 0..1. Four numbers per edge: u and v of both ends. Read
   * again on each call, but the same array comes back until a UV input moves (a driver scrolling a texture), so
   * it can be polled every frame. Null when no shader samples the texture by mesh UVs.
   */
  meshUvEdges: (file: string) => Float32Array | null
  /** 解码时跳过的部分（贴图解不开、动作读不出来、pass 找不到变体）：正常模型为空 */
  problems: BuildProblem[]
  /** 这个模型用到的材质（按 `ModelData.materials` 的顺序） */
  materials: ModelMaterialSummary[]
  /** 这个模型的部位（`ModelData.meshes`：每个渲染器/网格一个部位） */
  parts: ModelPartSummary[]
  /** 节点树（含骨骼、网格挂载点与游戏留的驱动/显隐空节点） */
  nodes: ModelNodeInfo[]
  /** 每个蒙皮网格的骨骼；没有蒙皮时为空 */
  skins: ModelSkinInfo[]
  /** 模型里的全部动作（比 `animations` 多表情看表片段与层内片段），带事件与它会动的驱动节点 */
  clips: ModelClipInfo[]
  /** Animator 图层：权重、默认状态、状态表 */
  layers: ModelLayerInfo[]
}

/** 材质的一个贴图槽：`_MainTex`、`_LightMap` 之类 */
export interface ModelMaterialTextureSlot {
  slot: string
  /** 贴图在 `LoadedModelInfo.textures` 里的位置；贴图解不开时为 -1 */
  textureIndex: number
  /** Unity 的贴图文件名，`textureIndex` 为 -1 时也知道本该是哪张 */
  file: string | null
  st: [number, number, number, number]
}

/** 材质的一个 pass 的渲染状态（数字沿用 Unity 的枚举值） */
export interface ModelMaterialPassInfo {
  shader: string
  lightMode: string
  cull: number
  zWrite: number
  zTest: number
  src: number
  dst: number
  srcA: number
  dstA: number
  queue: number
}

/** 一个浮点属性在实际渲染里的去向 */
export type ModelFloatUsage = 'shader' | 'state' | 'unused'

export interface ModelMaterialSummary {
  /** `ModelData.materials` 里的位置 */
  index: number
  name: string
  shaderName: string | null
  keywords: string[]
  queue: number
  colors: Record<string, [number, number, number, number]>
  floats: Record<string, number>
  /** `floats` 里每一项的去向：着色器真的采样 / 只用于渲染状态 / 没用到 */
  floatUsage: Record<string, ModelFloatUsage>
  textures: ModelMaterialTextureSlot[]
  passes: ModelMaterialPassInfo[]
  /** 哪些部位/槽位用到了它 */
  usedBy: ModelMaterialUse[]
}

export interface ModelMaterialUse {
  part: number
  partName: string
  slot: number
}

export interface ModelPartSlot {
  /** 渲染器材质数组里的槽位 */
  slot: number
  /** 用的是哪个材质（`ModelData.materials` 里的位置） */
  material: number
  tris: number
}

/** 部位：一个网格/渲染器（`ModelData.meshes` 的一项） */
export interface ModelPartSummary {
  /** `ModelData.meshes` 里的位置 */
  index: number
  name: string
  /** 网格挂在哪个节点上（骨骼/预制体节点名） */
  nodeName: string
  vertices: number
  tris: number
  enabled: boolean
  /** `visibilityGroups` 里包含它的第一组；没有就是 -1 */
  group: number
  slots: ModelPartSlot[]
  /** 绑在这个部位槽位上的 ShaderProperty（材质动画的驱动） */
  drivers: ModelPartDriver[]
}

export interface ModelPartDriver {
  slot: number
  property: string
  propertyType: number
}

/** 节点在模型里扮演的角色（一个节点可能同时是几种） */
export type ModelNodeRole = 'mesh' | 'bone' | 'uv' | 'vis' | 'origin' | 'cluster'

/** 节点树里的一项：骨骼、网格的挂载点、游戏留的驱动/显隐空节点都在里面 */
export interface ModelNodeInfo {
  /** `ModelData.nodes` 里的位置 */
  index: number
  name: string
  /** 父节点；根节点是 -1 */
  parent: number
  /** 在树里的层级，根节点是 0 */
  depth: number
  /** 本地位置与缩放（模型单位）；旋转没进摘要 */
  pos: [number, number, number]
  scl: [number, number, number]
  /** 资产里这个节点是启用的 */
  active: boolean
  roles: ModelNodeRole[]
}

/** 一个动作里的脚本事件（Unity 的 AnimationEvent） */
export interface ModelClipEventInfo {
  /** 触发时刻，秒 */
  time: number
  /** 调用的函数名（AK_* 是游戏里动作通知的入口） */
  fn: string
  data: string
  /** 整数参数（很多事件用 1 表示"开"） */
  int?: number
}

/** 一个动作会动的辅助节点：ShaderProperty 的 UV 驱动，或者控制显隐的 CusAnimVis 节点 */
export interface ModelClipDriverInfo {
  node: number
  name: string
  role: 'uv' | 'vis'
}

/** 模型文件里的一个动作（含表情看表片段与层内片段；查看器下拉只用其中 playable 的那些） */
export interface ModelClipInfo {
  /** `ModelData.animations` 里的位置 */
  index: number
  /** 状态名（短名，如 ba10_waitA01） */
  state: string
  /** 资源里的动作名 */
  name: string
  duration: number
  frames: number
  loop: boolean
  trackCount: number
  /** 查看器的动作下拉里能不能选它：基础层与独立动作可以，表情看表片段与层内片段不行 */
  playable: boolean
  events: ModelClipEventInfo[]
  drivers: ModelClipDriverInfo[]
}

/** 图层里的一个状态：名字与它指向的动作 */
export interface ModelLayerStateInfo {
  name: string
  clip: number
  /** 是不是这个图层的默认状态 */
  default: boolean
}

/** Animator 的一个图层：权重、默认状态、状态表 */
export interface ModelLayerInfo {
  index: number
  name: string
  weight: number
  default: string | null
  /** 是不是游戏用 AK_PartsSkel01 切换权重的那个 loop 层 */
  loop: boolean
  states: ModelLayerStateInfo[]
}

/** 一个蒙皮网格的骨骼 */
export interface ModelSkinInfo {
  /** `ModelData.meshes` 里的位置 */
  mesh: number
  meshName: string
  /** 根骨骼的节点下标；没有根骨骼时是 -1 */
  rootBoneIndex: number
  rootBone: string
  bones: number
  vertices: number
}

/** A texture of a loaded model, as uploaded to the GPU */
export interface ModelTextureInfo {
  name: string
  /** the Unity texture file (`m_Name` of the Texture2D), the key the materials' slots use */
  file: string
  width: number
  height: number
  srgb: boolean
  /** Unity TextureWrapMode per axis: 0 repeat, 1 clamp, 2 mirror, 3 mirror once */
  wrapU: number
  wrapV: number
  /** `material:slot` pairs that sample it */
  usedBy: string[]
  /** RGBA pixels, bottom row first */
  rgba: Uint8Array
}
