// ─── 阴影贴图：沿光源把一群模型画一遍深度，给增强材质和地面阴影采样 ──────────────
//
// 从 EnhancedRender 里拆出来的第一块：它只负责"阴影相机怎么摆、贴图怎么更新"，不关心模型从哪来 ——
// 一个模型（模型查看页）和一整条队伍（大小对比）用的是同一份。调用方给它的是一组投射体（`casters`）、
// 一个球（中心 + 半径）和光源方向；它渲染深度图，并把材质要采样的那几个 uniform 更新好。
//
// 深度贴图是阴影贴图，颜色贴图存同一深度的 8 位副本：软阴影滤波（passShaders.ts 的 SOFT_SHADOW，
// 模型的受光面和地面共用）读它得出遮挡物离被遮的点多远。相机中心会吸附到贴图纹素的格点上，
// 模型移动时纹素不会爬动。

import * as THREE from 'three'
import { ENH_UNIFORMS } from './enhancedShader'

/** Side length of the shadow map, which covers a square around the casters */
export const SHADOW_MAP_SIZE = 2048
/** How deep the shadow camera is along the light, in radii */
const SHADOW_DEPTH_RADII = 4
/** How far a caster is inset along its normal, in shadow-map texels (Unity's shadow normal bias) */
const NORMAL_BIAS_TEXELS = 1.5
/** How much nearer than the shaded point a caster has to lie to count as shadowing it, in world texels */
const DEPTH_BIAS_TEXELS = 0.5
/** A caster one radius above the point it shadows casts a penumbra this wide, in shadow-map texels */
const PENUMBRA_TEXELS = 48
/** The widest penumbra, in shadow-map texels; casters are looked for within the same radius */
export const MAX_PENUMBRA_TEXELS = 64
/** The shadow camera is `SHADOW_DEPTH_RADII` radii deep, so this is `PENUMBRA_TEXELS` per radius of height */
const PENUMBRA_PER_DEPTH = PENUMBRA_TEXELS * SHADOW_DEPTH_RADII
/**
 * The narrowest penumbra of the soft shadow filter, as a share of a pixel of the page (passShaders.ts's
 * `SOFT_SHADOW`). The model's own shadow comes from casters close to the surface, whose penumbra is a fraction
 * of a pixel at the default view.
 */
const MIN_PENUMBRA_PIXELS = 1.5

/** Maps clip space to the shadow map's texture space */
const BIAS_MATRIX = new THREE.Matrix4().set(0.5, 0, 0, 0.5, 0, 0.5, 0, 0.5, 0, 0, 0.5, 0.5, 0, 0, 0, 1)

export interface ShadowFrame {
  renderer: THREE.WebGLRenderer
  /** 投射体：这一遍只画它们（可见性由调用方设好） */
  casters: THREE.Object3D
  /** 阴影相机覆盖的球：中心（世界空间，会被吸附到纹素格点）和半径 */
  center: THREE.Vector3
  radius: number
  /** 指向光源的方向（世界空间） */
  lightDir: THREE.Vector3
  /** 阴影强度 0–1：0 时所有采样都算"没被遮住" */
  strength: number
  /** 画布的像素比：最细的软阴影按页面像素算 */
  pixelRatio: number
}

