<template>
  <div class="dev-side-body dev-bones">
    <div class="dev-bone-summary">
      <span>{{ nodes.length }} 节点</span>
      <span>{{ skins.length }} 蒙皮</span>
      <span v-if="boneTotal">{{ boneTotal }} 骨骼</span>
      <button
        type="button"
        class="dev-chip dev-bone-viewport"
        :class="{ active: skeletonVisible }"
        :aria-pressed="skeletonVisible"
        title="在 3D 视口里显示/隐藏骨骼（和查看器设置里的开关是同一个）"
        @click="emit('toggle-skeleton')"
      >
        {{ skeletonVisible ? '隐藏骨骼' : '显示骨骼' }}
      </button>
    </div>

    <div v-if="!hasInfo || !nodes.length" class="dev-message">
      {{ hasPreview ? '正在读取节点…' : '选择一只宝可梦' }}
    </div>

    <template v-else>
      <template v-if="selectedInfo">
        <div class="dev-sec-h">选中节点</div>
        <div class="dev-node-detail">
          <span class="dev-node-detail-key">节点</span>
          <b>#{{ selectedInfo.index }} {{ selectedInfo.name }}</b>
          <span class="dev-node-detail-key">父</span>
          <b>{{ selectedInfo.parent >= 0 ? '#' + selectedInfo.parent : '—' }}</b>
          <span class="dev-node-detail-key">位置</span>
          <b>{{ vecText(selectedInfo.pos) }}</b>
          <span class="dev-node-detail-key">缩放</span>
          <b>{{ vecText(selectedInfo.scl) }}</b>
          <span class="dev-node-detail-key">角色</span>
          <b>{{ selectedInfo.roles.length ? selectedInfo.roles.map(roleLabel).join(' / ') : '—' }}</b>
        </div>
      </template>

      <template v-if="skins.length">
        <div class="dev-sec-h">蒙皮</div>
        <div class="dev-skins">
          <div v-for="s in skins" :key="s.mesh" class="dev-skin">
            <div class="dev-skin-head">
              <span class="dev-skin-name" :title="s.meshName">{{ s.meshName }}</span>
              <span class="dev-chip">{{ s.bones }} 骨骼</span>
              <span class="dev-muted">{{ s.vertices.toLocaleString() }} 顶点</span>
            </div>
            <div class="dev-skin-root">
              根骨骼 <code :title="s.rootBone">{{ s.rootBone || '（无）' }}</code>
            </div>
          </div>
        </div>
      </template>

      <div class="dev-sec-h dev-bones-head">
        <span>节点树</span>
        <button
          type="button"
          class="dev-chip dev-bone-filter"
          :class="{ active: onlyBones }"
          :aria-pressed="onlyBones"
          title="藏掉网格挂载点、驱动空节点这些，只留蒙皮骨骼"
          @click="onlyBones = !onlyBones"
        >
          只看骨骼
        </button>
      </div>
      <div class="dev-nodes">
        <div
          v-for="n in visibleNodes"
          :key="n.index"
          class="dev-node"
          :class="{ selected: n.index === selectedNode }"
          :style="{ paddingLeft: 4 + Math.min(n.depth, 12) * 10 + 'px' }"
        >
          <button
            v-if="hasChildren(n.index) && !onlyBones"
            type="button"
            class="dev-node-caret"
            :title="collapsed.has(n.index) ? '展开' : '收起'"
            @click="toggleCollapse(n.index)"
          >
            {{ collapsed.has(n.index) ? '▸' : '▾' }}
          </button>
          <span v-else class="dev-node-caret is-empty"></span>
          <button
            type="button"
            class="dev-node-pick"
            :title="n.name"
            @click="emit('select-node', n.index)"
          >
            <span class="dev-node-index">#{{ n.index }}</span>
            <span class="dev-node-title">{{ n.name }}</span>
            <span v-for="r in n.roles" :key="r" class="dev-chip" :class="'is-' + r">{{ roleLabel(r) }}</span>
            <span v-if="!n.active" class="dev-chip is-off">停用</span>
          </button>
        </div>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { ModelNodeInfo, ModelNodeRole, ModelSkinInfo } from '../model3d'

/**
 * 骨骼页：节点树 + 每个蒙皮网格的骨骼。节点按层级缩进列出，带角色标记（挂网格 / 蒙皮骨骼 /
 * ShaderProperty 驱动 / 显隐驱动 / 模型原点 / 透明簇），点一行在顶部看它的父级、位置与缩放。
 *
 * 这里只有展示：节点和蒙皮的数据由 `LoadedModelInfo` 给，收起哪些子树、选中哪个节点是本地视图状态。
 */
const props = defineProps<{
  /** 节点树（`LoadedModelInfo.nodes`） */
  nodes: ModelNodeInfo[]
  /** 每个蒙皮网格的骨骼（`LoadedModelInfo.skins`） */
  skins: ModelSkinInfo[]
  /** 选中的节点（页面持有：它同时决定 3D 里高亮哪根骨骼） */
  selectedNode: number | null
  /** 3D 视口里是否显示骨骼 */
  skeletonVisible: boolean
  /** 模型信息已经解码完 */
  hasInfo: boolean
  /** 已经选中一只模型（3D 视图正在加载） */
  hasPreview: boolean
}>()

const emit = defineEmits<{
  /** 点了某个节点：页面把它交给视口高亮 */
  'select-node': [index: number]
  /** 切换视口里的骨骼显隐 */
  'toggle-skeleton': []
}>()

