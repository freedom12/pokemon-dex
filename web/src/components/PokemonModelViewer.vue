<template>
  <div class="model-viewer">
    <canvas
      ref="canvasRef"
      class="model-canvas"
      @pointerdown="currentView = null"
      @dblclick="setEnhancedRender(!enhancedRender)"
    ></canvas>

    <!-- 加载状态 -->
    <div v-if="loading" class="model-overlay">
      <div class="model-spinner"></div>
      <div class="model-status-text">正在加载 3D 模型...</div>
    </div>

    <!-- 错误状态 -->
    <div v-else-if="loadError" class="model-overlay model-error">
      <div class="model-status-text">{{ loadError }}</div>
      <button type="button" class="model-retry-btn" @click="reload">重试</button>
    </div>

    <!-- 左上角异色切换 -->
    <div v-if="hasShiny && !loadError" class="model-top-left-bar model-corner">
      <button
        type="button"
        class="model-shiny-btn"
        :class="{ active: shiny }"
        title="切换普通/异色模型"
        @click="emit('update:shiny', !shiny)"
      >
        ★ 异色
      </button>
    </div>

    <!-- 视角坐标系：原点是默认视角，坐标轴是对应视角 -->
    <ModelViewGizmo
      v-if="viewGizmo && modelInfo && !loadError"
      class="model-view-gizmo model-corner"
      :engine="engineRef"
      :view="currentView"
      @select="showView"
    />

    <!-- 右上角设置入口 -->
    <div v-if="!loadError" class="model-top-bar model-corner">
      <button
        ref="settingsBtnRef"
        type="button"
        class="model-icon-btn"
        :class="{ active: showSettings }"
        title="设置"
        @click="showSettings = !showSettings"
      >
        ⚙
      </button>
    </div>

    <!-- 设置菜单：点菜单和设置按钮以外的地方会收起 -->
    <div v-if="showSettings && !loadError" ref="settingsPopRef" class="model-settings-pop model-corner">
      <!-- 渲染：原版 = 游戏的着色器原样；增强 = 阴影（模型自阴影 + 地面阴影）+ 同色的物理高光 + 边缘光 + 遮蔽（model3d/enhance） -->
      <div class="setting-group">
        <div class="setting-title">渲染</div>
        <div class="setting-seg">
          <button
            type="button"
            class="setting-seg-btn"
            :class="{ active: !enhancedRender }"
            @click="setEnhancedRender(false)"
          >
            原版
          </button>
          <button
            type="button"
            class="setting-seg-btn"
            :class="{ active: enhancedRender }"
            @click="setEnhancedRender(true)"
          >
            增强
          </button>
        </div>
        <div class="setting-hint">双击模型也可切换</div>
        <template v-if="enhancedRender">
          <div class="setting-row">
            <label>阴影</label>
            <input
              v-model.number="shadowStrength"
              type="range"
              min="0"
              max="1"
              step="0.05"
              @input="onEnhanceChange"
            />
            <span class="setting-val">{{ shadowStrength.toFixed(2) }}</span>
          </div>
          <div class="setting-row">
            <label>高光</label>
            <input
              v-model.number="specularStrength"
              type="range"
              min="0"
              max="1"
              step="0.05"
              @input="onEnhanceChange"
            />
            <span class="setting-val">{{ specularStrength.toFixed(2) }}</span>
          </div>
          <div class="setting-row">
            <label>边缘光</label>
            <input
              v-model.number="rimLight"
              type="range"
              min="0"
              max="1"
              step="0.05"
              @input="onEnhanceChange"
            />
            <span class="setting-val">{{ rimLight.toFixed(2) }}</span>
          </div>
          <div class="setting-row">
            <label>遮蔽</label>
            <input
              v-model.number="occlusion"
              type="range"
              min="0"
              max="1"
              step="0.05"
              @input="onEnhanceChange"
            />
            <span class="setting-val">{{ occlusion.toFixed(2) }}</span>
          </div>
        </template>
      </div>

      <!-- 缩放：原始 = 固定机位，模型按真实大小；适合 = 原游戏查看器的取景；自动 = 按包围盒放进视口。
           说明放在按钮的悬停提示里 -->
      <div class="setting-group">
        <div class="setting-title">缩放</div>
        <div class="setting-seg">
          <button
            v-for="m in SCALE_MODES"
            :key="m.value"
            type="button"
            class="setting-seg-btn"
            :class="{ active: scaleMode === m.value }"
            :title="m.hint"
            @click="setScaleMode(m.value)"
          >
            {{ m.label }}
          </button>
        </div>
      </div>

      <div class="setting-group">
        <div class="setting-title">视图</div>
        <label class="setting-check">
          <input v-model="autoRotate" type="checkbox" @change="onAutoRotateChange" />
          <span>自动旋转</span>
        </label>
        <label class="setting-check">
          <input v-model="showGrid" type="checkbox" @change="onGridChange" />
          <span>显示网格</span>
        </label>
        <label class="setting-check">
          <input v-model="showSkeleton" type="checkbox" @change="onSkeletonChange" />
          <span>显示骨骼</span>
        </label>
        <button type="button" class="setting-action-btn" @click="resetCamera">重置视角</button>
      </div>

      <div class="setting-group">
        <div class="setting-title">动画</div>
        <div class="setting-row">
          <label>速度</label>
          <input
            v-model.number="speed"
            type="range"
            min="0.25"
            max="2"
            step="0.05"
            @input="onSpeedChange"
          />
          <span class="setting-val">{{ speed.toFixed(2) }}×</span>
        </div>

        <template v-for="expr in expressions" :key="expr.layerIndex">
          <div class="setting-row">
            <label :title="expr.label">{{ expr.label }}</label>
            <input
              type="range"
              min="-1"
              :max="expr.steps.length - 1"
              step="1"
              :value="exprValues[expr.layerIndex] ?? -1"
              @input="onExprInput(expr, $event)"
            />
            <span class="setting-val">{{
              (exprValues[expr.layerIndex] ?? -1) < 0 ? '关' : exprValues[expr.layerIndex]
            }}</span>
          </div>
        </template>
      </div>

      <div class="setting-group">
        <div class="setting-title">光照</div>
        <div class="setting-row">
          <label>明暗对比</label>
          <input
            v-model.number="lightCoef"
            type="range"
            min="0"
            max="1"
            step="0.05"
            @input="onLightChange"
          />
          <span class="setting-val">{{ lightCoef.toFixed(2) }}</span>
        </div>
        <label class="setting-check">
          <input v-model="followCamera" type="checkbox" @change="onLightChange" />
          <span>光源跟随视角</span>
        </label>
      </div>

      <div class="setting-footer">
        <span v-if="modelInfo" class="setting-meta">
          {{ modelInfo.tris.toLocaleString() }} 三角面
        </span>
        <button type="button" class="setting-shot-btn" @click="takeScreenshot">保存截图</button>
      </div>
    </div>

    <!-- 底部动作控制条：模型有动作时和右下角的坐标系一样高，控制行下面是播放进度条 -->
    <div
      v-if="modelInfo && !loading && !loadError"
      class="model-bottom-bar model-corner"
      :class="{ tall: animations.length > 0 }"
    >
      <div class="model-bottom-row">
        <button
          type="button"
          class="model-ctrl-btn"
          :title="playing ? '暂停动画' : '播放动画'"
          @click="togglePlaying"
        >
          {{ playing ? '⏸' : '▶' }}
        </button>
        <select
          v-if="animations.length"
          :value="selectedClip"
          class="model-anim-select"
          aria-label="选择动作"
          @change="onClipChange"
        >
          <option v-for="a in animations" :key="a.index" :value="a.index">
            {{ a.name }} ({{ a.duration.toFixed(1) }}s{{ a.loop ? ' ↻' : '' }})
          </option>
          <option :value="-1">绑定姿势 (Bind Pose)</option>
        </select>
        <span v-else class="model-no-anim">静态模型</span>
      </div>
      <ModelProgressBar v-if="animations.length" :engine="engineRef" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import {
  DEFAULT_ENHANCED_RENDER_SETTINGS,
  EnhancedRender,
  ModelViewerEngine,
  type AnimationItemInfo,
  type EnhancedRenderSettings,
  type ExpressionChannelInfo,
  type LoadedModelInfo,
  type ModelScaleMode,
  type ModelViewKey,
} from '../model3d'
import type { PokemonModelView } from '../types'
import ModelProgressBar from './ModelProgressBar.vue'
import ModelViewGizmo from './ModelViewGizmo.vue'

