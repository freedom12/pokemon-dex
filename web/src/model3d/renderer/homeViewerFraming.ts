import type { ModelViewParams } from '../types/viewer'

export interface HomeViewerFraming {
  /** Where the game aims, in the model's own units */
  target: { x: number; y: number; z: number }
  /** Half of the visible height at the target, in the model's own units */
  halfHeight: number
  /** Height of the model's origin in the viewer: the ground, raised for Mega Gengar */
  groundY: number
}

/**
 * 游戏查看器的取景：它从不测量模型，只有主数据说了算（按主数据缩放、抬高、瞄准，相机放在正前方 4.5 个单位，
 * 视野上下各一个模型单位）。查看器让模型保持自己的尺度，所以这里所有的量都先除以模型缩放。
 * 见 docs/renderer.md#framing。
 */
export function homeViewerFraming(view: ModelViewParams | null, modelName: string): HomeViewerFraming | null {
  const scale = view?.scale
  const centerY = view?.centerY
  if (
    scale === undefined ||
    !Number.isFinite(scale) ||
    scale <= 0 ||
    centerY === undefined ||
    !Number.isFinite(centerY)
  ) {
    return null
  }

  // on screens wider than 9:16 the game scales the model and its view by the same factor, which cancels out here;
  // only Mega Gengar's height is not divided by it, so the viewer takes it from that reference screen, where the
  // game lifts the model clear of the ground
  const groundY = modelName.includes('pm0094_51_00') ? (1 - scale) / (2 * scale) : 0
  return {
    target: { x: 0, y: groundY + centerY / 100, z: 0 },
    halfHeight: 1 / scale,
    groundY,
  }
}
