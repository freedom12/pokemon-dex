// ─── 解码器的公共面：从资源到 BuiltModel，不碰 three 也不碰 DOM ──────────────────
//
// 后台线程（lineup/buildWorker.ts）、构建脚本（scripts/）和测试从这儿拿；浏览器里的查看器不要用它，
// 查看器要的是 `model3d`（页面那一侧）。

export { ModelLibrary, type ModelBuild, type ModelLibraryOptions } from '../assets/library'
export { buildModel, type BuildModelOptions } from '../builder/modelBuilder'
export { ShaderLib } from '../builder/shaderLib'
export {
  DEFAULT_MODEL_VIEWER_BASE,
  defaultTransport,
  getBundlesBaseUrl,
  getCatalogUrl,
  getModelViewerBaseUrl,
  type AssetTransport,
} from '../config'
export { readModelFacts, type ModelFacts } from '../modelFacts'
export { decodeASTC, ASTC_FORMATS } from '../texture/astc'

// 数据契约：解码交出来的形状（Unity 资产结构、模型数据、材质与动作）
export type * from '../types/unity'
export type * from '../types/model'