export class ShadowMap {
  private readonly depthTexture = new THREE.DepthTexture(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE, THREE.UnsignedIntType)
  /** its depth is the shadow map the materials sample; its colour holds the same depth as 8 bits, for the ground */
  private readonly target = new THREE.WebGLRenderTarget(SHADOW_MAP_SIZE, SHADOW_MAP_SIZE, { stencilBuffer: false })
  private readonly camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10)
  private readonly tmpVector = new THREE.Vector3()

  /**
   * 材质要采样阴影贴图时共用的那几个 uniform。增强材质克隆时把它们接进去，地面阴影材质也直接读同一份
   */
  readonly samplers: Record<string, THREE.IUniform> = {
    [ENH_UNIFORMS.shadowMap]: { value: this.depthTexture },
    // x = 1: nothing is shadowed until the first update; y and z are set on every update
    [ENH_UNIFORMS.shadowParams]: { value: new THREE.Vector3(1, 0, 0) },
    [ENH_UNIFORMS.shadowDepth]: { value: this.target.texture },
    [ENH_UNIFORMS.penumbra]: {
      value: new THREE.Vector4(MAX_PENUMBRA_TEXELS, PENUMBRA_PER_DEPTH, MAX_PENUMBRA_TEXELS, SHADOW_MAP_SIZE),
    },
    [ENH_UNIFORMS.shadowMatrix]: { value: new THREE.Matrix4() },
    [ENH_UNIFORMS.lightMatrix]: { value: new THREE.Matrix4() },
    [ENH_UNIFORMS.lightDir]: { value: new THREE.Vector3(0, 1, 0) },
    [ENH_UNIFORMS.normalBias]: { value: 0 },
  }

  constructor() {
    // the game samples its shadow map through a comparison sampler (sampler2DShadow); with linear filtering
    // every sample is the hardware's bilinear comparison
    this.depthTexture.minFilter = THREE.LinearFilter
    this.depthTexture.magFilter = THREE.LinearFilter
    this.depthTexture.compareFunction = THREE.LessEqualCompare
    this.target.depthTexture = this.depthTexture
  }

  /**
   * 阴影贴图是带比较采样的深度贴图：纹理还没初始化的那一帧，采样器会挂在普通纹理上，WebGL 会拒绝所有绘制
   * （比如页面一进来阴影强度是 0 的情况）。画之前先让渲染器认识它
   */
  init(renderer: THREE.WebGLRenderer): void {
    renderer.initRenderTarget(this.target)
  }

  /**
   * 把投射体沿光源画一遍深度。相机覆盖 `frame.center` 周围的球（半径 `frame.radius`），这样不管投射体怎么
   * 转，默认动作全程都在阴影里；中心吸附到纹素格点，模型移动时纹素不会爬动
   */
  update(frame: ShadowFrame): void {
    const camera = this.camera
    const { center, radius, lightDir } = frame

    camera.up.set(0, 1, 0)
    if (Math.abs(lightDir.y) > 0.999) camera.up.set(0, 0, 1)
    camera.position.copy(center).addScaledVector(lightDir, radius * 3)
    camera.lookAt(center)
    camera.left = -radius
    camera.right = radius
    camera.top = radius
    camera.bottom = -radius
    camera.near = radius
    camera.far = radius * 5
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()

    // snap: shift the camera in its own image plane until the centre lies on a texel corner
    const texel = (2 * radius) / SHADOW_MAP_SIZE
    const e = camera.matrixWorld.elements
    const x = e[0] * center.x + e[1] * center.y + e[2] * center.z
    const y = e[4] * center.x + e[5] * center.y + e[6] * center.z
    camera.position.addScaledVector(this.tmpVector.set(e[0], e[1], e[2]), Math.round(x / texel) * texel - x)
    camera.position.addScaledVector(this.tmpVector.set(e[4], e[5], e[6]), Math.round(y / texel) * texel - y)
    camera.updateMatrixWorld()

    this.samplers[ENH_UNIFORMS.lightDir].value.copy(lightDir)
    this.samplers[ENH_UNIFORMS.shadowParams].value.x = 1 - frame.strength
    // the narrowest penumbra is a share of a pixel of the page, and the canvas has `pixelRatio` of those
    this.samplers[ENH_UNIFORMS.shadowParams].value.z = MIN_PENUMBRA_PIXELS * frame.pixelRatio
    this.samplers[ENH_UNIFORMS.lightMatrix].value.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    ;(this.samplers[ENH_UNIFORMS.shadowMatrix].value as THREE.Matrix4)
      .copy(BIAS_MATRIX)
      .multiply(camera.projectionMatrix)
      .multiply(camera.matrixWorldInverse)
    this.samplers[ENH_UNIFORMS.normalBias].value = NORMAL_BIAS_TEXELS * texel
    this.samplers[ENH_UNIFORMS.shadowParams].value.y = (DEPTH_BIAS_TEXELS * texel) / (camera.far - camera.near)

    this.init(frame.renderer)
    const target = frame.renderer.getRenderTarget()
    frame.renderer.setRenderTarget(this.target)
    frame.renderer.render(frame.casters, camera)
    frame.renderer.setRenderTarget(target)
  }

  /** 光源方向也要让材质知道（受光面算法用） */
  setLightDir(dir: THREE.Vector3): void {
    this.samplers[ENH_UNIFORMS.lightDir].value.copy(dir)
  }

  dispose(): void {
    this.target.dispose()
    this.depthTexture.dispose()
  }
}
