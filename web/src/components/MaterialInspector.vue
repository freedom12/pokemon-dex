<template>
  <div class="dev-side-body dev-mats">
    <template v-if="materialDetail">
      <div class="dev-mat-head">
        <button type="button" class="dev-back" @click="emit('select-material', null)">← 部位与材质</button>
        <div class="dev-mat-name" :title="materialDetail.name">{{ materialDetail.name }}</div>
        <!-- 只留材质自己的 shader 名：队列和 pass 数在下面的"渲染状态"里逐 pass 都有，
             而且材质上写的 queue 常常是 -1（表示没设，真正生效的队列由 compareTransparent 那套算法算） -->
        <div class="dev-mat-sub">
          <code v-if="materialDetail.shaderName">{{ materialDetail.shaderName }}</code>
          <span v-else class="dev-muted">没有 shader 名</span>
        </div>
      </div>

      <template v-if="materialDetail.keywords.length">
        <div class="dev-sec-h">关键字</div>
        <div class="dev-chips">
          <span v-for="k in materialDetail.keywords" :key="k" class="dev-chip dev-kw">{{ k }}</span>
        </div>
      </template>

      <div class="dev-sec-h">用于</div>
      <div class="dev-uses">
        <button
          v-for="u in materialDetail.usedBy"
          :key="u.part + '-' + u.slot"
          type="button"
          class="dev-use"
          @click="emit('open-part', u.part)"
        >
          {{ u.partName }} <span class="dev-muted">slot {{ u.slot }}</span>
        </button>
        <span v-if="!materialDetail.usedBy.length" class="dev-muted">没有部位用到（只在解码里出现）</span>
      </div>

      <template v-if="materialDetail.passes.length">
        <div class="dev-sec-h">渲染状态</div>
        <div class="dev-passes">
          <div v-for="(p, i) in materialDetail.passes" :key="i" class="dev-pass">
            <div class="dev-pass-head">
              <span class="dev-chip">pass {{ i }}</span>
              <code :title="p.shader">{{ p.shader }}</code>
            </div>
            <div class="dev-pass-state">
              <!-- 有些 pass 在着色器包里没写 LIGHTMODE 标签（例如火焰遮罩），给条横线比留空好读 -->
              <span class="dev-pass-key">LightMode</span><b>{{ p.lightMode || '—' }}</b>
              <span class="dev-pass-key">Cull</span><b>{{ cullName(p.cull) }}</b>
              <span class="dev-pass-key">ZTest</span><b>{{ zTestName(p.zTest) }}</b>
              <span class="dev-pass-key">ZWrite</span><b>{{ zWriteName(p.zWrite) }}</b>
              <span class="dev-pass-key">Blend</span><b>{{ blendName(p.src, p.dst) }}</b>
              <span class="dev-pass-key">Queue</span><b>{{ p.queue }}</b>
            </div>
          </div>
        </div>
      </template>

      <template v-if="colorEntries.length">
        <div class="dev-sec-h">颜色</div>
        <div class="dev-colors">
          <div v-for="c in colorEntries" :key="c.key" class="dev-color" :title="c.key + ' = ' + c.css">
            <span class="dev-swatch" :style="{ backgroundColor: c.css }"></span>
            <span class="dev-color-key" :title="c.key + ' = ' + c.text">{{ c.key }}</span>
          </div>
        </div>
      </template>

      <template v-if="materialDetail.textures.length">
        <div class="dev-sec-h">贴图槽</div>
        <div class="dev-texslots">
          <button
            v-for="t in materialDetail.textures"
            :key="t.slot"
            type="button"
            class="dev-texslot"
            :class="{ empty: !textureByFile(t.file) }"
            :disabled="!textureByFile(t.file)"
            :title="t.file ? '点击在贴图页打开' : '这个槽没有贴图'"
            @click="emit('pick-texture', t.file)"
          >
            <span class="dev-texslot-thumb">
              <ModelTextureThumb v-if="textureByFile(t.file)" :texture="textureByFile(t.file)!" />
            </span>
            <span class="dev-texslot-text">
              <span class="dev-texslot-slot">{{ t.slot }}</span>
              <span class="dev-texslot-file">{{ t.file || '（无）' }}</span>
            </span>
            <span v-if="textureByFile(t.file)" class="dev-texslot-size">{{ sizeText(textureByFile(t.file)!) }}</span>
          </button>
        </div>
      </template>

      <template v-if="floatEntries.length">
        <details class="dev-floats">
          <summary>
            浮点属性 <span class="dev-count">{{ floatEntries.length }}</span>
            <span class="dev-legend">
              <span class="dev-float-dot is-shader"></span>着色器
              <span class="dev-float-dot is-state"></span>状态
              <span class="dev-float-dot is-unused"></span>未用
            </span>
          </summary>
          <div class="dev-float-list">
            <div v-for="f in floatEntries" :key="f.key" class="dev-float" :title="floatUsageTitle(f.usage)">
              <span class="dev-float-dot" :class="'is-' + f.usage"></span>
              <span class="dev-float-key" :title="f.key">{{ f.key }}</span>
              <span class="dev-float-val">{{ f.value }}</span>
            </div>
          </div>
        </details>
      </template>
    </template>

    <template v-else>
      <div class="dev-mat-summary">
        <span>{{ parts.length }} 部位</span>
        <span>{{ materials.length }} 材质</span>
        <span v-if="shaderCount">{{ shaderCount }} 着色器</span>
      </div>
      <div v-if="!hasInfo || !parts.length" class="dev-message">
        {{ hasPreview ? '正在读取材质…' : '选择一只宝可梦' }}
      </div>
      <template v-else>
        <div
          v-for="part in parts"
          :key="part.index"
          class="dev-part"
          :class="{ isolated: isolation && isolation.part === part.index && isolation.slot === null }"
        >
          <div class="dev-part-head">
            <button type="button" class="dev-part-toggle" @click="emit('toggle-part', part.index)">
              <span class="dev-caret">{{ openParts.has(part.index) ? '▾' : '▸' }}</span>
              <span class="dev-part-name" :title="part.name">{{ part.name }}</span>
              <span class="dev-part-meta">
                <span>{{ part.tris.toLocaleString() }} tris</span>
                <span v-if="part.group >= 0" class="dev-chip">组 {{ part.group }}</span>
              </span>
            </button>
            <button
              type="button"
              class="dev-isolate"
              :class="{ active: isolation && isolation.part === part.index && isolation.slot === null }"
              :aria-pressed="!!isolation && isolation.part === part.index && isolation.slot === null"
              :title="isolation && isolation.part === part.index && isolation.slot === null ? '显示全部' : '3D 里只看这个部位'"
              @click="emit('toggle-isolation', part.index, null)"
            >
              ◎
            </button>
          </div>
          <div v-if="openParts.has(part.index)" class="dev-part-body">
            <div class="dev-part-node">
              <template v-if="part.nodeName">节点 <code>{{ part.nodeName }}</code> · </template>
              {{ part.vertices.toLocaleString() }} 顶点<span v-if="!part.enabled"> · 默认不显示</span>
            </div>
            <div
              v-for="s in part.slots"
              :key="s.slot"
              class="dev-slot-row"
              :class="{ isolated: isolation && isolation.part === part.index && isolation.slot === s.slot }"
            >
              <div class="dev-slot-line">
                <button type="button" class="dev-slot-select" @click="emit('select-material', s.material)">
                  <span class="dev-chip">slot {{ s.slot }}</span>
                  <span class="dev-slot-mat" :title="materialName(s.material)">{{ materialName(s.material) }}</span>
                  <span class="dev-muted">{{ s.tris.toLocaleString() }} tris</span>
                </button>
                <button
                  type="button"
                  class="dev-isolate"
                  :class="{ active: isolation && isolation.part === part.index && isolation.slot === s.slot }"
                  :aria-pressed="!!isolation && isolation.part === part.index && isolation.slot === s.slot"
                  :title="isolation && isolation.part === part.index && isolation.slot === s.slot ? '显示全部' : '3D 里只看这个 submesh（slot ' + s.slot + '）'"
                  @click="emit('toggle-isolation', part.index, s.slot)"
                >
                  ◎
                </button>
              </div>
              <!-- 绑在这一槽上的 ShaderProperty 驱动：材质动画改的就是这一槽的 UV / 标量 -->
              <div v-if="driversOf(part, s.slot).length" class="dev-drivers">
                <span
                  v-for="d in driversOf(part, s.slot)"
                  :key="d.property + ':' + d.propertyType"
                  class="dev-chip dev-driver"
                  :title="'propertyType ' + d.propertyType"
                  >{{ d.property }}</span
                >
              </div>
            </div>
          </div>
        </div>
      </template>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { ModelMaterialSummary, ModelPartDriver, ModelPartSummary, ModelTextureInfo } from '../model3d'
