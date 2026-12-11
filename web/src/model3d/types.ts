// ─── 3D 模型引擎核心类型定义 ────────────────────────────────────────────────

import type * as THREE from 'three'

export interface CatalogModelEntry {
  name: string
  group: string
  path: string
  deps: string[]
}

export interface ModelCatalog {
  version: number
  shaders: string
  names?: Record<string, string>
  models: CatalogModelEntry[]
}

// ─── Unity 资产解析中间类型 ─────────────────────────────────────────────────

export interface UnityBundleNode {
  off: number
  size: number
  f: number
  path: string
}

export interface UnityBundle {
  files: Record<string, Uint8Array>
  nodes: UnityBundleNode[]
}

export interface TypeTreeNode {
  version: number
  level: number
  flags: number
  typeOff: number
  nameOff: number
  size: number
  index: number
  meta: number
  type: string
  name: string
  children: TypeTreeNode[]
}

export interface SerializedTypeInfo {
  classID: number
  scriptTypeIndex: number
  nodes?: TypeTreeNode
}

export interface UnityPPtr {
  m_FileID?: number
  m_PathID?: bigint | number
}

// ─── Shader 数据结构 ────────────────────────────────────────────────────────

export interface ShaderPropDef {
  type: number
  value: [number, number, number, number]
  tex: string | null
}

/**
 * 一个着色器变体的缓存键，由 `ShaderLib.variant()` 造（形如 `MT_Standard1st_0.json`）。
 * 带上品牌类型只为一件事：它是"变体的键"，不是着色器名，别和 `shaderName` 混用。
 */
export type ShaderVariantKey = string & { readonly __brand: 'ShaderVariantKey' }

export interface ShaderVariantData {
  shader: string
  blob: number
  vs: string
  fs: string
  uniforms: string[]
  props: Record<string, ShaderPropDef>
}

export interface UniformTypeInfo {
  type: string
  array: boolean
}

export interface PreparedShader extends ShaderVariantData {
  types: Record<string, UniformTypeInfo>
}

// ─── Model Builder 输出数据结构 ─────────────────────────────────────────────

export type BufferRef = [offset: number, byteLength: number]
export type AttributeRef = [itemSize: number, offset: number, byteLength: number]

export interface DecodedTextureBuffer {
  rgba: Uint8Array
  w: number
  h: number
}

export interface TextureInfo {
  file: string
  name: string
  w: number
  h: number
  wrapU: number
  wrapV: number
  filter: number
  srgb: boolean
}

export interface MaterialTexSlot {
  tex: TextureInfo | null
  st: [number, number, number, number]
}

export interface StencilStateData {
  comp: number
  pass: number
  fail: number
  zFail: number
  ref: number
  readMask: number
  writeMask: number
}

export interface MaterialPassData {
  /** 这个 pass 用的着色器变体（见 `ShaderVariantKey`） */
  shader: ShaderVariantKey
  lightMode: string
  cull: number
  zWrite: number
  zTest: number
  src: number
  dst: number
  srcA: number
  dstA: number
  blendOp: number
  colMask: number
  stencil: StencilStateData | null
  queue: number
  offsetFactor: number
  offsetUnits: number
}

export interface MaterialData {
  name: string
  shaderName: string | null
  keywords: string[]
  queue: number
  floats: Record<string, number>
  colors: Record<string, [number, number, number, number]>
  textures: Record<string, MaterialTexSlot>
  passes: MaterialPassData[]
}

export interface ModelNodeData {
  name: string
  parent: number
  pos: [number, number, number]
  rot: [number, number, number, number]
  scl: [number, number, number]
  active: boolean
}

export interface SubmeshData {
  index: BufferRef
  indexType: 'u16' | 'u32'
  count: number
  material: number
  slot: number
}

export interface SkinData {
  bones: number[]
  boneInverses: number[][]
}

export interface MeshData {
  name: string
  node: number
  enabled: boolean
  vertexCount: number
  attributes: Record<string, AttributeRef>
  submeshes: SubmeshData[]
  skin: SkinData | null
  rootBone: number
  sortCenter: [number, number, number]
}

