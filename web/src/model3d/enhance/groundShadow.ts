// ─── 地面阴影：把阴影"乘"到场景的地面上（一块铺在地面上的乘法混合平面） ────────────
//
// 从 EnhancedRender 里拆出来的第二块：它只负责"阴影落在哪儿、压暗多少"，接收面由调用方给 ——
// 模型查看页没有自己的地面，就用它铺的那块；大小对比的画面自己有地板，压暗就贴在那块地板上。
//
// 做法：一块 2×2 的平面，顶点着色器按 view-projection 把它铺到世界空间的落点上，片元着色器采样阴影贴图，
// 算出这一点的遮挡，写进 alpha（乘法混合：1 保持背景，小于 1 压暗）。它和宿主自己的地面是共面的，
// 靠 polygonOffset 稳定地压在它上面，不抢深度。

import * as THREE from 'three'
import { ENH_UNIFORMS } from './enhancedShader'
import { GROUND_FS, GROUND_VS } from './passShaders'
import type { ShadowMap } from './shadowMap'

/** The ground reaches this many radii out from the landing point on every side */
export const GROUND_REACH = 3
/**
 * The lit surface the shadow on the ground is made to look as deep as, by its luminance: a mid-tone. See
 * `groundFactor`.
 */
const REFERENCE_LUMINANCE = 0.2
/** How many times the reference surface's drop in lightness the background's may be at most (`groundFactor`) */
const MAX_LIGHTNESS_GAIN = 4

const toLinear = (c: number): number => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)
const toSrgb = (c: number): number => (c <= 0.0031308 ? c * 12.92 : 1.055 * c ** (1 / 2.4) - 0.055)
export const luminanceOf = (r: number, g: number, b: number): number => 0.2126 * r + 0.7152 * g + 0.0722 * b

/**
 * What the ground multiplies the canvas by where the model's shadow is darkest, for the shadow to look as deep as
 * the model's own. `strength` is the shadow strength times how much the ground faces the light (the game scales
 * its shadow term by N.L, so a surface reaches the shadow in proportion to the light it faces).
 *
 * The game shades `lerp(shade, lit, L)`, so a lit surface the light falls on squarely keeps, in the shadow, the
 * share `1 - strength * (1 - shade)` of its light. The background has no shade colour, and taking the same share
 * of its light would be nearly invisible where it is dark: lightness (CIE L*) is the cube root of luminance, so
 * the same share is a smaller drop in lightness the darker a colour is. So the drop in lightness is matched
 * instead: the background loses as much lightness as a lit surface of `REFERENCE_LUMINANCE` does.
 *
 * A background brighter than that reference gets the drop in full and no more (gain 1): on the light floor of the
 * size comparison the shadow then runs as deep as the model's own, instead of fading on a bright surface. Only
 * darker backgrounds are amplified, up to `MAX_LIGHTNESS_GAIN`, where the same drop would otherwise vanish.
 *
 * `background` is the clear colour, as the canvas shows it (sRGB-encoded); the factor is for that same space.
 */
export function groundFactor(background: THREE.Color, strength: number, shade: number): number {
  const linear = [toLinear(background.r), toLinear(background.g), toLinear(background.b)]
  const shown = luminanceOf(background.r, background.g, background.b)
  if (shown <= 1e-4) return 1
  const kept = 1 - strength * (1 - shade)
  const drop = 1 - Math.cbrt(kept)
  const gain = Math.min(
    Math.max(Math.cbrt(REFERENCE_LUMINANCE / luminanceOf(linear[0], linear[1], linear[2])), 1),
    MAX_LIGHTNESS_GAIN,
  )
  const ratio = Math.max(1 - gain * drop, 0) ** 3
  const shadowed = luminanceOf(toSrgb(linear[0] * ratio), toSrgb(linear[1] * ratio), toSrgb(linear[2] * ratio))
  return shadowed / shown
}