import { blendName, cullName, floatUsageTitle, formatFloat, rgbaCss, sizeText, zTestName, zWriteName } from '../model3d/format'
import ModelTextureThumb from './ModelTextureThumb.vue'

/**
 * 材质页：概要行 → 部位手风琴（每个部位的节点、顶点与每个 slot 用的材质，驱动标签挂在该 slot 行下面）→
 * 选中材质的详情（关键字、用在哪些部位槽、每个 pass 的渲染状态、颜色、贴图槽、浮点属性按用途分类）。
 *
 * 这里只有展示，选中哪个材质、展开哪些部位、3D 里隔离哪一块都由 DevModel 持有：本组件用 props 读、用
 * emits 请求改动，自己不留状态。
 */
const props = defineProps<{
  /** 模型的部位（`LoadedModelInfo.parts`） */
  parts: ModelPartSummary[]
  /** 模型用到的材质（`LoadedModelInfo.materials`），slot 里的下标指向它 */
  materials: ModelMaterialSummary[]
  /** 载入后的贴图：材质详情的贴图槽按文件在这里找回缩略图 */
  textures: ModelTextureInfo[]
  /** 正在看哪个材质；null 时显示部位列表 */
  selectedMaterial: number | null
  /** 展开的部位 */
  openParts: Set<number>
  /** 3D 里只看哪个部位（slot 为 null 是整块）；null 是全部 */
  isolation: { part: number; slot: number | null } | null
  /** 模型信息已经解码完（空态文案据此区分"读取中"和"还没选") */
  hasInfo: boolean
  /** 已经选中一只模型（3D 视图正在加载） */
  hasPreview: boolean
}>()