const props = defineProps<{
  modelName: string
  modelView?: PokemonModelView | null
  hasShiny?: boolean
  shiny?: boolean
  /** 初始是否显示地面网格，之后可在设置菜单里切换 */
  initialShowGrid?: boolean
  /** 默认相机正对模型正面平视，而不是略带俯角的 3/4 视角 */
  frontView?: boolean
  /** 右下角显示视角坐标系：点原点回默认视角，点坐标轴转到对应视角 */
  viewGizmo?: boolean
  /** 换模型时保留相机的角度；注视点和距离按新模型重新取景 */
  keepView?: boolean
  /** 显示模型的哪一组可选部件（如霜奶仙的糖饰）；游戏里始终是第 0 组 */
  visibilityGroup?: number
}>()

const emit = defineEmits<{
  'update:shiny': [value: boolean]
  /** 模型加载完成：带出模型信息（含贴图），供检查页面使用 */
  loaded: [info: LoadedModelInfo]
}>()

const canvasRef = ref<HTMLCanvasElement | null>(null)
const loading = ref(false)
const loadError = ref('')
const modelInfo = ref<LoadedModelInfo | null>(null)
const animations = ref<AnimationItemInfo[]>([])
const expressions = ref<ExpressionChannelInfo[]>([])
const exprValues = reactive<Record<number, number>>({})

