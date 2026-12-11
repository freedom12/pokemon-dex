// ─── 渲染表面：一个 canvas 上的渲染器、场景、循环，和它们的不变量 ───────────────────
//
// 单模型的查看器（renderer/modelViewerEngine.ts）和大小对比的队伍（lineup/lineupScene.ts）都建在它上面。
// 这里放的是"用游戏原版着色器画 Unity 模型"这件事本身要求的、漏掉不会报错只会让画面悄悄不对的东西：
//
//   - Unity 的着色器在 GLES3 里自己编码 sRGB，所以 three 的色彩管理要关掉、输出用线性；
//   - 火焰 / 烟雾的模板通道要 stencil，截图（preserveDrawingBuffer）也要那一个上下文；
//   - 透明部件按 Unity 的队列 + RenderPriority 算出的距离排序（compareTransparent），宿主要告诉它场上有谁；
//   - 模型着色器的时钟（`_Time` 等）由场景推进，暂停时也照走；
//   - 画布尺寸跟着父元素走，相机宽高比一起更新。
//
// 宿主只提供"这一帧要做什么"：`start(onFrame)` 之后每帧拿到 dt。导出视频那种自己按固定步长推的用法，
// 用 `setManual(true)` + `advance(dt, draw)`。

import * as THREE from 'three'
import { compareTransparent, ModelEnvironment, updateTransparentOrder, type MountedModel } from './modelRuntime'

export interface RenderSurfaceOptions {
  canvas: HTMLCanvasElement
  /** 竖直视角，度；缺省 30（游戏查看器的视角） */
  fov?: number
  near?: number
  far?: number
  /** 清屏色；缺省与查看器界面一致的深海背景 */
  backgroundColor?: THREE.ColorRepresentation
}

/** 一帧最多推进多少秒：切回标签页时不要一下跳过好几秒 */
const MAX_STEP = 0.1
/** 画布的像素比上限 */
const PIXEL_RATIO_CAP = 2
/** 还没有宿主给的清屏色时用的背景 */
const DEFAULT_BACKGROUND = '#1b2438'

export class RenderSurface {
  readonly canvas: HTMLCanvasElement
  readonly renderer: THREE.WebGLRenderer
  readonly scene = new THREE.Scene()
  readonly camera: THREE.PerspectiveCamera
  /** 光源与时钟、Unity 的内建贴图、准备好的着色器：这个表面上所有模型共用 */
  readonly environment = new ModelEnvironment()

  /** 画布尺寸跟着它走（canvas 的父元素，没有父元素就是画布自己） */
  private readonly container: HTMLElement
  private readonly timer = new THREE.Timer()
  private readonly resizeObserver: ResizeObserver | null
  private readonly resizeListeners = new Set<() => void>()
  private onFrame: ((dt: number, draw: boolean) => void) | null = null
  /** 场上现在有谁：透明排序每帧按它算距离 */
  private models: () => Iterable<MountedModel> = () => []
  private rafId = 0
  private manual = false
  private disposed = false

  constructor(options: RenderSurfaceOptions) {
    const { canvas } = options
    this.canvas = canvas
    this.container = canvas.parentElement ?? canvas

    // Unity shaders already operate in linear space and encode sRGB at fragment exit
    THREE.ColorManagement.enabled = false

    // Opaque WebGL2 back buffer with stencil (matches Unity swap chain and fire/smoke stencil passes)
    const gl = canvas.getContext('webgl2', {
      alpha: false,
      antialias: true,
      stencil: true,
      preserveDrawingBuffer: true,
    })
    if (!gl) {
      throw new Error('WebGL2 is not supported in this browser')
    }

    this.renderer = new THREE.WebGLRenderer({
      canvas,
      context: gl,
      antialias: true,
      stencil: true,
      preserveDrawingBuffer: true,
    })
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, PIXEL_RATIO_CAP))
    this.renderer.outputColorSpace = THREE.LinearSRGBColorSpace
    this.renderer.setClearColor(options.backgroundColor ?? DEFAULT_BACKGROUND)

    this.camera = new THREE.PerspectiveCamera(options.fov ?? 30, 1, options.near ?? 0.01, options.far ?? 1000)

    // Unity 式透明排序：渲染队列，然后是 RenderPriority 算出来的远近距离
    this.scene.onBeforeRender = (_renderer, _scene, cam) => {
      for (const model of this.models()) updateTransparentOrder(model, cam)
    }
    this.renderer.setTransparentSort(compareTransparent)

    this.timer.connect(document)
    this.resizeObserver = new ResizeObserver(() => this.resize())
    this.resizeObserver.observe(this.container)
    this.resize()
  }

  /** 场上现在有谁；宿主要在进出的地方调用一次就够了，每帧会问它 */
  trackModels(models: () => Iterable<MountedModel>): void {
    this.models = models
  }

  /** 画布尺寸重新按容器算一遍（相机宽高比一起更新），然后通知监听者 */
  resize(): void {
    if (this.disposed) return
    const rect = this.container.getBoundingClientRect()
    const width = Math.max(1, Math.floor(rect.width))
    const height = Math.max(1, Math.floor(rect.height))
    this.renderer.setSize(width, height, false)
    this.camera.aspect = width / height
    this.camera.updateProjectionMatrix()
    for (const fn of this.resizeListeners) fn()
  }

  /** 画布尺寸变了之后要跟着重算的东西（例如队伍排位要的画面高度）；返回取消监听 */
  onResize(fn: () => void): () => void {
    this.resizeListeners.add(fn)
    return () => {
      this.resizeListeners.delete(fn)
    }
  }

  /** 开始自己的循环：每帧 `onFrame(dt, true)`。`draw` 是给手动推进用的，自动循环永远 true */
  start(onFrame: (dt: number, draw: boolean) => void): void {
    this.onFrame = onFrame
    this.manual = false
    this.startLoop()
  }

  stop(): void {
    cancelAnimationFrame(this.rafId)
    this.rafId = 0
  }

  /**
   * 导出视频：不再自己走 rAF，每一帧由 `advance` 按固定的步长推 —— 画面和动画都只跟步长有关，
   * 同一段输入每次跑出来的帧是一样的
   */
  setManual(manual: boolean): void {
    this.manual = manual
    if (manual) this.stop()
    else if (this.onFrame) this.startLoop()
  }

  /** 推进一帧：时钟走 dt，然后交给宿主；`draw` 为 false 时宿主只推进状态不渲染 */
  advance(dt: number, draw = true): void {
    if (this.disposed) return
    const step = Math.min(Math.max(dt, 0), MAX_STEP)
    this.environment.light.time += step
    this.onFrame?.(step, draw)
  }

  render(): void {
    this.renderer.render(this.scene, this.camera)
  }

  setClearColor(color: THREE.ColorRepresentation): void {
    this.renderer.setClearColor(color)
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.stop()
    this.timer.dispose()
    this.resizeObserver?.disconnect()
    this.resizeListeners.clear()
    this.environment.dispose()
    this.renderer.dispose()
  }

  private startLoop(): void {
    this.stop()
    const tick = (timestamp: number) => {
      if (this.disposed) return
      this.timer.update(timestamp)
      this.advance(this.timer.getDelta(), true)
      if (this.disposed || this.manual) return
      this.rafId = requestAnimationFrame(tick)
    }
    this.rafId = requestAnimationFrame(tick)
  }
}