/** MitakePrefabEntity.ShaderProperty.PropertyType, as serialised in the model bundles */
export const ShaderPropertyType = {
  Float: 0,
  UV: 1,
  ColorUV: 2,
  LayerUV: 3,
  OverrideScaleColorUV: 4,
  SeparateColorUV: 5,
  GroundEffectMaskUV: 6,
  DisplacementUV: 7,
  MaskU: 8,
  NegateFloat: 256,
  BillboardScale: 257,
} as const

/** One ShaderProperty bound to a renderer material slot (MaterialModifier.properties × binders) */
export interface ShaderPropertyDriver {
  mesh: number
  /** index into the renderer's materials, which is also the submesh it draws */
  slot: number
  property: string
  propertyType: number
  /** textureTransform */
  node: number
  /** overrideTextureTransform, or -1 */
  overrideNode: number
  uvScale: [number, number]
}

export interface VisDriverData {
  mesh: number
  node: number
}

export interface AnimatorLayerStateData {
  name: string
  clip: number
}

export interface AnimatorLayerData {
  name: string
  index: number
  weight: number
  states: AnimatorLayerStateData[]
  default: string | null
}

export interface AnimationTrackData {
  node: number
  pos?: BufferRef
  rot?: BufferRef
  scl?: BufferRef
}

export interface AnimationEventData {
  time: number
  fn: string
  data: string
  /** intParameter: the value the clip passes to the game's event handler */
  int?: number
}

export interface AnimationData {
  name: string
  state: string
  duration: number
  frames: number
  loop: boolean
  tracks: AnimationTrackData[]
  events: AnimationEventData[]
}

export interface ModelData {
  version: number
  name: string
  group: string
  nodes: ModelNodeData[]
  meshes: MeshData[]
  materials: MaterialData[]
  animations: AnimationData[]
  layers: AnimatorLayerData[]
  shaderDrivers: ShaderPropertyDriver[]
  visDrivers: VisDriverData[]
  /** renderer (mesh) indices per visibility group, in the game's order */
  visibilityGroups: number[][]
  /** The animator layer whose weight the clips switch with AK_PartsSkel01 events (MitakePrefabEntity._loopLayerIndex); -1 when the model has none */
  loopLayerIndex: number
  originNode: number
  clusters: TransparentClusterData[]
  tris: number
}

/** One TransparentCluster of MitakePrefabEntity: RenderPriorityController draws the clusters far to near by node,
 *  the renderers of each in array order (see renderer/renderPriority) */
export interface TransparentClusterData {
  node: number
  renderers: number[]
}

/**
 * 解码过程中能跳过、但值得让人知道的问题：某张贴图解不开（它会变成一张兜底贴图）、某个动作读不出来
 * （它不在动作表里）、某个材质的 pass 找不到着色器变体（这个 pass 不画）。
 */
export interface BuildProblem {
  kind: 'texture' | 'clip' | 'monoBehaviour' | 'shader'
  /** 出问题的对象的名字：贴图名、动作名、材质名 */
  subject: string
  message: string
}

export interface BuiltModel {
  model: ModelData
  bin: ArrayBuffer
  textures: Map<string, DecodedTextureBuffer>
  /** 只含这个模型用到的变体：跨线程交给别人时不必带上整份共享着色器库 */
  shaders: Map<ShaderVariantKey, ShaderVariantData>
  /** 解码时跳过的部分，按出现的先后 */
  problems: BuildProblem[]
}

// ─── Viewer 引擎配置与运行状态 ──────────────────────────────────────────────

export interface LightingSettings {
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
  /** 边缘光强度 0–1：环境在轮廓边缘上的反射，0 为不显示 */
  rimLight: number
  /** 遮蔽强度 0–1：褶皱和部件相接处的环境光遮蔽，0 为不显示 */
  occlusion: number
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
  /** 模型脚下的落地点（世界空间），即引擎放置网格线的位置；没有模型时为原点 */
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

export interface AnimationItemInfo {
  index: number
  name: string
  duration: number
  loop: boolean
}

export interface ExpressionChannelInfo {
  layerIndex: number
  label: string
  clipIndex: number
  steps: number[]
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
  meshUvEdges: (textureIndex: number) => Float32Array | null
  /** 解码时跳过的部分（贴图解不开、动作读不出来、pass 找不到变体）：正常模型为空 */
  problems: BuildProblem[]
}

/** A texture of a loaded model, as uploaded to the GPU */
export interface ModelTextureInfo {
  name: string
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
