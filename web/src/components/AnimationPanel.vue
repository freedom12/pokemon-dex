<template>
  <div class="dev-side-body dev-anims">
    <div class="dev-panel-summary">
      <span>{{ clips.length }} 片段</span>
      <span>{{ layers.length }} 图层</span>
      <span>{{ eventTotal }} 事件</span>
    </div>

    <div v-if="!hasInfo || !clips.length" class="dev-message">
      {{ hasPreview ? '正在读取动作…' : '选择一只宝可梦' }}
    </div>

    <template v-else>
      <div class="dev-sec-h">片段</div>
      <div class="dev-clips">
        <div v-for="c in clips" :key="c.index" class="dev-card dev-clip" :class="{ current: c.index === currentClip }">
          <!-- 可播的片段点一下就让查看器切过去；表情看表片段和层内片段只列数据 -->
          <button
            v-if="c.playable"
            type="button"
            class="dev-clip-pick"
            :title="'让查看器切到这个动作 · ' + c.name"
            @click="emit('select-clip', c.index)"
          >
            <span class="dev-chip">#{{ c.index }}</span>
            <span class="dev-clip-name">{{ c.state || c.name }}</span>
            <span v-if="c.index === defaultClip" class="dev-chip">默认</span>
            <span v-if="c.index === currentClip" class="dev-chip is-current">当前</span>
            <span v-if="c.loop" class="dev-chip">loop</span>
          </button>
          <div
            v-else
            class="dev-clip-pick is-static"
            :title="'不在动作下拉里：' + (isExpressionClip(c.index) ? '表情看表片段（由表情滑块驱动）' : '图层内部片段')"
          >
            <span class="dev-chip">#{{ c.index }}</span>
            <span class="dev-clip-name" :title="c.name">{{ c.state || c.name }}</span>
            <span class="dev-chip">{{ isExpressionClip(c.index) ? '表情' : '层内' }}</span>
            <span v-if="c.loop" class="dev-chip">loop</span>
          </div>
          <div class="dev-clip-meta">
            {{ c.duration.toFixed(2) }}s · {{ c.frames }} 帧 · {{ c.trackCount }} 轨 · {{ c.events.length }} 事件
          </div>

          <div v-if="c.events.length" class="dev-clip-events">
            <div v-for="(e, i) in c.events" :key="i" class="dev-clip-event">
              <span class="dev-clip-time">{{ e.time.toFixed(2) }}s</span>
              <span class="dev-clip-fn">{{ e.fn }}</span>
              <span v-if="e.data" class="dev-clip-data">{{ e.data }}</span>
              <span v-if="e.int !== undefined" class="dev-clip-data">int {{ e.int }}</span>
            </div>
          </div>

          <div v-if="c.drivers.length" class="dev-clip-drivers">
            <button
              v-for="d in c.drivers"
              :key="d.node"
              type="button"
              class="dev-anim-use"
              :title="'在骨骼页选中并高亮 · #' + d.node + ' ' + d.name"
              @click="emit('locate-node', d.node)"
            >
              <span class="dev-chip">{{ d.role === 'uv' ? 'UV' : '显隐' }}</span>
              <span class="dev-anim-use-name">{{ d.name }}</span>
            </button>
          </div>
        </div>
      </div>

      <template v-if="layers.length">
        <div class="dev-sec-h">图层</div>
        <div class="dev-layers">
          <div v-for="l in layers" :key="l.index" class="dev-card dev-layer">
            <div class="dev-layer-head">
              <span class="dev-chip">#{{ l.index }}</span>
              <span class="dev-layer-name" :title="l.name">{{ l.name }}</span>
              <span class="dev-chip">权重 {{ l.weight }}</span>
              <span v-if="l.loop" class="dev-chip is-loop">循环层</span>
            </div>
            <div class="dev-layer-states">
              <span
                v-for="s in l.states"
                :key="s.name"
                class="dev-chip dev-layer-state"
                :class="{ 'is-default': s.default }"
                :title="s.default ? '默认状态' : s.name"
              >
                {{ s.name }}
              </span>
            </div>
          </div>
        </div>
      </template>

      <template v-if="expressions.length">
        <div class="dev-sec-h">表情通道</div>
        <div class="dev-exprs">
          <div v-for="x in expressions" :key="x.layerIndex" class="dev-card dev-expr">
            <div class="dev-expr-head">
              <span class="dev-chip">layer {{ x.layerIndex }}</span>
              <span class="dev-expr-label">{{ x.label }}</span>
              <span class="dev-muted">{{ x.steps.length }} 档</span>
            </div>
            <div class="dev-expr-clip">
              看表片段 <code :title="clipName(x.clipIndex)">{{ clipName(x.clipIndex) }}</code> · 每档
              {{ stepSeconds(x).toFixed(2) }}s
            </div>
          </div>
        </div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { ExpressionChannelInfo } from '../model3d'
import type { ModelClipInfo, ModelLayerInfo } from '../model3d'

