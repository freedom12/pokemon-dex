<template>
  <div class="tex-inspector">
    <div ref="bodyRef" class="tex-inspector-body">
      <canvas
        ref="canvasRef"
        class="tex-inspector-canvas"
        @wheel.prevent="onWheel"
        @pointerdown="onPointerDown"
        @pointermove="onPointerMove"
        @pointerup="onPointerUp"
        @pointercancel="onPointerUp"
        @dblclick="fitView"
      ></canvas>
    </div>

    <!-- 右上角：纹理信息的开关，位置和样子同模型视口的设置按钮 -->
    <button
      v-if="texture"
      type="button"
      class="tex-inspector-toggle"
      :class="{ active: showInfo }"
      title="显示 / 隐藏纹理信息"
      aria-label="纹理信息"
      :aria-pressed="showInfo"
      @click="showInfo = !showInfo"
    >
      i
    </button>

    <!-- 左下角：纹理信息，叠在图上。名称一行，尺寸、色彩空间和重复模式一行，用到它的每个网格一行，最后是 UV 的范围 -->
    <div v-if="texture && showInfo" class="tex-inspector-info">
      <div class="tex-inspector-name" :title="texture.name">{{ texture.name }}</div>
      <div class="tex-inspector-line">
        {{ texture.width }} × {{ texture.height }} · {{ texture.srgb ? 'sRGB' : '线性' }} · U
        {{ wrapName(texture.wrapU) }} · V
        {{ wrapName(texture.wrapV) }}
      </div>
      <div v-for="use in texture.usedBy" :key="use" class="tex-inspector-line tex-inspector-use" :title="use">
        {{ use }}
      </div>
      <div v-if="uvRange" class="tex-inspector-line">
        UV u {{ uvRange[0].toFixed(2) }} ~ {{ uvRange[2].toFixed(2) }} · v {{ uvRange[1].toFixed(2) }} ~
        {{ uvRange[3].toFixed(2) }} · 密铺 {{ tiles.u1 - tiles.u0 + 1 }} × {{ tiles.v1 - tiles.v0 + 1 }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import type { ModelTextureInfo } from '../model3d'

/**
 * 开发用的纹理窗口：选中的贴图按它的 wrap 模式密铺，铺到盖住用到它的全部 UV（中间一格是 UV 0..1 的那一
 * 块），上面叠着网格的 UV。UV 画在着色器采样的位置，不折回 0..1，落在哪一格就看得出采样到哪里。贴图按
 * 原来的长宽比显示，纹素是方的。图铺满整个窗口，纹理名和信息叠在左下角，右上角的按钮开关它们，外框和
 * 浮层的样式同模型视口。
 */
const props = defineProps<{
  texture: ModelTextureInfo | null
  /** 用到 `texture` 的网格的 UV 边，每条四个数（两端的 u、v），在采样的位置 */
  edges: Float32Array | null
}>()

const WRAP_NAMES: Record<number, string> = { 0: '重复', 1: '钳制', 2: '镜像', 3: '镜像一次' }
const wrapName = (mode: number) => WRAP_NAMES[mode] ?? `模式 ${mode}`
const isMirror = (mode: number) => mode === 2 || mode === 3

/** 密铺画哪些格：UV [u0, u1 + 1] × [v0, v1 + 1] */
interface TileRect {
  u0: number
  u1: number
  v0: number
  v1: number
}
/** UV 不超出 0..1 时的密铺：中间那一格和四周 */
const UNIT_TILES: TileRect = { u0: -1, u1: 1, v0: -1, v1: 1 }
/** 每个方向最多画这么多格，离群的 UV 不至于把密铺铺得没法看 */
const MAX_TILES = 32

/** 左下角的纹理信息是否显示：默认不显示，右上角的按钮打开 */
const showInfo = ref(false)

const bodyRef = ref<HTMLElement | null>(null)
const canvasRef = ref<HTMLCanvasElement | null>(null)
const tiles = shallowRef<TileRect>(UNIT_TILES)
/** 用到贴图的 UV 的范围：u 最小、v 最小、u 最大、v 最大 */
const uvRange = shallowRef<[number, number, number, number] | null>(null)

/** 一个纹素占多少 CSS 像素，以及纹素 (0, 0)（UV 原点）在画布上的位置 */
let scale = 1
/** `scale` 刚好放下整片密铺时的值 */
let fitScale = 1
let ox = 0
let oy = 0
let dpr = 1
let image: HTMLCanvasElement | null = null
let uvPath: Path2D | null = null
let frame = 0
let observer: ResizeObserver | null = null
let checkerPattern: CanvasPattern | null = null
let drag: { id: number; x: number; y: number; ox: number; oy: number } | null = null

function fitScaleFor(t: ModelTextureInfo, w: number, h: number): number {
  const { u0, u1, v0, v1 } = tiles.value
  return (Math.min(w / (u1 - u0 + 1), h / (v1 - v0 + 1)) * 0.92) / Math.max(t.width, t.height)
}

/** 刚好放下整片密铺：换贴图和窗口尺寸变化时调用 */
function fitView(): void {
  const canvas = canvasRef.value
  const t = props.texture
  if (!canvas || !t) return
  const w = canvas.width / dpr
  const h = canvas.height / dpr
  const { u0, u1, v0, v1 } = tiles.value
  scale = fitScale = fitScaleFor(t, w, h)
  // 密铺的中心落在画布中心
  ox = w / 2 - ((u0 + u1 + 1) / 2) * t.width * scale
  oy = h / 2 + ((v0 + v1 + 1) / 2) * t.height * scale
  requestDraw()
}

function requestDraw(): void {
  if (frame) return
  frame = requestAnimationFrame(() => {
    frame = 0
    draw()
  })
}

/** 画布按设备的像素比铺满容器 */
function resize(): void {
  const canvas = canvasRef.value
  const body = bodyRef.value
  if (!canvas || !body) return
  dpr = Math.min(window.devicePixelRatio || 1, 2)
  canvas.width = Math.max(1, Math.round(body.clientWidth * dpr))
  canvas.height = Math.max(1, Math.round(body.clientHeight * dpr))
  checkerPattern = null
  fitView()
}

function draw(): void {
  const canvas = canvasRef.value
  const ctx = canvas?.getContext('2d')
  const t = props.texture
  if (!canvas || !ctx) return
  const w = canvas.width / dpr
  const h = canvas.height / dpr
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  // 密铺以外的底色，和模型视口的底色相同
  ctx.fillStyle = '#192338'
  ctx.fillRect(0, 0, w, h)
  if (!t) return
  const { u0, u1, v0, v1 } = tiles.value
  const tw = t.width * scale
  const th = t.height * scale
  // 棋盘格衬出贴图的透明部分
  ctx.fillStyle = checker(ctx)
  ctx.fillRect(ox + u0 * tw, oy - (v1 + 1) * th, (u1 - u0 + 1) * tw, (v1 - v0 + 1) * th)

  // 纹素空间：x 向右，y 向上
  ctx.setTransform(dpr * scale, 0, 0, -dpr * scale, dpr * ox, dpr * oy)
  // 缩小时用平滑滤波，不然细线采样成噪点；放大时看清单个纹素
  ctx.imageSmoothingEnabled = scale < 1
  ctx.imageSmoothingQuality = 'high'
  if (image) drawTiles(ctx, t)
  if (uvPath) {
    // 缩得很小的时候网格比像素还密，线细一些，贴图还看得见；放大后下面垫一圈暗边，什么底色上都分得清
    const width = Math.min(1, Math.max(0.3, scale / fitScale / 3))
    const outline = width * (1 + (0.8 * (width - 0.3)) / 0.7)
    ctx.lineWidth = outline / scale
    ctx.strokeStyle = 'rgba(0, 0, 0, 0.6)'
    ctx.stroke(uvPath)
    ctx.lineWidth = width / scale
    ctx.strokeStyle = 'rgba(255, 214, 64, 0.9)'
    ctx.stroke(uvPath)
  }

  ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
  ctx.lineWidth = 1
  for (let j = v0; j <= v1; j++) {
    for (let i = u0; i <= u1; i++) {
      ctx.strokeStyle = i === 0 && j === 0 ? 'rgba(255, 255, 255, 0.5)' : 'rgba(255, 255, 255, 0.12)'
      ctx.strokeRect(ox + i * tw, oy - (j + 1) * th, tw, th)
    }
  }
}

/**
 * 密铺：第 (i, j) 格是 UV [i, i+1] × [j, j+1]。重复的轴原样再画一遍，镜像的轴隔一格翻一次，钳制的轴
 * 把边缘的一列 / 一行拉满。各格之间重叠半个设备像素，免得接缝处露出底色。
 */
function drawTiles(ctx: CanvasRenderingContext2D, t: ModelTextureInfo): void {
  const w = t.width
  const h = t.height
  const { wrapU, wrapV } = t
  const { u0, u1, v0, v1 } = tiles.value
  if (wrapU === 0 && wrapV === 0) {
    // 两轴都是重复：一张图直接铺满，没有接缝
    ctx.drawImage(image!, u0 * w, v0 * h, (u1 - u0 + 1) * w, (v1 - v0 + 1) * h)
    return
  }
  const e = 0.5 / scale / dpr
  for (let j = v0; j <= v1; j++) {
    for (let i = u0; i <= u1; i++) {
      // 镜像一次：镜像一格之外就不再变，后面的格子都和第一格镜像相同
      const mi = wrapU === 3 ? Math.sign(i) : i
      const mj = wrapV === 3 ? Math.sign(j) : j
      const sx = wrapU === 1 && i !== 0 ? (i < 0 ? 0 : w - 1) : 0
      const sw = wrapU === 1 && i !== 0 ? 1 : w
      const sy = wrapV === 1 && j !== 0 ? (j < 0 ? 0 : h - 1) : 0
      const sh = wrapV === 1 && j !== 0 ? 1 : h
      const flipU = isMirror(wrapU) && mi % 2 !== 0
      const flipV = isMirror(wrapV) && mj % 2 !== 0
      ctx.save()
      ctx.translate((i + (flipU ? 1 : 0)) * w, (j + (flipV ? 1 : 0)) * h)
      ctx.scale(flipU ? -1 : 1, flipV ? -1 : 1)
      ctx.drawImage(image!, sx, sy, sw, sh, -e, -e, w + 2 * e, h + 2 * e)
      ctx.restore()
    }
  }
}

function checker(ctx: CanvasRenderingContext2D): CanvasPattern | string {
  if (checkerPattern) return checkerPattern
  const c = document.createElement('canvas')
  c.width = 16
  c.height = 16
  const g = c.getContext('2d')
  if (!g) return '#2a3650'
  g.fillStyle = '#2a3650'
  g.fillRect(0, 0, 16, 16)
  g.fillStyle = '#1e293f'
  g.fillRect(0, 0, 8, 8)
  g.fillRect(8, 8, 8, 8)
  checkerPattern = ctx.createPattern(c, 'repeat')
  return checkerPattern ?? '#2a3650'
}

function onWheel(e: WheelEvent): void {
  const canvas = canvasRef.value
  if (!canvas) return
  const rect = canvas.getBoundingClientRect()
  const px = e.clientX - rect.left
  const py = e.clientY - rect.top
  // 从整片密铺的四分之一大小，到一个纹素 64 像素
  const next = Math.min(Math.max(scale * Math.exp(-e.deltaY * 0.0015), fitScale / 4), 64)
  // 缩放时鼠标指着的那一点不动
  const k = next / scale
  ox = px - (px - ox) * k
  oy = py - (py - oy) * k
  scale = next
  requestDraw()
}

function onPointerDown(e: PointerEvent): void {
  const canvas = canvasRef.value
  if (!canvas || drag) return
  canvas.setPointerCapture(e.pointerId)
  drag = { id: e.pointerId, x: e.clientX, y: e.clientY, ox, oy }
  canvas.classList.add('dragging')
}

function onPointerMove(e: PointerEvent): void {
  if (!drag || e.pointerId !== drag.id) return
  ox = drag.ox + (e.clientX - drag.x)
  oy = drag.oy + (e.clientY - drag.y)
  requestDraw()
}

function onPointerUp(e: PointerEvent): void {
  if (!drag || e.pointerId !== drag.id) return
  drag = null
  canvasRef.value?.classList.remove('dragging')
}

/** UV 边的四个端点值里最小的 u、v 和最大的 u、v */
function uvRangeOf(edges: Float32Array | null): [number, number, number, number] | null {
  if (!edges || edges.length < 4) return null
  const r: [number, number, number, number] = [Infinity, Infinity, -Infinity, -Infinity]
  for (let i = 0; i + 3 < edges.length; i += 4) {
    for (let k = 0; k < 2; k++) {
      const u = edges[i + k * 2]
      const v = edges[i + k * 2 + 1]
      if (!Number.isFinite(u) || !Number.isFinite(v)) continue
      if (u < r[0]) r[0] = u
      if (u > r[2]) r[2] = u
      if (v < r[1]) r[1] = v
      if (v > r[3]) r[3] = v
    }
  }
  return Number.isFinite(r[0]) && Number.isFinite(r[2]) ? r : null
}

/**
 * 密铺盖住全部 UV，四面各再留一格：UV 不超出 0..1 时就是中间那一格和四周，3 × 3。
 */
function tileRectFor(range: [number, number, number, number] | null): TileRect {
  if (!range) return UNIT_TILES
  const axis = (min: number, max: number): [number, number] => [
    Math.max(Math.floor(min) - 1, 2 - MAX_TILES),
    Math.min(Math.ceil(max), MAX_TILES - 2),
  ]
  const [u0, u1] = axis(range[0], range[2])
  const [v0, v1] = axis(range[1], range[3])
  return { u0, u1, v0, v1 }
}

function unionTiles(a: TileRect, b: TileRect): TileRect {
  return {
    u0: Math.min(a.u0, b.u0),
    u1: Math.max(a.u1, b.u1),
    v0: Math.min(a.v0, b.v0),
    v1: Math.max(a.v1, b.v1),
  }
}

/** UV 边换成纹素坐标，和贴图画在同一套变换里 */
function buildUvPath(): void {
  uvPath = null
  const t = props.texture
  const edges = props.edges
  if (!t || !edges) return
  const p = new Path2D()
  for (let i = 0; i + 3 < edges.length; i += 4) {
    p.moveTo(edges[i] * t.width, edges[i + 1] * t.height)
    p.lineTo(edges[i + 2] * t.width, edges[i + 3] * t.height)
  }
  uvPath = p
}

watch(
  () => [props.texture, props.edges] as const,
  ([t, edges], old) => {
    const prev = old?.[0]
    const fresh = !!t && t !== prev
    if (!t) image = null
    // 密铺的大小跟着 UV 的范围走
    uvRange.value = t ? uvRangeOf(edges) : null
    const needed = tileRectFor(uvRange.value)
    // 同一张贴图的 UV 线跟着动画移动时，视野不动，密铺只往外扩，线始终落在贴图上
    tiles.value = t && prev && !fresh ? unionTiles(tiles.value, needed) : needed
    if (fresh) {
      const c = document.createElement('canvas')
      c.width = t!.width
      c.height = t!.height
      // 像素是 GPU 的存储顺序（第 0 行在 V = 0），原样放进去：画布上下翻转后正好是 V 向上
      c.getContext('2d')?.putImageData(new ImageData(new Uint8ClampedArray(t!.rgba), t!.width, t!.height), 0, 0)
      image = c
      // 每换一张贴图都复位：回到放得下整片密铺的视野
      fitView()
    }
    buildUvPath()
    requestDraw()
  },
  { immediate: true },
)

onMounted(() => {
  resize()
  if (bodyRef.value) {
    observer = new ResizeObserver(() => resize())
    observer.observe(bodyRef.value)
  }
})

onBeforeUnmount(() => {
  observer?.disconnect()
  cancelAnimationFrame(frame)
})
</script>

<style scoped>
/* 外框同模型视口：大圆角、细边框、同一个底色。图铺满整个窗口，信息浮在图上 */
.tex-inspector {
  position: relative;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  background: #192338;
}

.tex-inspector-body {
  position: relative;
  flex: 1;
  min-height: 0;
}

.tex-inspector-canvas {
  display: block;
  width: 100%;
  height: 100%;
  touch-action: none;
  cursor: grab;
}

.tex-inspector-canvas.dragging {
  cursor: grabbing;
}

/* 右上角的信息开关：与模型视口的设置按钮同一个位置、同一个样子。它压在贴图上，贴图什么颜色都有，
   所以底色比模型视口的浮层实一些（同设置菜单），浅色贴图上也看得清 */
.tex-inspector-toggle {
  position: absolute;
  top: 10px;
  right: 10px;
  z-index: 3;
  width: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0 0 1px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(24, 34, 56, 0.92);
  backdrop-filter: blur(10px);
  color: var(--text2);
  font-family: Georgia, 'Times New Roman', serif;
  font-size: 16px;
  font-style: italic;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  user-select: none;
  transition: all 0.2s var(--ease-out);
}

.tex-inspector-toggle:hover {
  color: var(--text);
  border-color: var(--accent);
}

/* 信息显示着的时候高亮，同设置按钮打开菜单时；颜色是模型视口里那个高亮在它的底色上的样子 */
.tex-inspector-toggle.active {
  background: rgba(38, 67, 106, 0.94);
  border-color: var(--accent);
  color: var(--accent);
}

/* 左下角的纹理信息：与模型视口的动作条同一个位置、同一个样子，底色同设置菜单一样实。放不下时省略，全文
   在悬停提示里；网格多到比窗口还高时在框里滚动，顶上给右上角的按钮留出一行 */
.tex-inspector-info {
  position: absolute;
  left: 10px;
  bottom: 10px;
  z-index: 3;
  max-width: calc(100% - 20px);
  max-height: calc(100% - 56px);
  overflow-x: hidden;
  overflow-y: auto;
  padding: 5px 10px 6px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(24, 34, 56, 0.92);
  backdrop-filter: blur(10px);
  color: var(--text2);
  font-size: 11px;
  line-height: 1.6;
  font-variant-numeric: tabular-nums;
}

.tex-inspector-name {
  color: var(--text);
  font-family: ui-monospace, Consolas, monospace;
  font-size: 12px;
  font-weight: 700;
  line-height: 1.5;
}

.tex-inspector-line {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 用到它的网格和槽位是标识符：等宽字体 */
.tex-inspector-use {
  font-family: ui-monospace, Consolas, monospace;
}
</style>
