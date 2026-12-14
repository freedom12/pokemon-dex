<template>
  <div class="model-viewer">
    <canvas
      ref="canvasRef"
      class="model-canvas"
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
      <button v-if="!initError" type="button" class="model-retry-btn" @click="reload">重试</button>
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
      :axes="viewAxes"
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
      <!-- 渲染：原版 = 游戏的着色器原样；增强 = 阴影（模型自阴影 + 地面阴影）+ 同色的物理高光 + 环境反射 + 遮蔽（model3d/enhance） -->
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
              v-model.number="settings.enhanced.shadowStrength"
              type="range"
              min="0"
              max="1"
              step="0.05"
            />
            <span class="setting-val">{{ settings.enhanced.shadowStrength.toFixed(2) }}</span>
          </div>
          <div class="setting-row">
            <label>高光</label>
            <input
              v-model.number="settings.enhanced.specularStrength"
              type="range"
              min="0"
              max="1"
              step="0.05"
            />
            <span class="setting-val">{{ settings.enhanced.specularStrength.toFixed(2) }}</span>
          </div>
          <div class="setting-row">
            <label>环境反射</label>
            <input
              v-model.number="settings.enhanced.environmentReflection"
              type="range"
              min="0"
              max="1"
              step="0.05"
            />
            <span class="setting-val">{{ settings.enhanced.environmentReflection.toFixed(2) }}</span>
          </div>
          <div class="setting-row">
            <label>环境漫反射</label>
            <input
              v-model.number="settings.enhanced.environmentDiffuse"
              type="range"
              min="0"
              max="1"
              step="0.05"
            />
            <span class="setting-val">{{ settings.enhanced.environmentDiffuse.toFixed(2) }}</span>
          </div>
          <div class="setting-row">
            <label>遮蔽</label>
            <input
              v-model.number="settings.enhanced.occlusion"
              type="range"
              min="0"
              max="1"
              step="0.05"
            />
            <span class="setting-val">{{ settings.enhanced.occlusion.toFixed(2) }}</span>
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
            :class="{ active: settings.scaleMode === m.value }"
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
          <input v-model="settings.autoRotate" type="checkbox" />
          <span>自动旋转</span>
        </label>
        <label class="setting-check">
          <input v-model="settings.showGrid" type="checkbox" />
          <span>显示网格</span>
        </label>
        <label class="setting-check">
          <input v-model="settings.showSkeleton" type="checkbox" />
          <span>显示骨骼</span>
        </label>
        <button type="button" class="setting-action-btn" @click="resetCamera">重置视角</button>
      </div>

      <div class="setting-group">
        <div class="setting-title">动画</div>
        <div class="setting-row">
          <label>速度</label>
          <input
            v-model.number="settings.speed"
            type="range"
            min="0.25"
            max="2"
            step="0.05"
          />
          <span class="setting-val">{{ settings.speed.toFixed(2) }}×</span>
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
          />
          <span class="setting-val">{{ lightCoef.toFixed(2) }}</span>
        </div>
        <label class="setting-check">
          <input v-model="followCamera" type="checkbox" />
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
          :title="settings.playing ? '暂停动画' : '播放动画'"
          @click="togglePlaying"
        >
          {{ settings.playing ? '⏸' : '▶' }}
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
      <ModelProgressBar
        v-if="animations.length"
        :time="clip.time"
        :duration="clip.duration"
        :frames="clip.frames"
        @seek="onSeek"
      />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import {
  DEFAULT_ENHANCED_RENDER_SETTINGS,
  ModelViewerEngine,
  type EnhancedRenderSettings,
  type ExpressionChannelInfo,
  type LoadedModelInfo,
  type ModelScaleMode,
  type ModelViewKey,
  type ModelViewPreset,
  type ViewAxis,
  type ViewerSettings,
  type ViewerState,
} from '../model3d'
import type { PokemonModelView } from '../types'
import ModelProgressBar from './ModelProgressBar.vue'
import ModelViewGizmo from './ModelViewGizmo.vue'

/** 视角坐标系的三条轴：与引擎 `axesInView()` 的顺序一致 */
const AXES: ModelViewPreset[] = ['side', 'top', 'front']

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
  /** 模型加载失败；失败本身也写在引擎状态里，这一条是给页面自己的提示用的 */
  error: [message: string]
  /** 视口里骨骼的显隐变了（设置菜单和页面上的按钮改的是同一个设置） */
  'skeleton-change': [visible: boolean]
  /** 正在播的动作变了（下拉框、换模型时的默认动作、页面上的 api.setClip 都走这一条） */
  'clip-change': [index: number]
}>()

