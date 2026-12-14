<template>
  <div class="lineup">
    <canvas ref="canvasRef" class="lineup-canvas"></canvas>

    <div v-if="error" class="lineup-overlay lineup-error">
      <div class="lineup-text">{{ error }}</div>
    </div>
    <div v-else-if="!entries.length" class="lineup-overlay lineup-wait">
      <div class="lineup-text">没有可显示的宝可梦</div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { LineupScene, type LineupEntry, type LineupProgress } from '../model3d'

/**
 * 大小对比的画面：宝可梦排成一排，镜头从左往右检阅过去（model3d/lineup）。这里只管画布和出错时的提示，
 * 播放、进度、名字这些都在页面上。
 */
const props = defineProps<{
  entries: LineupEntry[]
  playing: boolean
  speed: number
  /** 导出视频：不自己走 rAF，每一帧由外面调 stepFrame 推 */
  manual?: boolean
  /** 增强渲染（阴影、高光、环境反射、遮蔽） */
  enhanced?: boolean
}>()

const emit = defineEmits<{
  /** 镜头正对着哪一只、是不是到了队尾：每次变了报一次 */
  progress: [progress: LineupProgress]
  /** 宝可梦开始播吼叫动作的序号：用来同步播放它的叫声 */
  roar: [index: number]
}>()

const canvasRef = ref<HTMLCanvasElement | null>(null)
const error = ref('')

/** 画面背后的场景；外面只能通过 defineExpose 的那几个方法操作它 */
const sceneRef = shallowRef<LineupScene | null>(null)

onMounted(() => {
  if (!canvasRef.value) return
  let scene: LineupScene
  try {
    scene = sceneRef.value = new LineupScene(canvasRef.value)
  } catch (err) {
    error.value = err instanceof Error ? err.message : '无法初始化 WebGL2 渲染器'
    return
  }
  if (props.manual) scene.setManual(true)
  if (props.enhanced) scene.setEnhanced(true)
  scene.setPlaying(props.playing)
  scene.setSpeed(props.speed)
  scene.onProgress((progress) => emit('progress', progress))
  scene.onRoar((index) => emit('roar', index))
  scene.setEntries(props.entries)
})

// 已经画上之后才拿到队伍（比如换了语言，或者清空）：空队伍也要送进去
watch(
  () => props.entries,
  (entries) => {
    sceneRef.value?.setEntries(entries)
  },
)

watch(
  () => props.playing,
  (playing) => sceneRef.value?.setPlaying(playing),
)

watch(
  () => props.speed,
  (speed) => sceneRef.value?.setSpeed(speed),
)

watch(
  () => props.enhanced,
  (enhanced) => sceneRef.value?.setEnhanced(!!enhanced),
)

onBeforeUnmount(() => {
  sceneRef.value?.dispose()
  sceneRef.value = null
})

function seek(index: number) {
  sceneRef.value?.seek(index)
}

function seekStart() {
  sceneRef.value?.seekStart()
}

function seekEnd() {
  sceneRef.value?.seekEnd()
}

function setEnhanced(enabled: boolean) {
  sceneRef.value?.setEnhanced(enabled)
}

function setManual(manual: boolean) {
  sceneRef.value?.setManual(manual)
}

function stepFrame(dt: number, draw = true) {
  sceneRef.value?.advance(dt, draw)
}

/** 还在构建的模型数：导出时等它归零 */
function building(): number {
  return sceneRef.value?.building ?? 0
}

/** 每只到画面正中的时间（秒，从路线起点算） */
function centreTimes(): (number | null)[] {
  return sceneRef.value?.centreTimes() ?? []
}

function step(direction: 1 | -1) {
  sceneRef.value?.step(direction)
}

defineExpose({ seek, seekStart, seekEnd, step, setManual, stepFrame, building, centreTimes, setEnhanced })
</script>

<style scoped>
.lineup {
  position: relative;
  width: 100%;
  height: 100%;
  border-radius: var(--radius-lg);
  overflow: hidden;
  border: 1px solid var(--border);
  background: #dadcdc;
  user-select: none;
}

.lineup-canvas {
  display: block;
  width: 100%;
  height: 100%;
}

.lineup-overlay {
  position: absolute;
  inset: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 20px;
  text-align: center;
  z-index: 4;
}

/* 画面是浅色的：盖一层浅灰，不用详情页那块深色 */
.lineup-wait {
  background: rgba(218, 220, 220, 0.72);
  backdrop-filter: blur(4px);
  color: #4b5358;
}

.lineup-error {
  background: rgba(218, 220, 220, 0.88);
  color: #c0392b;
}

.lineup-text {
  font-size: 13px;
  max-width: 320px;
  word-break: break-word;
}
</style>