const emit = defineEmits<{
  /** 选中某个材质（slot 行）；null 是回到部位列表（返回按钮） */
  'select-material': [index: number | null]
  /** 从"用于"跳回那一块部位并展开 */
  'open-part': [index: number]
  'toggle-part': [index: number]
  /** 3D 里只看某块部位（slot 为 null）或某个 submesh；再点一次恢复全部 */
  'toggle-isolation': [part: number, slot: number | null]
  /** 点贴图槽：切到贴图页并选中这张 */
  'pick-texture': [file: string | null]
}>()

const materialDetail = computed<ModelMaterialSummary | null>(() =>
  props.selectedMaterial === null ? null : (props.materials[props.selectedMaterial] ?? null),
)

const colorEntries = computed(() => {
  const m = materialDetail.value
  if (!m) return []
  return Object.entries(m.colors).map(([key, c]) => ({
    key,
    css: rgbaCss(c),
    text: Math.round(c[0] * 255) + ' ' + Math.round(c[1] * 255) + ' ' + Math.round(c[2] * 255) + ' / ' + c[3].toFixed(2),
  }))
})

const floatEntries = computed(() => {
  const m = materialDetail.value
  if (!m) return []
  return Object.entries(m.floats)
    .map(([key, value]) => ({ key, value: formatFloat(value), usage: m.floatUsage[key] ?? 'unused' }))
    .sort((a, b) => a.key.localeCompare(b.key))
})

/** 这个模型一共用到几个着色器变体（passes 去重），比"网格数"更能说明材质的构成 */
const shaderCount = computed(() => {
  const keys = new Set<string>()
  for (const m of props.materials) for (const p of m.passes) keys.add(p.shader)
  return keys.size
})

function materialName(i: number): string {
  return props.materials[i]?.name ?? '#' + i
}

