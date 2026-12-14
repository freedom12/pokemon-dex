// ─── 解码产物：Unity 资产变成的模型数据
//
// 目录、模型、材质、网格、动作，以及构建出来的一整只 `BuiltModel`。不依赖 three：后台线程、Node 脚本、
// 测试都能直接用。
//
// 坐标：这里的数据**已经是 three 空间**——解码时对 Unity 的左手系做过一次镜像（位置/法线/切线/中心取 x 的负、
// 四元数取 y/z 的负、绑骨矩阵左右各乘 S、三角形后两个顶点互换），规则只在 `builder/space.ts` 一处。
// 只有按游戏公式计算的 `ShaderProperty` 要反解回 Unity 空间（见 `renderer/shaderProperty.ts`）。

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
  /** 被 ShaderLab pass state 引用的属性名（`_CullMode`、`_ZWrite`、`_SrcBlend`…）：这些值进渲染状态，不进 GLSL */
  stateProps?: string[]
  /**
   * Material matrix properties (`Material.SetMatrix`), 9 or 16 numbers each in row-major order, as Unity writes
   * them. None of the shipped models carries one — this Unity's `m_SavedProperties` has no `m_Matrices` — so this
   * stays absent unless a future bundle says otherwise; when it does, the value is bound instead of silently lost.
   */
  matrices?: Record<string, number[]>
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
