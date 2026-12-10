<template>
  <div class="model-progress-row">
    <input
      class="model-progress"
      type="range"
      min="0"
      :max="inFrames ? lastFrame : duration || 1"
      :step="inFrames ? 1 : 0.01"
      :value="inFrames ? frame : time"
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
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { ModelViewerEngine } from '../model3d'

/**
 * 动作条下面的播放进度条：当前动作播到哪里、一共多长。拖动时播放头停在滑块的位置，可以按住不放看某一帧，
 * 松手后从那里继续播。右边的读数可以点：按时间（秒）或按帧显示，滑块也跟着一格一帧地走。帧号来自动作
 * 数据，从 0 数到动作的最后一帧。
 */
const props = defineProps<{
  engine: ModelViewerEngine | null
}>()

const time = ref(0)
const duration = ref(0)
/** 这个动作从第 0 帧到最后一帧一共多少帧 */
const frames = ref(0)
/** 读数和滑块按帧而不是按秒 */
const byFrame = ref(false)

const lastFrame = computed(() => Math.max(frames.value - 1, 0))
const canFrame = computed(() => duration.value > 0 && frames.value > 1)
const inFrames = computed(() => byFrame.value && canFrame.value)
/** 现在显示的是第几帧 */
const frame = computed(() =>
  canFrame.value
    ? Math.min(lastFrame.value, Math.floor((time.value / duration.value) * lastFrame.value + 1e-6))
    : 0,
)
const readout = computed(() => {
  if (!duration.value) return '—'
  return inFrames.value
    ? `${frame.value} / ${lastFrame.value} 帧`
    : `${time.value.toFixed(2)} / ${duration.value.toFixed(2)}s`
})
const unitTitle = computed(() => {
  if (!canFrame.value) return ''
  return inFrames.value
    ? '点击按时间显示'
    : `每秒 ${Math.round(lastFrame.value / duration.value)} 帧 · 点击按帧显示`
})

let stop: (() => void) | null = null
/** 按住滑块时的时间（秒）；没在拖动时为 null */
let dragging: number | null = null

function frameToTime(value: number): number {
  return (value / lastFrame.value) * duration.value
}

function update(): void {
  const engine = props.engine
  if (!engine) return
  if (dragging !== null) {
    // 每帧都拨回来：动作照常在播，播放头却不往前走
    engine.setClipTime(dragging)
    return
  }
  const clip = engine.getClipTime()
  if (!clip) {
    time.value = 0
    duration.value = 0
    frames.value = 0
    return
  }
  duration.value = clip.duration
  frames.value = clip.frames
  if (clip.time !== time.value) time.value = clip.time
}

function seek(at: number, hold: boolean): void {
  if (hold) dragging = at
  time.value = at
  props.engine?.setClipTime(at)
}

function onPointerDown(e: PointerEvent): void {
  if (!duration.value) return
  const value = Number((e.target as HTMLInputElement).value)
  dragging = inFrames.value ? frameToTime(value) : value
  // 在滑块外面松手也要结束拖动
  window.addEventListener('pointerup', endDrag, true)
  window.addEventListener('pointercancel', endDrag, true)
}

function onInput(e: Event): void {
  if (!duration.value) return
  // 按住拖的时候停在这个时间上；方向键调的时候只跳过去，照常往下播
  const value = Number((e.target as HTMLInputElement).value)
  seek(inFrames.value ? frameToTime(value) : value, dragging !== null)
}

function endDrag(): void {
  dragging = null
  window.removeEventListener('pointerup', endDrag, true)
  window.removeEventListener('pointercancel', endDrag, true)
}

watch(
  () => props.engine,
  (engine) => {
    stop?.()
    stop = null
    endDrag()
    if (!engine) return
    update()
    stop = engine.onFrame(update)
  },
  { immediate: true },
)

onBeforeUnmount(() => {
  stop?.()
  endDrag()
})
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
