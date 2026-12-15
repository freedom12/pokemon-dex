import * as THREE from 'three'
import type { LightingSettings } from '../types/viewer'

function aimLight(out: THREE.Vector3, azimuth: number, elevation: number): THREE.Vector3 {
  const az = THREE.MathUtils.degToRad(azimuth)
  const el = THREE.MathUtils.degToRad(elevation)
  return out.set(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).normalize()
}

/**
 * The viewer's light without settings: the game's direction and shader globals; following the camera is opt-in.
 * Direction: the game's `level0` Directional Light (quaternion x=0.10938167, y=-0.87542611, z=0.40821788, w=0.23456976,
 * i.e. Euler 50°, 30°, 0°). Unity's `_WorldSpaceLightPos0.xyz` points toward the light: its forward is
 * (-0.3213938, -0.7660444, -0.5566704), so the direction is (0.3213938, 0.7660444, 0.5566704) = azimuth 30°, elevation 50°.
 */
export const DEFAULT_LIGHTING: LightingSettings = {
  azimuth: 30,
  elevation: 50,
  coefficient: 0.5,
  // the game sets 1 (`<CoChangeLayer>d__109.Start`); at 0 MT/Bump adds its top light in full to already bright texels
  antiGlare: 1,
  color: '#ffffff',
  // the game's viewer keeps its light fixed in the world; following the camera is opt-in
  followCamera: false,
}

/** What every draw of a model reads of its scene: the light it is shaded with and the clock its shaders run on */
export interface ModelDrawState {
  /** 指向光源的方向（世界空间），即模型着色器计算光照用的那一个 */
  worldDir: THREE.Vector3
  color: THREE.Vector4
  /** Weight of the toon shadow in the game's shader (`_GlobalLightCoefficient`): 0 leaves the flat base colour, 1 gives unlit faces the full shadow tint. Not a brightness */
  lightCoefficient: number
  /** The game's `_GlobalAntiGlare`: scales the rim / sphere highlight layer, and MT/Bump's top light, by `1 − glare × min(luminance, 1)`, so already bright pixels gain no extra highlight */
  antiGlare: number
  /** The shaders' clock, in seconds (`_Time` and its like) */
  time: number
}

/**
 * The light of a scene and the clock its model shaders read, as `LightingSettings` give them. One per scene, and
 * every model of the scene is drawn with it (`ModelViewerEngine` takes its settings from its menu, a scene of many
 * models keeps the defaults).
 */
export class SceneLight implements ModelDrawState {
  /** Where the light is without the camera's turn: the model space the game lights its models in */
  readonly localDir = aimLight(new THREE.Vector3(), DEFAULT_LIGHTING.azimuth, DEFAULT_LIGHTING.elevation)
  readonly worldDir = this.localDir.clone()
  readonly color = new THREE.Vector4(1, 1, 1, 1)
  lightCoefficient = DEFAULT_LIGHTING.coefficient
  antiGlare = DEFAULT_LIGHTING.antiGlare
  followCamera = DEFAULT_LIGHTING.followCamera
  time = 0

  /** Takes a whole setting set; a scene that lets them be changed merges the patches into its own settings first */
  apply(settings: LightingSettings): void {
    aimLight(this.localDir, settings.azimuth, settings.elevation)
    this.lightCoefficient = settings.coefficient
    this.antiGlare = settings.antiGlare
    this.followCamera = settings.followCamera
    const col = new THREE.Color(settings.color)
    this.color.set(col.r, col.g, col.b, 1)
  }

  /**
   * Where the light stands this frame: fixed in the world, as in the game's viewer, or — with `followCamera` —
   * where `localDir` is once the camera's turn is applied to it.
   */
  update(camera: THREE.Camera | null): void {
    if (this.followCamera && camera) {
      this.worldDir.copy(this.localDir).applyQuaternion(camera.quaternion).normalize()
    } else {
      this.worldDir.copy(this.localDir).normalize()
    }
  }
}