export interface GroundFrame {
  renderer: THREE.WebGLRenderer
  camera: THREE.Camera
  /** 接收阴影的那块地面的中心（世界空间，通常就在落地点上） */
  origin: THREE.Vector3
  /** 这块地面铺出去多远（米） */
  reach: number
  /** 阴影强度 0–1 */
  strength: number
  /** 受光面比它自己的暗面色亮多少（0–1，来自材质）：阴影深度按它调 */
  shade: number
}

export class GroundShadow {
  private readonly shadow: ShadowMap
  private readonly mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.RawShaderMaterial>
  private scene: THREE.Scene | null = null
  private readonly background = new THREE.Color()

  constructor(shadow: ShadowMap) {
    this.shadow = shadow
    this.mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(2, 2),
      new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: GROUND_VS,
        fragmentShader: GROUND_FS,
        uniforms: {
          uEnhViewProj: { value: new THREE.Matrix4() },
          uEnhGroundOrigin: { value: new THREE.Vector4() },
          uEnhGroundFactor: { value: 1 },
          [ENH_UNIFORMS.shadowDepth]: shadow.samplers[ENH_UNIFORMS.shadowDepth],
          [ENH_UNIFORMS.penumbra]: shadow.samplers[ENH_UNIFORMS.penumbra],
          [ENH_UNIFORMS.shadowMap]: shadow.samplers[ENH_UNIFORMS.shadowMap],
          [ENH_UNIFORMS.shadowMatrix]: shadow.samplers[ENH_UNIFORMS.shadowMatrix],
          [ENH_UNIFORMS.shadowParams]: shadow.samplers[ENH_UNIFORMS.shadowParams],
        },
        // what it draws multiplies the canvas: 1 leaves the background, less darkens it. three multiplies
        // (`dst * src + dst * (1 - src.a)`) only for a premultiplied material; the shader writes alpha 1
        transparent: true,
        blending: THREE.MultiplyBlending,
        premultipliedAlpha: true,
        depthWrite: false,
        // 宿主场景自己也有地面时（大小对比的画面），这块和它共面的四边形会和它抢深度、闪烁；往镜头这边偏一点
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4,
      }),
    )
    // drawn behind the models' transparent parts; three places it by this order, the caller does not move it
    this.mesh.renderOrder = -1
    this.mesh.frustumCulled = false
    // the plane is placed through its uniforms, not through the mesh
    this.mesh.matrixAutoUpdate = false
    this.mesh.visible = false
  }

  /** 铺到宿主的场景里（每次调用都幂等：换了场景才挪） */
  attachTo(scene: THREE.Scene): void {
    if (this.scene === scene) return
    this.scene?.remove(this.mesh)
    this.scene = scene
    scene.add(this.mesh)
  }

  get visible(): boolean {
    return this.mesh.visible
  }

  set visible(visible: boolean) {
    this.mesh.visible = visible
  }

  /** 每帧摆一次：落点、范围、压暗的深度。`strength` 为 0 时自己藏起来 */
  update(frame: GroundFrame): void {
    const visible = frame.strength > 0
    this.mesh.visible = visible
    if (!visible) return
    const camera = frame.camera
    camera.updateMatrixWorld()
    const { uniforms } = this.mesh.material
    uniforms.uEnhViewProj.value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    uniforms.uEnhGroundOrigin.value.set(frame.origin.x, frame.origin.y, frame.origin.z, frame.reach)
    // the ground faces up, so it takes the shadow in proportion to the light's height above the horizon
    frame.renderer.getClearColor(this.background)
    const lightDir = this.shadow.samplers[ENH_UNIFORMS.lightDir].value as THREE.Vector3
    const facing = Math.max(lightDir.y, 0)
    uniforms.uEnhGroundFactor.value = groundFactor(this.background, frame.strength * facing, frame.shade)
  }

  dispose(): void {
    this.scene?.remove(this.mesh)
    this.scene = null
    this.mesh.geometry.dispose()
    this.mesh.material.dispose()
  }
}
