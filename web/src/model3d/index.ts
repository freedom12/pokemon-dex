// ─── 查看器（浏览器）的公共面 ────────────────────────────────────────────────
//
// 只有"页面要用 3D 查看器时需要的东西"：两个宿主（单模型查看器、大小对比的队伍）、增强渲染的设置、
// 以及它们交回给页面的数据类型。
//
// 解码器另有入口 `model3d/decode`：那一侧不 import three，给后台线程、Node 脚本和测试用；
// 需要解码内部件（ASTC、Unity 容器、ShaderLib）时从那儿取，不要从这里绕。

export { ModelViewerEngine } from './renderer/modelViewerEngine'
export { RenderSurface, type RenderSurfaceOptions } from './renderer/renderSurface'
export { LineupScene, type LineupEntry, type LineupProgress } from './lineup/lineupScene'
export { EnhancedRender, DEFAULT_ENHANCED_RENDER_SETTINGS } from './enhance/enhancedRender'
export { decodeBounds, type ModelBounds } from './lineup/bounds'
export { readModelFacts, type ModelFacts } from './modelFacts'

// 页面和查看器之间传的数据：模型信息、取景提示、光照与视角、设置与状态
export type { AnimationItemInfo, ExpressionChannelInfo } from './types/model'
export type { ModelClipDriverInfo, ModelClipEventInfo, ModelClipInfo, ModelLayerInfo, ModelLayerStateInfo } from './types/viewer'
export type { EnhancedRenderSettings, GroundCutPolicy, LightingSettings, LoadedModelInfo, ModelFloatUsage, ModelMaterialPassInfo, ModelMaterialSummary, ModelMaterialTextureSlot, ModelMaterialUse, ModelNodeInfo, ModelNodeRole, ModelPartDriver, ModelPartSlot, ModelPartSummary, ModelScaleMode, ModelSkinInfo, ModelTextureInfo, ModelViewKey, ModelViewParams, ModelViewPreset, ViewerEngineOptions, ViewerExtension, ViewerFrameContext, ViewerSettings, ViewerState, ViewerStatus, ViewAxis } from './types/viewer'
