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
 * How Pokémon HOME's model viewer frames a Pokémon. It never measures the model: the master data alone decides.
 *
 * PokemonSetController.InitModelForUI (libil2cpp.so 0x1C5AA98) scales the model by scale1 * GetScaleFix(View) =
 * scale1/100 * scaleView/100 and puts it at positionOffset. ModelController2.Init (0x1C51678) then sets the model's
 * height to 0 (to (1 - scale) / 2 for pm0094_51_00, Mega Gengar), aims at viewCenterYFix/100 above it and places
 * the camera 4.5 units in front, straight on. The view is one model unit high above and below the look-at point
 * (its zoom limits are orthographic sizes), so a Pokémon has its real size on screen: wide or tall appendages such
 * as smoke cannot move or shrink it.
 *
 * The viewer keeps the model at its own scale, so everything is divided by the model scale here.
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
