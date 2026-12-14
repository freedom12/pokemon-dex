/** 开发页与查看器共用的展示格式化：Unity 枚举、颜色、浮点、尺寸 */
import type { ModelFloatUsage, ModelTextureInfo } from './index'

const CULL_NAMES: Record<number, string> = { 0: 'Off', 1: 'Front', 2: 'Back' }
const ZTEST_NAMES: Record<number, string> = { 1: 'Never', 2: 'Less', 3: 'Equal', 4: 'LEqual', 5: 'Greater', 6: 'NotEqual', 7: 'GEqual', 8: 'Always' }
const BLEND_NAMES: Record<number, string> = {
  0: 'Zero', 1: 'One', 2: 'DstColor', 3: 'SrcColor', 4: '1-DstColor', 5: 'SrcAlpha', 6: '1-SrcColor', 7: 'DstAlpha', 8: '1-DstAlpha', 10: '1-SrcAlpha',
}

export function cullName(v: number): string {
  return CULL_NAMES[v] ?? String(v)
}

export function zTestName(v: number): string {
  return ZTEST_NAMES[v] ?? String(v)
}

/** Unity 的 ZWrite 开关（1 开 / 0 关） */
export function zWriteName(on: number): string {
  return on ? 'On' : 'Off'
}

export function blendName(src: number, dst: number): string {
  if (src === 1 && dst === 0) return 'Opaque'
  return (BLEND_NAMES[src] ?? String(src)) + ' → ' + (BLEND_NAMES[dst] ?? String(dst))
}

export function rgbaCss(c: [number, number, number, number]): string {
  const to255 = (x: number) => Math.round(Math.min(Math.max(x, 0), 1) * 255)
  return 'rgba(' + to255(c[0]) + ', ' + to255(c[1]) + ', ' + to255(c[2]) + ', ' + Math.min(Math.max(c[3], 0), 1) + ')'
}

export function formatFloat(v: number): string {
  if (!Number.isFinite(v)) return String(v)
  return String(Number(v.toPrecision(4)))
}

export function floatUsageTitle(usage: ModelFloatUsage): string {
  if (usage === 'shader') return '着色器在用（变体 GLSL 里采样）'
  if (usage === 'state') return '只用于渲染状态（剔除 / 深度 / 混合 / 模板）'
  return '这个材质里没用到（其它着色器或其它变体遗留的属性）'
}

export function sizeText(t: ModelTextureInfo): string {
  return t.width + '×' + t.height
}