const selectedClip = ref(-1)
const playing = ref(true)
const speed = ref(1)
const autoRotate = ref(false)
const showGrid = ref(props.initialShowGrid ?? false)
const showSkeleton = ref(false)
const showSettings = ref(false)
const settingsBtnRef = ref<HTMLButtonElement | null>(null)
const settingsPopRef = ref<HTMLElement | null>(null)
const lightCoef = ref(0.5)
// 光源默认固定在世界里，和原游戏查看器一样；勾上才跟着视角转
const followCamera = ref(false)

/** 增强渲染的偏好存在本地，详情页和 /dev/model 共用 */
const RENDER_PREFERENCE_KEY = 'pokedex.modelViewer.render'

function readRenderPreference(): EnhancedRenderSettings {
  const defaults = DEFAULT_ENHANCED_RENDER_SETTINGS
  try {
    const saved = JSON.parse(localStorage.getItem(RENDER_PREFERENCE_KEY) ?? 'null')
    if (!saved || typeof saved !== 'object') return defaults
    // a strength is stored as a number from 0 to 1; anything else is the default
    const strength = (key: 'shadowStrength' | 'rimLight' | 'occlusion') => {
      const value = saved[key]
      return typeof value === 'number' && value >= 0 && value <= 1 ? value : defaults[key]
    }
    const specular = saved.specularStrength
    return {
      enabled: saved.enabled === true,
      shadowStrength: strength('shadowStrength'),
      // 早先存的是“PBR 高光”开关：关着的当作高光 0，开着的是现在的默认强度
      specularStrength:
        typeof specular === 'number' && specular >= 0 && specular <= 1
          ? specular
          : saved.pbrSpecular === false
            ? 0
            : defaults.specularStrength,
      rimLight: strength('rimLight'),
      occlusion: strength('occlusion'),
    }
  } catch {
    return defaults
  }
}

