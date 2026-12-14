<template>
  <button
    type="button"
    class="cry-btn"
    :class="{ playing, failed }"
    :disabled="!src"
    :aria-label="ariaLabel"
    :title="title"
    @click="toggle"
  >
    <span class="cry-icon" aria-hidden="true">
      <svg v-if="!playing" class="cry-play" viewBox="0 0 24 24" width="14" height="14" fill="none">
        <path
          d="M7.6 5.55v12.9c0 .9.99 1.44 1.75.96l10.05-6.45a1.15 1.15 0 0 0 0-1.92L9.35 4.59c-.76-.48-1.75.06-1.75.96Z"
          fill="currentColor"
        />
      </svg>
      <span v-else class="cry-bars"><i></i><i></i><i></i></span>
    </span>
    <span class="cry-text">{{ label }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'

const props = defineProps<{ src: string; name?: string }>()

const playing = ref(false)
const failed = ref(false)
let audio: HTMLAudioElement | null = null
/** 每次 play / stop / dispose 都递增，用来丢弃过期 play() Promise 的结果 */
let playToken = 0

const subject = computed(() => (props.name ? `${props.name}的叫声` : '叫声'))
// 标题由详情页的「叫声」标签负责，按钮内只显示动作：播放 / 停止 / 重试
const label = computed(() => (failed.value ? '重试' : playing.value ? '停止' : '播放'))
const ariaLabel = computed(() => {
  if (failed.value) return `重新播放${subject.value}`
  return playing.value ? `停止播放${subject.value}` : `播放${subject.value}`
})
const title = computed(() =>
  failed.value ? '叫声加载失败，点击重试' : playing.value ? '点击停止' : `播放${subject.value}`,
)

function createAudio(): HTMLAudioElement {
  const a = new Audio(props.src)
  a.preload = 'auto'
  a.onended = () => {
    playing.value = false
  }
  a.onerror = () => {
    playing.value = false
    failed.value = true
  }
  audio = a
  return a
}

/** 停止播放并回到开头；保留 Audio 元素，下次播放无需重新加载 */
function stop() {
  playToken += 1
  playing.value = false
  if (!audio) return
  audio.pause()
  audio.currentTime = 0
}
/** 停止并释放 Audio 元素：换源或卸载组件时调用 */
function dispose() {
  playToken += 1
  playing.value = false
  if (!audio) return
  audio.onended = null
  audio.onerror = null
  audio.pause()
  audio.removeAttribute('src')
  audio.load()
  audio = null
}

async function toggle() {
  if (playing.value) {
    stop()
    return
  }
  if (failed.value) dispose()
  failed.value = false
  const a = audio ?? createAudio()
  const token = ++playToken
  a.currentTime = 0
  playing.value = true
  try {
    await a.play()
  } catch (err) {
    if (token !== playToken) return
    playing.value = false
    if ((err as DOMException | undefined)?.name !== 'AbortError') failed.value = true
  }
}

watch(
  () => props.src,
  () => {
    dispose()
    failed.value = false
  },
)

onBeforeUnmount(dispose)
</script>

<style scoped>
.cry-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex-shrink: 0;
  height: 26px;
  padding: 0 11px 0 9px;
  border: 1px solid rgba(var(--accent-warm-rgb), 0.42);
  border-radius: var(--radius-pill);
  background: rgba(var(--accent-warm-rgb), 0.1);
  color: var(--accent-warm);
  font-family: var(--font-body);
  font-size: 12px;
  font-weight: 700;
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition:
    background 0.2s var(--ease-out),
    border-color 0.2s var(--ease-out),
    color 0.2s var(--ease-out),
    box-shadow 0.25s var(--ease-out),
    transform 0.2s var(--ease-spring);
}
.cry-btn:hover:not(:disabled) {
  background: rgba(var(--accent-warm-rgb), 0.18);
  border-color: rgba(var(--accent-warm-rgb), 0.7);
  transform: translateY(-1px);
  box-shadow: 0 3px 10px rgba(var(--accent-warm-rgb), 0.18);
}
.cry-btn:active:not(:disabled) {
  transform: translateY(0) scale(0.96);
}
.cry-btn:focus-visible {
  outline: 2px solid var(--accent-warm);
  outline-offset: 2px;
}
.cry-btn:disabled {
  opacity: 0.45;
  cursor: default;
}
.cry-btn.playing {
  background: var(--accent-warm);
  border-color: var(--accent-warm);
  color: #2b1c05;
  box-shadow: 0 2px 12px rgba(var(--accent-warm-rgb), 0.36);
}
.cry-btn.playing:hover:not(:disabled) {
  background: #ffc474;
  border-color: #ffc474;
  color: #2b1c05;
}
.cry-btn.failed {
  color: #ff9a9a;
  border-color: rgba(255, 120, 120, 0.5);
  background: rgba(255, 120, 120, 0.1);
}
.cry-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
}
.cry-play {
  display: block;
}
.cry-bars {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 2px;
  width: 14px;
  height: 13px;
}
.cry-bars i {
  display: block;
  width: 2px;
  height: 100%;
  border-radius: 1px;
  background: currentColor;
  transform-origin: center;
  animation: cry-eq 0.78s ease-in-out infinite;
}
.cry-bars i:nth-child(1) {
  animation-delay: -0.26s;
}
.cry-bars i:nth-child(2) {
  animation-delay: -0.52s;
}
.cry-bars i:nth-child(3) {
  animation-delay: -0.1s;
}
@keyframes cry-eq {
  0%,
  100% {
    transform: scaleY(0.35);
  }
  50% {
    transform: scaleY(1);
  }
}
@media (prefers-reduced-motion: reduce) {
  .cry-btn,
  .cry-btn * {
    animation: none !important;
    transition: none !important;
  }
}
</style>