// ─── 偏好的读写（详情页和 /dev/model 共用一份）────────────────────────────────

/** 增强渲染的偏好存在本地 */
const RENDER_PREFERENCE_KEY = 'pokedex.modelViewer.render'

function readRenderPreference(): EnhancedRenderSettings {
  const defaults = DEFAULT_ENHANCED_RENDER_SETTINGS
  try {
    const saved = JSON.parse(localStorage.getItem(RENDER_PREFERENCE_KEY) ?? 'null')
    if (!saved || typeof saved !== 'object') return { ...defaults }
    // a strength is stored as a number from 0 to 1; anything else is the default
    const strength = (key: 'shadowStrength' | 'environmentReflection' | 'environmentDiffuse' | 'occlusion') => {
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
      occlusion: strength('occlusion'),
      environmentReflection: strength('environmentReflection'),
      environmentDiffuse: strength('environmentDiffuse'),
    }
  } catch {
    return { ...defaults }
  }
}

function saveRenderPreference(value: EnhancedRenderSettings) {
  try {
    localStorage.setItem(RENDER_PREFERENCE_KEY, JSON.stringify(value))
  } catch {
    // private mode or a full quota: the choice holds for this page only
  }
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

function saveScaleMode(mode: ModelScaleMode) {
  try {
    localStorage.setItem(SCALE_MODE_KEY, mode)
  } catch {
    // private mode or a full quota: the choice holds for this page only
  }
}

const canvasRef = ref<HTMLCanvasElement | null>(null)
/** 引擎建不起来（没有 WebGL2）时的说明：这种错重试也没用 */
const initError = ref('')
/**
 * 引擎推过来的状态：加载到哪一步、动作播到哪个、相机在哪个视角都由它说了算，
 * 页面不再各存一份再往回推。
 */
const state = shallowRef<ViewerState | null>(null)

/**
 * 页面希望的样子。整份推给引擎（`apply`），引擎逐项判断要不要真的动手，
 * 所以这里不需要为每个开关写一个"推给引擎"的回调。
 */
const settings = reactive<ViewerSettings>({
  playing: true,
  speed: 1,
  // 等模型加载完再定
  clipIndex: -1,
  looping: true,
  autoRotate: false,
  showGrid: props.initialShowGrid ?? false,
  showSkeleton: false,
  scaleMode: readScaleMode(),
  visibilityGroup: props.visibilityGroup ?? 0,
  lighting: { coefficient: 0.5, followCamera: false },
  enhanced: readRenderPreference(),
})

// ─── 从状态里派生出来的东西（模板直接用这些名字）─────────────────────────────

const modelInfo = computed(() => state.value?.model ?? null)
const animations = computed(() => modelInfo.value?.animations ?? [])
const expressions = computed(() => modelInfo.value?.expressions ?? [])
/** 当前视角；平滑转到某个视角的过程里给的是目的地，高亮不闪 */
const currentView = computed<ModelViewKey | null>(() => state.value?.viewKey ?? null)
const loading = computed(() => state.value?.status === 'loading')
const loadError = computed(() =>
  initError.value || (state.value?.status === 'error' ? (state.value.error ?? '模型加载失败') : ''),
)
const enhancedRender = computed(() => settings.enhanced.enabled)
const selectedClip = computed(() => settings.clipIndex)

/** 光照只控制这两项；其余保持引擎当前的值（`lighting` 是 Partial） */
const lightCoef = computed({
  get: () => settings.lighting.coefficient ?? 0.5,
  set: (value: number) => {
    settings.lighting.coefficient = value
  },
})
const followCamera = computed({
  get: () => settings.lighting.followCamera ?? false,
  set: (value: boolean) => {
    settings.lighting.followCamera = value
  },
})

const showSettings = ref(false)
const settingsBtnRef = ref<HTMLButtonElement | null>(null)
const settingsPopRef = ref<HTMLElement | null>(null)
/** 表情滑块的位置：-1 是关，其余是通道里的第几个图案（按需单独推给引擎，不进设置） */
const exprValues = reactive<Record<number, number>>({})

// ─── 每帧喂给组件的纯数据：视角坐标轴与播放头 ─────────────────────────────────

/** 三条轴在相机里的方向；引擎每帧算好，这里抄一份给坐标系（在组件外改，组件不用知道引擎） */
const viewAxes = reactive<ViewAxis[]>(AXES.map((key) => ({ key, x: 0, y: 0, depth: 0 })))
/** 播放头：位置、动作时长、动作的帧数 */
const clip = reactive({ time: 0, duration: 0, frames: 0 })
/** 按住进度条时播放头要停在这儿（秒）；没按住时为 null */
let pinnedTime: number | null = null

function syncViewAxes(engine: ModelViewerEngine) {
  // 按 key 对上而不是按位置：引擎那边的顺序变了这里也不会画错
  for (const source of engine.axesInView()) {
    const target = viewAxes.find((axis) => axis.key === source.key)
    if (!target) continue
    target.x = source.x
    target.y = source.y
    target.depth = source.depth
  }
}

function syncClipTime(engine: ModelViewerEngine) {
  if (pinnedTime !== null) {
    // 每帧都拨回来：动作照常在播，播放头却不往前走
    engine.setClipTime(pinnedTime)
    return
  }
  const time = engine.getClipTime()
  clip.time = time?.time ?? 0
  clip.duration = time?.duration ?? 0
  clip.frames = time?.frames ?? 0
}

/** 进度条把播放头挪到某处；`hold` 为真时按住不放，每帧钉在这儿 */
function onSeek(seconds: number, hold: boolean) {
  pinnedTime = hold ? seconds : null
  clip.time = seconds
  engine?.setClipTime(seconds)
}

let engine: ModelViewerEngine | null = null

/** 换模型、换缩放时相机保不保持角度：这要页面才知道（`keep-view`） */
function keepOrientation(): boolean {
  return !!props.keepView && !!modelInfo.value
}

async function loadCurrentModel(name: string) {
  if (!engine || !name) return
  const keep = keepOrientation()
  try {
    const info = await engine.loadModel(name, props.modelView ?? null, keep)
    // 被后面那次加载取代了，或者引擎已经释放：什么都不用做
    if (!info) return
    // 换了模型：动作回到它的默认动作，可选部件回到 props 指定的那组
    settings.clipIndex = info.defaultClipIndex
    settings.visibilityGroup = props.visibilityGroup ?? 0
    settings.playing = true
    // 表情回到"关"：旧模型留下的滑块位置对新模型没有意义
    for (const key of Object.keys(exprValues)) delete exprValues[Number(key)]
    for (const channel of info.expressions) exprValues[channel.layerIndex] = -1
    // 引擎换模型时回到了初始状态：把页面这一份设置重新落上去（幂等）
    engine.apply(settings, { keepOrientation: keep })
    emit('loaded', info)
  } catch (err) {
    // 引擎已经把自己的状态写成 error，这里只通知页面
    emit('error', err instanceof Error ? err.message : '模型加载失败')
  }
}

function reload() {
  if (props.modelName) loadCurrentModel(props.modelName)
}

function togglePlaying() {
  settings.playing = !settings.playing
}

function onClipChange(e: Event) {
  settings.clipIndex = Number((e.target as HTMLSelectElement).value)
}

function onExprInput(expr: ExpressionChannelInfo, e: Event) {
  const k = Number((e.target as HTMLInputElement).value)
  exprValues[expr.layerIndex] = k
  engine?.setExpression(expr.layerIndex, expr.clipIndex, k < 0 ? null : expr.steps[k])
}

// 明确选一个视角：相机从现在的位置平滑转过去，而不是跳过去
function resetCamera() {
  engine?.frameModel(true)
}

function showView(key: ModelViewKey) {
  if (key === 'default') engine?.frameModel(true)
  else engine?.viewFrom(key, true)
}

function setEnhancedRender(enabled: boolean) {
  settings.enhanced.enabled = enabled
}

function setScaleMode(mode: ModelScaleMode) {
  settings.scaleMode = mode
}

/** 按下菜单和设置按钮以外的地方就收起菜单；那一下点击照常起作用 */
function onDocumentPointerDown(e: PointerEvent) {
  const target = e.target as Node | null
  if (!target || settingsPopRef.value?.contains(target) || settingsBtnRef.value?.contains(target)) return
  showSettings.value = false
}

// 设置菜单里勾选"显示骨骼"和页面上的按钮是同一个设置：报了错页面就不会各存一份
watch(
  () => settings.showSkeleton,
  (visible) => emit('skeleton-change', visible),
)

// 正在播的动作也只认 settings 这一份：下拉框、换模型时的默认动作、页面的 api.setClip 都报给外面
watch(
  () => settings.clipIndex,
  (index) => emit('clip-change', index),
)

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

// ─── 生命周期 ────────────────────────────────────────────────────────────────

let stopStateChange = () => {}
let stopSettings = () => {}
let stopPreferences = () => {}
let stopFrames = () => {}

onMounted(() => {
  if (!canvasRef.value) return
  try {
    engine = new ModelViewerEngine(canvasRef.value, {
      backgroundColor: '#192338',
      showGrid: settings.showGrid,
      viewDirection: props.frontView ? [0, 0, 1] : undefined,
      autoRotate: settings.autoRotate,
      lighting: settings.lighting,
      scaleMode: settings.scaleMode,
      // 增强渲染由引擎构造和释放，页面只给设置
      enhanced: settings.enhanced,
    })
  } catch (err) {
    initError.value = err instanceof Error ? err.message : '无法初始化 WebGL2 渲染器'
    emit('error', initError.value)
    return
  }
  stopStateChange = engine.onStateChange((next) => {
    state.value = next
  })
  // 视角坐标系和播放头每帧都要跟着：引擎算好，这里抄成纯数据交给组件
  stopFrames = engine.onFrame(() => {
    if (!engine) return
    if (props.viewGizmo) syncViewAxes(engine)
    syncClipTime(engine)
  })
  engine.apply(settings, { keepOrientation: keepOrientation() })
  // 任何一个设置变了都整份推一遍；引擎逐项判断，没变的不动
  stopSettings = watch(settings, () => engine?.apply(settings, { keepOrientation: keepOrientation() }), {
    deep: true,
  })
  stopPreferences = watch([() => settings.enhanced, () => settings.scaleMode], ([enhanced, mode]) => {
    saveRenderPreference(enhanced)
    saveScaleMode(mode)
  }, { deep: true })
  if (props.modelName) loadCurrentModel(props.modelName)
})

watch(
  () => [props.modelName, props.modelView] as const,
  ([name, view], [prevName, prevView]) => {
    if (!engine || !name) return
    if (name !== prevName) loadCurrentModel(name)
    else if (view !== prevView) {
      // only the look-at hints changed: the camera keeps its angle or goes back to the default view
      engine.setModelView(view ?? null, keepOrientation())
    }
  },
)

// 同一个模型换一组部件不需要重新加载
watch(
  () => props.visibilityGroup,
  (group) => {
    settings.visibilityGroup = group ?? 0
  },
)

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', onDocumentPointerDown, true)
  stopStateChange()
  stopSettings()
  stopPreferences()
  stopFrames()
  // 引擎连同它持有的增强渲染一起释放
  engine?.dispose()
  engine = null
})