const renderPreference = readRenderPreference()
const enhancedRender = ref(renderPreference.enabled)
const shadowStrength = ref(renderPreference.shadowStrength)
const specularStrength = ref(renderPreference.specularStrength)
const rimLight = ref(renderPreference.rimLight)
const occlusion = ref(renderPreference.occlusion)
let enhance: EnhancedRender | null = null

function enhancedRenderSettings(): EnhancedRenderSettings {
  return {
    enabled: enhancedRender.value,
    shadowStrength: shadowStrength.value,
    specularStrength: specularStrength.value,
    rimLight: rimLight.value,
    occlusion: occlusion.value,
  }
}

/** 选中的视角；用户自己拖动模型后不再高亮 */
const currentView = ref<ModelViewKey | null>('default')

/** 自动旋转时模型一直在转，没有哪个视角算选中 */
function markCurrentView(key: ModelViewKey | null) {
  currentView.value = autoRotate.value ? null : key
}

let engine: ModelViewerEngine | null = null
/** The same engine for the template (the view gizmo follows it frame by frame) */
const engineRef = shallowRef<ModelViewerEngine | null>(null)

async function loadCurrentModel(name: string) {
  if (!engine || !name) return
  loading.value = true
  loadError.value = ''
  try {
    // a model is on show already and the page wants its angle kept for the next one
    const keep = !!props.keepView && !!modelInfo.value
    const info = await engine.loadModel(name, props.modelView ?? null, keep)
    if (!info) return // superseded by newer load or disposed
    modelInfo.value = info
    animations.value = info.animations
    expressions.value = info.expressions
    for (const key of Object.keys(exprValues)) delete exprValues[Number(key)]
    for (const ch of info.expressions) exprValues[ch.layerIndex] = -1
    engine.setVisibilityGroup(props.visibilityGroup ?? 0)
    selectedClip.value = info.defaultClipIndex
    playing.value = true
    engine.setPlaying(true)
    engine.setSpeed(speed.value)
    // the kept angle still highlights the standard view it is on, if any
    markCurrentView(keep ? engine.currentViewKey() : 'default')
    emit('loaded', info)
  } catch (err) {
    loadError.value = err instanceof Error ? `模型加载失败：${err.message}` : '模型加载失败'
  } finally {
    loading.value = false
  }
}

function reload() {
  if (props.modelName) loadCurrentModel(props.modelName)
}

function togglePlaying() {
  playing.value = !playing.value
  engine?.setPlaying(playing.value)
}

function onClipChange(e: Event) {
  const val = Number((e.target as HTMLSelectElement).value)
  selectedClip.value = val
  engine?.playClip(val)
}

function onSpeedChange() {
  engine?.setSpeed(speed.value)
}

function onExprInput(expr: ExpressionChannelInfo, e: Event) {
  const k = Number((e.target as HTMLInputElement).value)
  exprValues[expr.layerIndex] = k
  engine?.setExpression(expr.layerIndex, expr.clipIndex, k < 0 ? null : expr.steps[k])
}

function onAutoRotateChange() {
  engine?.setAutoRotate(autoRotate.value)
  if (autoRotate.value) currentView.value = null
}

function onGridChange() {
  engine?.setShowGrid(showGrid.value)
}

// 两处都是明确选一个视角：相机从现在的位置平滑转过去，而不是跳过去
function resetCamera() {
  markCurrentView('default')
  engine?.frameModel(true)
}

function showView(key: ModelViewKey) {
  markCurrentView(key)
  if (key === 'default') engine?.frameModel(true)
  else engine?.viewFrom(key, true)
}

function onSkeletonChange() {
  engine?.setShowSkeleton(showSkeleton.value)
}