/**
 * 动画页：模型文件里的全部动作（时长 / 帧数 / 轨道数、脚本事件、会动的 UV 驱动与显隐节点）、Animator 图层
 * （权重、默认状态、状态表、哪个是 loop 层）和表情通道（看表片段与步长）。
 *
 * 只读展示：playable 的片段点一下 emit 出去，由 DevModel 让查看器切过去；点驱动节点跳到骨骼页并高亮。
 * 正在播哪个动作由查看器的 settings.clipIndex 说了算（clip-change 事件报进来），这里不存播放状态。
 */
const props = defineProps<{
  /** 全部动作（`LoadedModelInfo.clips`） */
  clips: ModelClipInfo[]
  /** Animator 图层（`LoadedModelInfo.layers`） */
  layers: ModelLayerInfo[]
  /** 表情通道（`LoadedModelInfo.expressions`） */
  expressions: ExpressionChannelInfo[]
  /** 当前动作的下标；-1 是没有 */
  currentClip: number
  /** 默认动作的下标 */
  defaultClip: number
  /** 模型信息已经解码完 */
  hasInfo: boolean
  /** 已经选中一只模型（3D 视图正在加载） */
  hasPreview: boolean
}>()

const emit = defineEmits<{
  /** 点了可播的动作：让查看器切过去 */
  'select-clip': [index: number]
  /** 点了片段驱动的辅助节点：跳到骨骼页选中并高亮它 */
  'locate-node': [index: number]
}>()

const eventTotal = computed(() => props.clips.reduce((sum, c) => sum + c.events.length, 0))

/** 哪些动作是表情看表片段（不在动作下拉里，由表情滑块驱动） */
const expressionClips = computed(() => new Set(props.expressions.map((x) => x.clipIndex)))

function isExpressionClip(index: number): boolean {
  return expressionClips.value.has(index)
}

/** 动作的短名（状态名优先）；找不到时退回 #下标 */
function clipName(index: number): string {
  const c = props.clips[index]
  return c ? c.state || c.name : '#' + index
}

/** 表情通道每一档之间的间隔（秒）：步骤是等距的 */
function stepSeconds(x: ExpressionChannelInfo): number {
  return x.steps.length > 1 ? x.steps[1] - x.steps[0] : 0
}
</script>

<style scoped>
/* 滚动容器（.dev-side-body）与标题 / 标签原子由 DevModel 提供，这里只写动画页自己的排布 */
.dev-anims {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overscroll-behavior: contain;
}

.dev-anims > * {
  flex: 0 0 auto;
}

.dev-clips,
.dev-layers,
.dev-exprs {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

/* 卡片边框 / 圆角 / 底色来自公共的 .dev-card（见 DevModel） */
.dev-clip,
.dev-layer,
.dev-expr {
  padding: 5px 8px;
}

.dev-clip.current {
  border-color: var(--accent);
  background: rgba(var(--accent-rgb), 0.1);
}

/* 片段头：序号 / 名字 / 标记，整行可点（切动作） */
.dev-clip-pick {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  min-width: 0;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.dev-clip-pick.is-static {
  cursor: default;
}

.dev-clip-pick:not(.is-static):hover .dev-clip-name {
  color: var(--accent);
}

.dev-clip-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 12px;
}

.dev-clip .dev-chip.is-current {
  border-color: var(--accent);
  color: var(--accent);
}

.dev-clip-meta {
  margin-top: 3px;
  color: var(--text2);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

/* 脚本事件：时间 / 函数名 / 参数 */
.dev-clip-events {
  display: flex;
  flex-direction: column;
  gap: 1px;
  margin-top: 4px;
  padding-top: 3px;
  border-top: 1px dashed var(--border);
}

.dev-clip-event {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: 6px;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
  line-height: 1.5;
}

.dev-clip-time {
  color: var(--accent);
  font-variant-numeric: tabular-nums;
}

.dev-clip-fn {
  color: var(--text);
  overflow-wrap: anywhere;
}

.dev-clip-data {
  color: var(--text2);
}

/* 片段会动的辅助节点：点一下跳到骨骼页高亮它 */
.dev-clip-drivers {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 5px;
}

.dev-anim-use {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  max-width: 100%;
  padding: 1px 6px 1px 3px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg);
  color: var(--text2);
  font: inherit;
  font-size: 11px;
  cursor: pointer;
}

.dev-anim-use:hover {
  border-color: var(--accent);
}

.dev-anim-use:hover .dev-anim-use-name {
  color: var(--accent);
}

.dev-anim-use-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
}

.dev-anim-use .dev-chip {
  padding: 0 4px;
  font-size: 10px;
}

/* 图层 */
.dev-layer-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dev-layer-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 12px;
  font-weight: 600;
}

.dev-layer .dev-chip.is-loop {
  border-color: var(--accent);
  color: var(--accent);
}

.dev-layer-states {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-top: 4px;
}

.dev-layer-state {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dev-layer-state.is-default {
  border-color: var(--accent);
  color: var(--accent);
}

/* 表情通道 */
.dev-expr-head {
  display: flex;
  align-items: center;
  gap: 6px;
}

.dev-expr-label {
  flex: 1;
  font-size: 12px;
  font-weight: 600;
}

.dev-expr-clip {
  margin-top: 3px;
  color: var(--text2);
  font-size: 11px;
  overflow-wrap: anywhere;
}

.dev-expr-clip code {
  color: var(--text);
  font-family: ui-monospace, Consolas, monospace;
}
</style>