/** 收起的节点（默认全展开） */
const collapsed = ref<Set<number>>(new Set())
/** 只看骨骼：藏掉网格挂载点和驱动空节点 */
const onlyBones = ref(false)

// 换了模型（节点树换了一份）就回到全展开：上一只的收起状态对新模型没有意义（选中由页面重置）
watch(
  () => props.nodes,
  () => {
    collapsed.value = new Set()
  },
)

const boneTotal = computed(() => props.skins.reduce((sum, s) => sum + s.bones, 0))
/** 选中节点的那一条数据（页面给的是下标） */
const selectedInfo = computed(() =>
  props.selectedNode === null ? null : (props.nodes[props.selectedNode] ?? null),
)

/** 每个节点的子节点数量：为 0 的行不给收起箭头 */
const childCount = computed(() => {
  const counts = new Map<number, number>()
  for (const n of props.nodes) {
    if (n.parent >= 0) counts.set(n.parent, (counts.get(n.parent) ?? 0) + 1)
  }
  return counts
})

function hasChildren(index: number): boolean {
  return (childCount.value.get(index) ?? 0) > 0
}

function toggleCollapse(index: number): void {
  const next = new Set(collapsed.value)
  if (next.has(index)) next.delete(index)
  else next.add(index)
  collapsed.value = next
}

/** 显示哪些行：收起节点的后代不画；只看骨骼时只留 bone 角色，且不按收起过滤 */
const visibleNodes = computed(() =>
  props.nodes.filter((n) => {
    if (onlyBones.value) return n.roles.includes('bone')
    let p = n.parent
    let guard = 0
    while (p >= 0 && guard++ < props.nodes.length) {
      if (collapsed.value.has(p)) return false
      p = props.nodes[p]?.parent ?? -1
    }
    return true
  }),
)

const ROLE_LABELS: Record<ModelNodeRole, string> = {
  mesh: '网格',
  bone: '骨',
  uv: 'UV',
  vis: '显隐',
  origin: '原点',
  cluster: '簇',
}

function roleLabel(role: ModelNodeRole): string {
  return ROLE_LABELS[role] ?? role
}

/** 三个数压成一行：整数不带小数点，其余留三位 */
function vecText(v: [number, number, number]): string {
  const one = (x: number): string => (Number.isInteger(x) ? String(x) : String(Number(x.toFixed(3))))
  return v.map(one).join(', ')
}
</script>

<style scoped>
/* 滚动容器（.dev-side-body）与标题原子由 DevModel 提供，这里只写骨骼页自己的排布 */
.dev-bones {
  display: flex;
  flex-direction: column;
  gap: 2px;
  overscroll-behavior: contain;
}

.dev-bones > * {
  flex: 0 0 auto;
}

.dev-bone-summary {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--text2);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.dev-bone-viewport,
.dev-bone-filter {
  cursor: pointer;
}

.dev-bone-viewport {
  margin-left: auto;
}

/* 「节点树」这一行：标题在左，只看骨骼的开关在右 */
.dev-bones-head {
  display: flex;
  align-items: center;
  gap: 6px;
}

.dev-bones-head .dev-bone-filter {
  margin-left: auto;
  /* 标题是 700，按钮回到正文字重 */
  font-weight: 400;
}

.dev-bone-viewport.active,
.dev-bone-filter.active {
  border-color: var(--accent);
  background: rgba(var(--accent-rgb), 0.22);
  color: var(--accent);
}

/* 选中节点的属性表 */
.dev-node-detail {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 1px 10px;
  padding: 5px 9px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
  color: var(--text2);
  font-size: 11.5px;
  line-height: 1.45;
}

.dev-node-detail b {
  min-width: 0;
  color: var(--text);
  font-weight: 600;
  overflow-wrap: anywhere;
}

/* 蒙皮 */
.dev-skins {
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dev-skin {
  padding: 5px 8px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
}

.dev-skin-head {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.dev-skin-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 12px;
}

.dev-skin-root {
  margin-top: 3px;
  color: var(--text2);
  font-size: 11px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dev-skin-root code {
  color: var(--text);
  font-family: ui-monospace, Consolas, monospace;
}

/* 节点树 */
.dev-nodes {
  display: flex;
  flex-direction: column;
}

.dev-node {
  display: flex;
  align-items: center;
  gap: 2px;
  padding-right: 4px;
  border-radius: 6px;
}

.dev-node:hover {
  background: rgba(var(--accent-rgb), 0.08);
}

.dev-node.selected {
  background: rgba(var(--accent-rgb), 0.16);
}

.dev-node-caret {
  flex: 0 0 auto;
  width: 14px;
  padding: 0;
  border: 0;
  background: none;
  color: var(--text2);
  font-size: 10px;
  line-height: 18px;
  cursor: pointer;
}

.dev-node-caret.is-empty {
  cursor: default;
}

.dev-node-pick {
  flex: 1;
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  padding: 1px 0;
  border: 0;
  background: none;
  color: var(--text);
  font: inherit;
  font-size: 12px;
  text-align: left;
  cursor: pointer;
}

.dev-node-index {
  flex: 0 0 auto;
  color: var(--text2);
  font-size: 10.5px;
  font-variant-numeric: tabular-nums;
}

.dev-node-title {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11.5px;
}

.dev-node .dev-chip {
  padding: 0 4px;
  font-size: 10px;
}

/* 骨架是这个页面最关心的一类节点，给它一点颜色 */
.dev-node .dev-chip.is-bone {
  border-color: var(--accent);
  color: var(--accent);
}

.dev-node .dev-chip.is-off {
  opacity: 0.6;
}
</style>