function onLightChange() {
  engine?.applyLightingSettings({
    coefficient: lightCoef.value,
    followCamera: followCamera.value,
  })
}

function onEnhanceChange() {
  enhance?.configure(enhancedRenderSettings())
  try {
    localStorage.setItem(RENDER_PREFERENCE_KEY, JSON.stringify(enhancedRenderSettings()))
  } catch {
    // private mode or a full quota: the choice holds for this page only
  }
}

function setEnhancedRender(enabled: boolean) {
  enhancedRender.value = enabled
  onEnhanceChange()
}

/** 缩放模式的偏好也存在本地，同样两处共用；缺省是原游戏查看器的取景 */
const SCALE_MODE_KEY = 'pokedex.modelViewer.scale'

const SCALE_MODES: { value: ModelScaleMode; label: string; hint: string }[] = [
  { value: 'original', label: '原始', hint: '固定机位，按真实体型显示，大的会超出视口' },
  { value: 'fit', label: '适合', hint: '原游戏查看器的取景：按主数据的缩放放进固定机位' },
  { value: 'auto', label: '自动', hint: '按默认动作全程的包围盒，放大到刚好放进视口' },
]

function readScaleMode(): ModelScaleMode {
  try {
    const saved = localStorage.getItem(SCALE_MODE_KEY)
    return SCALE_MODES.find((m) => m.value === saved)?.value ?? 'fit'
  } catch {
    // 读不了本地存储：用缺省
    return 'fit'
  }
}

const scaleMode = ref<ModelScaleMode>(readScaleMode())

function setScaleMode(mode: ModelScaleMode) {
  if (mode === scaleMode.value) return
  scaleMode.value = mode
  try {
    localStorage.setItem(SCALE_MODE_KEY, mode)
  } catch {
    // private mode or a full quota: the choice holds for this page only
  }
  if (!engine) return
  // 换一种缩放就是重新取景：保留角度或回到默认视角，和换模型时一样
  const keep = !!props.keepView && !!modelInfo.value
  markCurrentView(keep ? engine.currentViewKey() : 'default')
  engine.setScaleMode(mode, keep)
}

/** 按下菜单和设置按钮以外的地方就收起菜单；那一下点击照常起作用 */
function onDocumentPointerDown(e: PointerEvent) {
  const target = e.target as Node | null
  if (!target || settingsPopRef.value?.contains(target) || settingsBtnRef.value?.contains(target)) return
  showSettings.value = false
}

watch(showSettings, (open) => {
  // 捕获阶段：画布等元素自己处理按下事件时不会拦掉这一次
  if (open) document.addEventListener('pointerdown', onDocumentPointerDown, true)
  else document.removeEventListener('pointerdown', onDocumentPointerDown, true)
})

function takeScreenshot() {
  if (!engine) return
  const a = document.createElement('a')
  a.download = `${props.modelName || 'pokemon'}.png`
  a.href = engine.captureScreenshotDataUrl()
  a.click()
}

onMounted(() => {
  if (!canvasRef.value) return
  try {
    enhance = new EnhancedRender()
    enhance.configure(enhancedRenderSettings())
    engine = new ModelViewerEngine(canvasRef.value, {
      backgroundColor: '#192338',
      showGrid: showGrid.value,
      viewDirection: props.frontView ? [0, 0, 1] : undefined,
      autoRotate: autoRotate.value,
      lighting: {
        coefficient: lightCoef.value,
        followCamera: followCamera.value,
      },
      extension: enhance,
      scaleMode: scaleMode.value,
    })
    engineRef.value = engine
  } catch (err) {
    enhance?.dispose()
    enhance = null
    loadError.value = err instanceof Error ? err.message : '无法初始化 WebGL2 渲染器'
    return
  }
  if (props.modelName) loadCurrentModel(props.modelName)
})