/** 绑在这块部位某个 slot 上的 ShaderProperty 驱动（标签挂在各自的 slot 行下面，不用再猜属于谁） */
function driversOf(part: ModelPartSummary, slot: number): ModelPartDriver[] {
  return part.drivers.filter((d) => d.slot === slot)
}

/** 材质里的一张贴图按文件找载入后的那张（含尺寸与引用信息），没有就是 null */
function textureByFile(file: string | null): ModelTextureInfo | null {
  if (!file) return null
  return props.textures.find((t) => t.file === file) ?? null
}

</script>

<style scoped>
/* 滚动容器（.dev-side-body）与右栏的 tab 同属 DevModel：这里只写面板自己的排布 */
.dev-mats {
  display: flex;
  flex-direction: column;
  gap: 6px;
  overscroll-behavior: contain;
}

/* 滚动容器里的每一项都按内容高度排（.dev-part 带 overflow:hidden，默认会被 flex 压扁） */
.dev-mats > * {
  flex: 0 0 auto;
}

.dev-mat-summary {
  display: flex;
  gap: 12px;
  color: var(--text2);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.dev-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.dev-kw {
  border-radius: 6px;
  font-family: ui-monospace, Consolas, monospace;
}

/* 部位 */
.dev-part {
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg2);
  overflow: hidden;
}

.dev-part + .dev-part {
  margin-top: 6px;
}

.dev-part-head {
  display: flex;
  align-items: center;
}

.dev-part-toggle {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 7px 4px 7px 9px;
  border: 0;
  background: none;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.dev-part-toggle:hover {
  background: rgba(var(--accent-rgb), 0.08);
}

.dev-part.isolated {
  border-color: var(--accent);
}

/* “3D 里只看这个部位” */
.dev-isolate {
  flex: 0 0 auto;
  width: 26px;
  height: 26px;
  margin-right: 6px;
  padding: 0;
  border: 1px solid transparent;
  border-radius: 6px;
  background: none;
  color: var(--text2);
  font-size: 13px;
  line-height: 1;
  cursor: pointer;
}

.dev-isolate:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.dev-isolate.active {
  border-color: var(--accent);
  background: rgba(var(--accent-rgb), 0.22);
  color: var(--accent);
}

.dev-caret {
  width: 12px;
  color: var(--text2);
  font-size: 11px;
}

.dev-part-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 12px;
}

