<template>
  <div class="model-progress-row">
    <input
      class="model-progress"
      type="range"
      min="0"
      :max="inFrames ? lastFrame : duration || 1"
      :step="inFrames ? 1 : 0.01"
      :value="inFrames ? frame : shownTime"
      :disabled="!duration"
      aria-label="播放进度"
      @pointerdown="onPointerDown"
      @input="onInput"
      @change="endDrag"
      @pointerup="endDrag"
      @pointercancel="endDrag"
    />
    <button
      type="button"
      class="model-progress-unit"
      :disabled="!canFrame"
      :title="unitTitle"
      @click="byFrame = !byFrame"
    >
      {{ readout }}
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref } from 'vue'

/**
 * 动作条下面的播放进度条：当前动作播到哪里、一共多长。拖动时播放头停在滑块的位置，可以按住不放看某一帧，
 * 松手后从那里继续播。右边的读数可以点：按时间（秒）或按帧显示，滑块也跟着一格一帧地走。帧号来自动作
 * 数据，从 0 数到动作的最后一帧。
 *
 * 播放头由引擎/页面喂进来（`time`/`duration`/`frames`），这里只管怎么显示、怎么拨：
 * 拖动时先把位置记在本地，同时告诉外面"按住在哪儿"（`seek(at, true)`）——外面据此让播放头停在原地。
 */
const props = defineProps<{
  /** 播放头的位置，秒 */
  time: number
  /** 这个动作多长；0 表示没有动作 */
  duration: number
  /** 这个动作从第 0 帧到最后一帧一共多少帧 */
  frames: number
}>()

const emit = defineEmits<{
  /** 把播放头挪到 `seconds`；`hold` 为真时按住不放（外面要一直把播放头钉在那儿） */
  seek: [seconds: number, hold: boolean]
}>()

/** 读数和滑块按帧而不是按秒 */
const byFrame = ref(false)
/** 按住滑块时的位置（秒）；没在拖动时为 null */
const dragging = ref<number | null>(null)
/** 滑块显示的位置：拖动时跟着手走，其余时候跟着播放头 */
const shownTime = computed(() => dragging.value ?? props.time)

const lastFrame = computed(() => Math.max(props.frames - 1, 0))
const canFrame = computed(() => props.duration > 0 && props.frames > 1)
const inFrames = computed(() => byFrame.value && canFrame.value)
/** 现在显示的是第几帧 */
const frame = computed(() =>
  canFrame.value
    ? Math.min(lastFrame.value, Math.floor((shownTime.value / props.duration) * lastFrame.value + 1e-6))
    : 0,
)
const readout = computed(() => {
  if (!props.duration) return '—'
  return inFrames.value
    ? `${frame.value} / ${lastFrame.value} 帧`
    : `${shownTime.value.toFixed(2)} / ${props.duration.toFixed(2)}s`
})
const unitTitle = computed(() => {
  if (!canFrame.value) return ''
  return inFrames.value
    ? '点击按时间显示'
    : `每秒 ${Math.round(lastFrame.value / props.duration)} 帧 · 点击按帧显示`
})

function frameToTime(value: number): number {
  return (value / lastFrame.value) * props.duration
}

/** 滑块上的位置（按帧时是帧号）换成秒 */
function atSlider(value: number): number {
  return inFrames.value ? frameToTime(value) : value
}

function onPointerDown(e: PointerEvent): void {
  if (!props.duration) return
  // 在滑块外面松手也要结束拖动
  window.addEventListener('pointerup', endDrag, true)
  window.addEventListener('pointercancel', endDrag, true)
  dragging.value = atSlider(Number((e.target as HTMLInputElement).value))
  emit('seek', dragging.value, true)
}

function onInput(e: Event): void {
  if (!props.duration) return
  const at = atSlider(Number((e.target as HTMLInputElement).value))
  if (dragging.value === null) {
    // 方向键调的时候只跳过去，照常往下播
    emit('seek', at, false)
    return
  }
  // 按住拖的时候停在这个时间上
  dragging.value = at
  emit('seek', at, true)
}

function endDrag(): void {
  const at = dragging.value
  dragging.value = null
  window.removeEventListener('pointerup', endDrag, true)
  window.removeEventListener('pointercancel', endDrag, true)
  // 松手：从这儿接着播
  if (at !== null) emit('seek', at, false)
}

onBeforeUnmount(endDrag)
</script>

<style scoped>
.model-progress-row {
  display: flex;
  align-items: center;
  gap: 8px;
}

.model-progress {
  flex: 1;
  min-width: 0;
  height: 14px;
  margin: 0;
  accent-color: var(--accent);
  cursor: pointer;
}

.model-progress:disabled {
  cursor: default;
  opacity: 0.4;
}

/* 读数本身是按钮：点一下在时间和帧之间切换；宽度固定，切换时滑块不跟着伸缩 */
.model-progress-unit {
  flex: none;
  width: 72px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text2);
  font: inherit;
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
  cursor: pointer;
}

.model-progress-unit:hover:not(:disabled) {
  color: var(--text);
}

.model-progress-unit:disabled {
  cursor: default;
  opacity: 0.4;
}
</style>