watch(
  () => [props.modelName, props.modelView] as const,
  ([name, view], [prevName, prevView]) => {
    if (!engine || !name) return
    if (name !== prevName) loadCurrentModel(name)
    else if (view !== prevView) {
      // only the look-at hints changed: the camera keeps its angle or goes back to the default view
      const keep = !!props.keepView
      if (keep) markCurrentView(engine.currentViewKey())
      else markCurrentView('default')
      engine.setModelView(view ?? null, keep)
    }
  },
)

// 同一个模型换一组部件不需要重新加载
watch(
  () => props.visibilityGroup,
  (group) => engine?.setVisibilityGroup(group ?? 0),
)

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  enhance?.dispose()
  enhance = null
  engine?.dispose()
  engine = null
  engineRef.value = null
})

/** 每渲染完一帧调用一次 `fn`，直到调用返回的函数被调用；给需要跟着模型当前状态刷新的页面用 */
function onFrame(fn: () => void): () => void {
  return engine ? engine.onFrame(fn) : () => {}
}

defineExpose({ onFrame })
</script>

<style scoped>
.model-viewer {
  position: relative;
  width: 100%;
  height: 100%;
  border-radius: var(--radius-lg);
  overflow: hidden;
  border: 1px solid var(--border);
  background: #192338;
  user-select: none;
}

.model-canvas {
  display: block;
  width: 100%;
  height: 100%;
  cursor: grab;
  touch-action: none;
}

.model-canvas:active {
  cursor: grabbing;
}

.model-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 20px;
  background: rgba(20, 27, 45, 0.72);
  backdrop-filter: blur(4px);
  z-index: 4;
  text-align: center;
}

.model-spinner {
  width: 30px;
  height: 30px;
  border: 3px solid rgba(var(--accent-rgb), 0.25);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: model-spin 0.8s linear infinite;
}

@keyframes model-spin {
  to {
    transform: rotate(360deg);
  }
}

.model-status-text {
  font-size: 13px;
  color: var(--text2);
  max-width: 320px;
  word-break: break-word;
}

.model-error .model-status-text {
  color: #f87171;
}

.model-retry-btn {
  padding: 6px 16px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--border-hover);
  background: var(--card);
  color: var(--text);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  transition: all 0.2s var(--ease-out);
}

.model-retry-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.model-top-left-bar {
  position: absolute;
  top: 10px;
  left: 10px;
  display: flex;
  gap: 6px;
  z-index: 3;
}

.model-shiny-btn {
  height: 30px;
  padding: 0 11px;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(20, 27, 45, 0.72);
  backdrop-filter: blur(6px);
  color: var(--text2);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.2s var(--ease-out);
}

.model-shiny-btn:hover {
  color: var(--accent-warm);
  border-color: var(--accent-warm);
}

.model-shiny-btn.active {
  background: rgba(var(--accent-warm-rgb), 0.24);
  border-color: var(--accent-warm);
  color: var(--accent-warm);
}

/* 视角坐标系贴在右下角。坐标系的圆面比它的方框小 2px */
.model-view-gizmo {
  position: absolute;
  right: 6px;
  bottom: 6px;
  z-index: 3;
}

.model-top-bar {
  position: absolute;
  top: 10px;
  right: 10px;
  display: flex;
  gap: 6px;
  z-index: 3;
}

.model-icon-btn {
  width: 30px;
  height: 30px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  border: 1px solid rgba(255, 255, 255, 0.14);
  background: rgba(20, 27, 45, 0.72);
  backdrop-filter: blur(6px);
  color: var(--text2);
  font-size: 14px;
  cursor: pointer;
  transition: all 0.2s var(--ease-out);
}

.model-icon-btn:hover {
  color: var(--text);
  border-color: var(--accent);
}

.model-icon-btn.active {
  background: rgba(var(--accent-rgb), 0.25);
  border-color: var(--accent);
  color: var(--accent);
}

