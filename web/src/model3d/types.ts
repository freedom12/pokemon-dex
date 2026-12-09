// ─── 3D 模型引擎核心类型定义 ────────────────────────────────────────────────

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
  shader: string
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

export interface BuiltModel {
  model: ModelData
  bin: ArrayBuffer
  textures: Map<string, DecodedTextureBuffer>
  shaders: Map<string, ShaderVariantData>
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

/** A standard view: the camera in front of the model, at its left side, or above it */
export type ModelViewPreset = 'front' | 'side' | 'top'

/** The default view or one of the standard views */
export type ModelViewKey = ModelViewPreset | 'default'

export interface ViewerEngineOptions {
  /** 远程资源根地址，默认来自 config.ts */
  baseUrl?: string
  /** 背景颜色（十六进制 CSS 字符串），默认与深海主题背景融合 */
  backgroundColor?: string
  /** 是否显示地面参考网格 */
  showGrid?: boolean
  /** 默认相机相对注视点的方向（模型空间，+Z 为正面），缺省为略带俯角的 3/4 视角 */
  viewDirection?: [number, number, number]
  /** 是否自动旋转 */
  autoRotate?: boolean
  /** 初始光照参数 */
  lighting?: Partial<LightingSettings>
  /** 错误回调 */
  onError?: (error: Error) => void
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
}

/** A texture of a loaded model, as uploaded to the GPU */
export interface ModelTextureInfo {
  name: string
  width: number
  height: number
  srgb: boolean
  /** `material:slot` pairs that sample it */
  usedBy: string[]
  /** RGBA pixels, bottom row first */
  rgba: Uint8Array
}