/**
 * 交给页面的接口，只暴露一个 `api` 对象：页面拿 ref 后按 `viewerRef.value?.api.xxx()` 调，
 * 以后往里加接口不必在页面那一层再补一遍透传。方法都经过 `engine` 的空值检查：
 * 还没挂上引擎（或已经释放）时什么也不做，返回的函数照样能调用。
 */
const api = {
  /** 每渲染完一帧调用一次 `fn`，直到调用返回的函数被调用；给需要跟着模型当前状态刷新的页面用 */
  onFrame(fn: () => void): () => void {
    return engine ? engine.onFrame(fn) : () => {}
  },

  /** 只看这些 submesh（键 `mesh:slot`，见 `LoadedModelInfo.parts[].slots`）；null 恢复全部。没有模型时什么也不做 */
  setIsolatedSlots(slots: { part: number; slot: number }[] | null): void {
    engine?.setIsolatedSlots(slots)
  },

  /** 视口里显示/隐藏骨骼；和设置菜单里的开关是同一个设置，改完会发 `skeleton-change` */
  setSkeletonVisible(visible: boolean): void {
    settings.showSkeleton = visible
  },

  /** 高亮一根骨骼（节点下标，见 `LoadedModelInfo.nodes`）；null 取消 */
  setBoneHighlight(index: number | null): void {
    engine?.setBoneHighlight(index)
  },

  /** 切到某个动作（`LoadedModelInfo.clips` 里的下标，通常用 `animations` 里那些可播的）；换完会发 `clip-change` */
  setClip(index: number): void {
    settings.clipIndex = index
  },
}

defineExpose({ api })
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

/* 圆面比方框小 1.5px：方框离边 8.5px，圆面离边 10px，和其它控制器一样 */
.model-view-gizmo {
  position: absolute;
  right: 8.5px;
  bottom: 8.5px;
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

/* 四个角的控制器鼠标移入视口才显示；按住拖出视口时保持显示，触屏始终显示 */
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
