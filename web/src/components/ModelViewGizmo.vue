<template>
  <svg class="view-gizmo" viewBox="-36 -36 72 72" aria-label="视角坐标系">
    <circle class="gizmo-backdrop" r="34" />

    <!-- 坐标轴：透明的粗线负责点击，细线负责显示 -->
    <template v-for="a in ordered" :key="a.key">
      <line
        v-show="a.shown"
        class="gizmo-axis-hit"
        :x2="a.x"
        :y2="a.y"
        role="button"
        tabindex="0"
        :aria-label="a.title"
        @click="emit('select', a.key)"
        @keydown.enter.prevent="emit('select', a.key)"
        @keydown.space.prevent="emit('select', a.key)"
      >
        <title>{{ a.title }}</title>
      </line>
      <line class="gizmo-axis" :x2="a.x" :y2="a.y" :stroke="a.color" :opacity="a.depth < 0 ? 0.45 : 0.9" />
    </template>

    <!-- 原点：默认视角。正对着视线的轴藏在这里，用原点的描边颜色提示是哪一根；选中的视角用外面一圈高亮 -->
    <g
      class="gizmo-origin"
      role="button"
      tabindex="0"
      aria-label="默认视角"
      @click="emit('select', 'default')"
      @keydown.enter.prevent="emit('select', 'default')"
      @keydown.space.prevent="emit('select', 'default')"
    >
      <title>默认视角</title>
      <circle class="gizmo-origin-hit" r="10.5" />
      <circle v-if="view" class="gizmo-active-ring" r="9.5" />
      <circle class="gizmo-origin-disc" r="7" :stroke="endOn?.color" />
    </g>

    <!-- 轴端：离相机近的画在上面 -->
    <g
      v-for="a in ordered"
      :key="a.key"
      v-show="a.shown"
      class="gizmo-handle"
      :transform="`translate(${a.x} ${a.y})`"
      :opacity="a.fade * (a.depth < 0 ? 0.75 : 1)"
      role="button"
      tabindex="0"
      :aria-label="a.title"
      @click="emit('select', a.key)"
      @keydown.enter.prevent="emit('select', a.key)"
      @keydown.space.prevent="emit('select', a.key)"
    >
      <title>{{ a.title }}</title>
      <circle class="gizmo-handle-hit" r="10" />
      <circle class="gizmo-handle-disc" :r="a.r" :fill="a.color" />
      <text class="gizmo-handle-label">{{ a.label }}</text>
    </g>
  </svg>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, watch } from 'vue'
import { MathUtils, Vector3 } from 'three'
import type { ModelViewKey } from '../model3d'
import type { ModelViewerEngine } from '../model3d'

/** How far an axis tip is drawn from the origin */
const ARM = 22
/** A tip toward the camera is drawn further out, like a real object seen in perspective */
const PERSPECTIVE = 2.6
const HANDLE_RADIUS = 7.5
const ORIGIN_RADIUS = 7

/** +Z is the model's front, +X its left side, +Y above it: the camera goes there for the axis's view */
const AXES = [
  { key: 'side', label: 'X', color: '#ff5f5f', dir: new Vector3(1, 0, 0), title: '侧视角（X 轴）' },
  { key: 'top', label: 'Y', color: '#58d058', dir: new Vector3(0, 1, 0), title: '俯视角（Y 轴）' },
  { key: 'front', label: 'Z', color: '#5b8cff', dir: new Vector3(0, 0, 1), title: '正视角（Z 轴）' },
] as const

const props = defineProps<{
  engine: ModelViewerEngine | null
  /** The view shown now; null once the user has orbited away from every one of them */
  view: ModelViewKey | null
}>()

const emit = defineEmits<{ select: [key: ModelViewKey] }>()

/** Where each axis tip is on screen, in the SVG's units */
const axes = reactive(
  AXES.map((a) => ({ key: a.key, label: a.label, color: a.color, title: a.title, x: 0, y: 0, r: HANDLE_RADIUS, depth: 0, dist: 0, fade: 0, shown: false })),
)
const ordered = computed(() => [...axes].sort((a, b) => a.depth - b.depth))
/** The axis that points along the line of sight, so that its tip lies on the origin */
const endOn = computed(() => axes.find((a) => a.dist < ORIGIN_RADIUS))

const tmp = new Vector3()

function update() {
  const engine = props.engine
  if (!engine) return
  axes.forEach((t, i) => {
    engine.modelAxisInView(AXES[i].dir, tmp)
    const k = PERSPECTIVE / (PERSPECTIVE - tmp.z)
    t.x = tmp.x * ARM * k
    t.y = -tmp.y * ARM * k
    t.r = HANDLE_RADIUS * k ** 0.25
    t.depth = tmp.z
    t.dist = Math.hypot(t.x, t.y)
    // a tip reaching the origin fades out: from there on the click belongs to the default view
    t.fade = MathUtils.clamp((t.dist - ORIGIN_RADIUS) / 5, 0, 1)
    t.shown = t.fade >= 0.5
  })
}

let stop: (() => void) | null = null

watch(
  () => props.engine,
  (engine) => {
    stop?.()
    stop = null
    if (!engine) return
    update()
    stop = engine.onFrame(update)
  },
  { immediate: true },
)

onBeforeUnmount(() => stop?.())
</script>

<style scoped>
/* 只有轴和原点接收鼠标：坐标系其余部分不挡住拖动模型 */
.view-gizmo {
  display: block;
  width: 72px;
  height: 72px;
  pointer-events: none;
}

.gizmo-backdrop {
  fill: rgba(20, 27, 45, 0.52);
  stroke: rgba(255, 255, 255, 0.12);
  stroke-width: 1;
}

.gizmo-axis {
  stroke-width: 1.6;
  stroke-linecap: round;
  transition: stroke-width 0.15s var(--ease-out);
}

.gizmo-axis-hit {
  stroke: transparent;
  stroke-width: 10;
  stroke-linecap: round;
  pointer-events: stroke;
  cursor: pointer;
  outline: none;
}

.gizmo-axis-hit:hover + .gizmo-axis,
.gizmo-axis-hit:focus-visible + .gizmo-axis {
  stroke-width: 3.5;
  opacity: 1;
}

.gizmo-origin,
.gizmo-handle {
  pointer-events: auto;
  cursor: pointer;
  outline: none;
}

.gizmo-origin-hit,
.gizmo-handle-hit {
  fill: transparent;
  pointer-events: all;
}

.gizmo-origin-disc {
  fill: #141b2d;
  stroke: #8e9cb8;
  stroke-width: 1.2;
  transition: stroke 0.15s var(--ease-out);
}

.gizmo-origin:hover .gizmo-origin-disc,
.gizmo-origin:focus-visible .gizmo-origin-disc {
  stroke: #fff;
}

.gizmo-active-ring {
  fill: none;
  stroke: var(--accent);
  stroke-width: 1.5;
  pointer-events: none;
}

.gizmo-handle-disc {
  stroke: rgba(0, 0, 0, 0.35);
  stroke-width: 1;
  transition: stroke 0.15s var(--ease-out);
}

.gizmo-handle:hover .gizmo-handle-disc,
.gizmo-handle:focus-visible .gizmo-handle-disc {
  stroke: #fff;
  stroke-width: 1.5;
}

.gizmo-handle-label {
  fill: #0d1322;
  font-size: 9px;
  font-weight: 700;
  text-anchor: middle;
  dominant-baseline: central;
  pointer-events: none;
}
</style>