.dev-part-meta {
  display: flex;
  gap: 6px;
  align-items: center;
  color: var(--text2);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.dev-part-body {
  padding: 0 9px 8px 29px;
}

.dev-part-node {
  margin: 2px 0 6px;
  color: var(--text2);
  font-size: 11px;
}

.dev-part-node code {
  font-family: ui-monospace, Consolas, monospace;
}

.dev-slot-row {
  padding: 2px 4px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: var(--bg);
}

/* 一行：色点 / slot / 材质名 / tris / ◎ */
.dev-slot-line {
  display: flex;
  align-items: center;
  gap: 4px;
}

.dev-slot-row + .dev-slot-row {
  margin-top: 4px;
}

.dev-slot-row:hover {
  border-color: var(--accent);
}

.dev-slot-row.isolated {
  border-color: var(--accent);
  background: rgba(var(--accent-rgb), 0.12);
}

.dev-slot-select {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  padding: 3px 4px;
  border: 0;
  background: none;
  color: var(--text);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.dev-slot-row .dev-isolate {
  width: 22px;
  height: 22px;
  margin-right: 0;
  font-size: 12px;
}

.dev-slot-mat {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11.5px;
}

.dev-drivers {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  /* 在同一块 slot 背景里，齐着上面那行的 slot 标签 */
  margin: 2px 0 3px 4px;
}

.dev-driver {
  font-family: ui-monospace, Consolas, monospace;
}

/* 材质详情 */
.dev-mat-head {
  padding-bottom: 2px;
}

.dev-back {
  padding: 0;
  border: 0;
  background: none;
  color: var(--accent);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}

.dev-back:hover {
  text-decoration: underline;
}

.dev-mat-name {
  margin-top: 4px;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 13px;
  font-weight: 700;
  overflow-wrap: anywhere;
}

.dev-mat-sub {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-top: 4px;
  color: var(--text2);
  font-size: 12px;
}

.dev-mat-sub code {
  color: var(--text);
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11.5px;
  overflow-wrap: anywhere;
}

.dev-uses {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.dev-use {
  padding: 2px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
  color: var(--text);
  font: inherit;
  font-size: 11.5px;
  cursor: pointer;
}

.dev-use:hover {
  border-color: var(--accent);
}

.dev-colors {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(168px, 1fr));
  gap: 4px;
}

.dev-color {
  display: grid;
  grid-template-columns: 16px minmax(0, 1fr);
  align-items: center;
  gap: 8px;
  padding: 3px 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
  font-size: 11.5px;
}

.dev-swatch {
  width: 18px;
  height: 18px;
  border-radius: 4px;
  border: 1px solid oklch(1 0 0 / 0.14);
}

.dev-color-key {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
}

.dev-texslots {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 4px;
}

.dev-texslot {
  display: grid;
  grid-template-columns: 40px minmax(0, 1fr) auto;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 4px 6px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.dev-texslot:hover:not(.empty) {
  border-color: var(--accent);
}

.dev-texslot.empty {
  opacity: 0.55;
  cursor: default;
}

.dev-texslot-thumb {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 40px;
  height: 40px;
  border: 1px solid var(--border);
  border-radius: 5px;
  background: repeating-conic-gradient(#2a3650 0% 25%, #1e293f 0% 50%) 0 0 / 12px 12px;
  overflow: hidden;
}

.dev-texslot-text {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.dev-texslot-slot {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11.5px;
  color: var(--text);
}

.dev-texslot-file {
  color: var(--text2);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dev-texslot-size {
  color: var(--text2);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
}

.dev-passes {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dev-pass {
  padding: 6px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
}

.dev-pass-head {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.dev-pass-head code {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11.5px;
}

/* 渲染状态一栏一项：标签列按内容定宽，值列左对齐，读起来是对齐的一列 */
.dev-pass-state {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 1px 10px;
  margin-top: 4px;
  color: var(--text2);
  font-size: 11.5px;
  line-height: 1.45;
}

.dev-pass-key {
  color: var(--text2);
}

.dev-pass-state b {
  color: var(--text);
  font-weight: 600;
}

/* 浮点属性和"颜色 / 贴图槽 / 渲染状态"是同一级的分段：标题用 .dev-sec-h 的字号字重，
   内容才是一块带边框的表（原来整段连同标题一起包在盒子里，标题比别的分段低半行） */
.dev-floats {
  margin-top: 10px;
}

.dev-floats > summary {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 4px;
  color: var(--text2);
  font-size: 12px;
  font-weight: 700;
  list-style: none;
  cursor: pointer;
}

/* 原生三角换成和部位手风琴一样的箭头 */
.dev-floats > summary::-webkit-details-marker {
  display: none;
}

.dev-floats > summary::before {
  content: '▸';
  width: 12px;
  font-size: 11px;
  font-weight: 400;
}

.dev-floats[open] > summary::before {
  content: '▾';
}

.dev-float-list {
  padding: 1px 9px 3px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
}

/* 盒子的上边框就是表格的第一条线 */
.dev-float:first-child {
  border-top: 0;
}

.dev-float {
  display: grid;
  grid-template-columns: 8px minmax(0, 1fr) auto;
  align-items: center;
  gap: 10px;
  padding: 2px 0;
  border-top: 1px solid var(--border);
  font-size: 11.5px;
}

.dev-float-dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex: 0 0 auto;
}

/* 浮点属性的用途：着色器真在用（绿）、只影响渲染状态（蓝）、没用到（灰） */
.dev-float-dot.is-shader {
  background: #4ade80;
}

.dev-float-dot.is-state {
  background: var(--accent);
}

.dev-float-dot.is-unused {
  background: #5b6675;
}

.dev-legend {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  margin-left: auto;
  color: var(--text2);
  font-size: 10.5px;
  font-weight: 400;
}

.dev-legend .dev-float-dot {
  margin-left: 6px;
}

.dev-float-key {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
  color: var(--text2);
}

.dev-float-val {
  font-variant-numeric: tabular-nums;
  color: var(--text);
}
</style>