.model-settings-pop {
  position: absolute;
  top: 48px;
  right: 10px;
  width: 224px;
  padding: 10px 12px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: rgba(24, 34, 56, 0.92);
  backdrop-filter: blur(10px);
  box-shadow: var(--shadow-md);
  z-index: 5;
  display: flex;
  flex-direction: column;
  gap: 8px;
  font-size: 12px;
  max-height: calc(100% - 58px);
  overflow-y: auto;
}

.setting-row {
  display: grid;
  grid-template-columns: 58px 1fr 34px;
  gap: 6px;
  align-items: center;
}

.setting-row label {
  color: var(--text2);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.setting-row input[type='range'] {
  width: 100%;
  accent-color: var(--accent);
}

.setting-val {
  text-align: right;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}

.setting-group {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.setting-group + .setting-group {
  padding-top: 8px;
  border-top: 1px solid var(--border);
}

/* 渲染方式的两段开关：与详情页“图片 / 模型”的开关同一个样子 */
.setting-seg {
  display: flex;
  padding: 3px;
  border-radius: var(--radius-pill);
  background: var(--bg2);
  border: 1px solid var(--border);
}

.setting-seg-btn {
  flex: 1;
  padding: 4px 0;
  border: none;
  border-radius: var(--radius-pill);
  background: transparent;
  color: var(--text2);
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.2s var(--ease-out);
}

.setting-seg-btn:hover {
  color: var(--text);
}

.setting-seg-btn.active {
  background: var(--accent);
  color: #fff;
}

.setting-title {
  font-size: 11px;
  font-weight: 700;
  color: var(--text2);
}

.setting-hint {
  font-size: 11px;
  color: var(--text2);
  text-align: center;
}

.setting-check {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text2);
  cursor: pointer;
}

.setting-check input {
  accent-color: var(--accent);
}

.setting-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 6px;
  border-top: 1px solid var(--border);
}

.setting-meta {
  color: var(--text2);
  font-size: 11px;
}

.setting-action-btn,
.setting-shot-btn {
  padding: 3px 10px;
  border-radius: 6px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text);
  font-size: 11px;
  cursor: pointer;
  transition: all 0.2s var(--ease-out);
}

.setting-action-btn {
  width: 100%;
  height: 26px;
}

.setting-action-btn:hover,
.setting-shot-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}

/* 动作条是固定长度，贴在左下角；窗口很窄时缩短，给右下角的坐标系让出位置 */
.model-bottom-bar {
  position: absolute;
  left: 10px;
  bottom: 10px;
  width: 240px;
  max-width: calc(100% - 100px);
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 10px;
  padding: 6px 8px;
  border-radius: 10px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  background: rgba(20, 27, 45, 0.72);
  backdrop-filter: blur(8px);
  z-index: 3;
}

/* 带进度条时和右下角的坐标系一样高，底边也对齐 */
.model-bottom-bar.tall {
  bottom: 6px;
  height: 72px;
}

.model-bottom-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.model-ctrl-btn {
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text);
  font-size: 12px;
  cursor: pointer;
  transition: all 0.2s var(--ease-out);
}

.model-ctrl-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.model-anim-select {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text);
  font-size: 12px;
  outline: none;
  cursor: pointer;
}

.model-anim-select:focus {
  border-color: var(--accent);
}

.model-no-anim {
  font-size: 12px;
  color: var(--text2);
}

/* 四个角的控制器（左上异色、右上设置和它的菜单、左下动作条、右下坐标系）平时不显示，鼠标移入视口才淡入；
   在视口里按下还没松开时（比如拖着模型转出了视口）也保持显示。触屏没有“移入”，始终显示 */
@media (hover: hover) {
  .model-corner {
    opacity: 0;
    visibility: hidden;
    transition:
      opacity 0.2s var(--ease-out),
      visibility 0.2s;
  }

  .model-viewer:is(:hover, :active) .model-corner {
    opacity: 1;
    visibility: visible;
  }
}
</style>
