<template>
  <div class="dev">
    <div class="page-header">
      <div>
        <div class="page-title">模型检查</div>
        <div class="page-count">
          共 {{ rows.length }} 个模型<span v-if="visibleRows.length !== rows.length">，当前显示 {{ visibleRows.length }} 个</span>
        </div>
      </div>
      <div class="dev-tools">
        <span class="dev-hint">↑ / ↓ 切换</span>
        <input v-model="query" class="dev-search" type="search" placeholder="搜索名称 / 图鉴号 / 模型名" />
      </div>
    </div>

    <div v-if="error" class="dev-message dev-error">{{ error }}</div>
    <div v-else-if="!loaded" class="dev-message">加载中...</div>

    <div v-else class="dev-body">
      <div ref="listRef" class="dev-list">
        <button
          v-for="p in visibleRows"
          :key="p.id"
          type="button"
          class="dev-row"
          :class="{ active: p.id === selectedId }"
          :data-row="p.id"
          @click="select(p.id)"
        >
          <span class="dev-dex">{{ dexLabel(p) }}</span>
          <span class="dev-name">
            {{ p.name }}<span v-if="p.form" class="dev-form">{{ p.form }}</span>
            <span v-if="p.modelFemale" class="dev-female" title="有独立的雌性模型">♀</span>
          </span>
          <span class="dev-model">{{ p.model }}</span>
        </button>
        <div v-if="!visibleRows.length" class="dev-message">没有符合条件的条目</div>
      </div>

      <section class="dev-stage">
        <template v-if="preview">
          <header class="dev-stage-head">
            <div class="dev-stage-name">
              <span class="dev-stage-title">
                {{ selected?.name }}<span v-if="selected?.form"> ({{ selected.form }})</span>
              </span>
              <span v-if="selected" class="dev-stage-meta">
                #{{ dexLabel(selected) }} · {{ selected.id }} · <code>{{ preview.model }}</code>
              </span>
            </div>
            <div class="dev-stage-tools">
              <div v-if="selected?.modelFemale" class="dev-gender">
                <button
                  type="button"
                  class="dev-gender-btn"
                  :class="{ active: gender === 'male' }"
                  title="雄性模型"
                  @click="gender = 'male'"
                >
                  ♂
                </button>
                <button
                  type="button"
                  class="dev-gender-btn"
                  :class="{ active: gender === 'female' }"
                  title="雌性模型"
                  @click="gender = 'female'"
                >
                  ♀
                </button>
              </div>
              <RouterLink v-if="selected" :to="`/pokemon/${selected.id}`" target="_blank">详情页</RouterLink>
            </div>
          </header>
          <div class="dev-stage-body">
            <!-- 与详情页相同的默认取景：按原游戏的固定机位，不是包围盒 -->
            <div class="dev-viewer">
              <PokemonModelViewer
                :model-name="preview.model"
                :model-view="preview.view"
                :has-shiny="!!preview.shiny"
                :visibility-group="preview.group"
                view-gizmo
                keep-view
                v-model:shiny="shiny"
                @loaded="onLoaded"
              />
            </div>
            <TextureInspector :texture="shown?.texture ?? null" :edges="shown?.edges ?? null" />
          </div>
        </template>
        <div v-else class="dev-message">点击左侧任意一只宝可梦</div>
      </section>

      <section class="dev-textures">
        <header class="dev-textures-head">
          贴图
          <span class="dev-count">{{ textures.length }}</span>
        </header>
        <div v-if="textures.length" class="dev-texture-grid">
          <button
            v-for="(t, i) in textures"
            :key="`${i}:${t.name}`"
            type="button"
            class="dev-texture"
            :class="{ active: i === textureIndex }"
            @click="textureIndex = i"
          >
            <span class="dev-texture-img">
              <ModelTextureThumb :texture="t" />
            </span>
            <span class="dev-texture-name" :title="t.name">{{ t.name }}</span>
            <span class="dev-texture-meta">{{ t.width }} × {{ t.height }} · {{ t.srgb ? 'sRGB' : '线性' }}</span>
            <span class="dev-texture-uses" :title="t.usedBy.join('，')">{{ t.usedBy.join('，') }}</span>
          </button>
        </div>
        <div v-else-if="preview" class="dev-message">
          {{ texturesPending ? '贴图随模型一起加载' : '这个模型没有贴图' }}
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import ModelTextureThumb from '../components/ModelTextureThumb.vue'
import TextureInspector from '../components/TextureInspector.vue'
import { getPokemon } from '../data'
import type { LoadedModelInfo, ModelTextureInfo } from '../model3d'
import type { Pokemon, PokemonModelView } from '../types'

/**
 * 开发用页面：逐个检查 3D 模型的显示。左侧是图鉴里有模型的全部条目（含没有主数据行的超极巨化），
 * 右上是与详情页相同的模型视图，它的右边是选中的贴图和网格的 UV，右下是该模型用到的贴图。
 */

const PokemonModelViewer = defineAsyncComponent(() => import('../components/PokemonModelViewer.vue'))

/** 要在视图里显示的模型：普通 / 异色 / 雌性各有各的主数据相机参数 */
interface Preview {
  model: string
  /** 异色模型，没有则为空 */
  shiny: string
  view: PokemonModelView | null
  group: number
}

const loaded = ref(false)
const error = ref('')
const rows = ref<Pokemon[]>([])
const rowById = new Map<string, Pokemon>()

const query = ref('')
const selectedId = ref<string | null>(null)
const gender = ref<'male' | 'female'>('male')
const shiny = ref(false)
const listRef = ref<HTMLElement | null>(null)

function dexLabel(p: Pokemon): string {
  return `${String(p.dexNum).padStart(4, '0')}${p.formNo ? `-${p.formNo}` : ''}`
}

const visibleRows = computed(() => {
  const q = query.value.trim().toLowerCase()
  if (!q) return rows.value
  return rows.value.filter(
    (p) =>
      p.name.toLowerCase().includes(q) ||
      p.form.toLowerCase().includes(q) ||
      p.model.toLowerCase().includes(q) ||
      dexLabel(p) === q ||
      String(p.dexNum) === q,
  )
})

// ─── 选中条目与预览 ─────────────────────────────────────────────────────────

const selected = computed(() => (selectedId.value ? (rowById.get(selectedId.value) ?? null) : null))

function previewOf(p: Pokemon, female: boolean, useShiny: boolean): Preview {
  const model = female && p.modelFemale ? p.modelFemale : p.model
  const shinyName = female && p.modelFemale ? p.modelShinyFemale || p.modelFemale : p.modelShiny || p.model
  // 同一形态的 k 条目共用一个模型，只差模型的可见组（霜奶仙的糖饰）：kN 对应第 N 组
  const k = /k(\d+)$/.exec(p.id)
  return {
    model: useShiny && shinyName !== model ? shinyName : model,
    shiny: shinyName !== model ? shinyName : '',
    view: female && p.modelFemale ? (p.modelViewFemale ?? p.modelView) : p.modelView,
    group: k ? Number(k[1]) : 0,
  }
}

const wanted = computed(() => {
  const p = selected.value
  return p ? previewOf(p, gender.value === 'female', shiny.value) : null
})

const preview = ref<Preview | null>(null)
const textures = shallowRef<ModelTextureInfo[]>([])
const texturesPending = ref(false)
/** 选中的贴图在 `textures` 里的位置 */
const textureIndex = ref(-1)
const loadedInfo = shallowRef<LoadedModelInfo | null>(null)
/** 纹理窗口里的一张：选中的那张，下一个模型加载期间也留着它 */
const shown = shallowRef<{ texture: ModelTextureInfo; edges: Float32Array | null } | null>(null)

const selectedTexture = computed(() => textures.value[textureIndex.value] ?? null)
const selectedEdges = computed(() => {
  const t = selectedTexture.value
  const info = loadedInfo.value
  if (!t || !info) return null
  const i = info.textures.indexOf(t)
  return i < 0 ? null : info.meshUvEdges(i)
})

watch([selectedTexture, selectedEdges], ([texture, edges]) => {
  if (texture) shown.value = { texture, edges }
})

// 连续按键时不要每个模型都下载一遍，稍等一下再加载 3D 视图
let previewTimer: number | undefined
watch(wanted, (next) => {
  window.clearTimeout(previewTimer)
  previewTimer = window.setTimeout(() => {
    if (next?.model !== preview.value?.model) {
      textures.value = []
      texturesPending.value = true
    }
    preview.value = next
  }, 150)
})

/** 贴图按名称排：逐个切换模型时，同名部位的贴图总在同一格，不随材质的先后变动 */
function byName(a: ModelTextureInfo, b: ModelTextureInfo): number {
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0
}

function onLoaded(info: LoadedModelInfo) {
  loadedInfo.value = info
  textures.value = [...info.textures].sort(byName)
  texturesPending.value = false
  // 每换一个模型都从第一张贴图看起
  textureIndex.value = info.textures.length ? 0 : -1
}

function select(id: string) {
  if (selectedId.value === id) return
  selectedId.value = id
  gender.value = 'male'
  nextTick(() => {
    listRef.value?.querySelector(`[data-row="${id}"]`)?.scrollIntoView({ block: 'nearest' })
  })
}

function onKey(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null
  if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  e.preventDefault()
  const list = visibleRows.value
  if (!list.length) return
  const index = list.findIndex((p) => p.id === selectedId.value)
  const next = index < 0 ? 0 : Math.min(Math.max(index + (e.key === 'ArrowDown' ? 1 : -1), 0), list.length - 1)
  select(list[next].id)
}

onMounted(async () => {
  try {
    const list = await getPokemon()
    const withModel = list
      .filter((p) => p.model)
      .sort((a, b) => a.dexNum - b.dexNum || a.formNo - b.formNo || a.id.localeCompare(b.id))
    for (const p of withModel) rowById.set(p.id, p)
    rows.value = withModel
    loaded.value = true
    if (withModel.length) selectedId.value = withModel[0].id
  } catch {
    error.value = '数据加载失败，请刷新重试'
  }
  window.addEventListener('keydown', onKey)
})

onBeforeUnmount(() => {
  window.clearTimeout(previewTimer)
  window.removeEventListener('keydown', onKey)
})
</script>

<style scoped>
/* 与其它页面同宽（.container 的 1240px）。高度铺满导航栏以下的视口：页头留出上下的空隙，
   底部保留 .container 的内边距，列表、模型与贴图面板各自滚动，页面本身不滚动 */
.dev {
  display: flex;
  flex-direction: column;
  height: calc(100vh - 60px - 36px);
}

.dev-tools {
  display: flex;
  align-items: center;
  gap: 12px;
}

.dev-hint {
  font-size: 12px;
  color: var(--text2);
}

.dev-search {
  width: 260px;
  height: 34px;
  padding: 0 12px;
  border-radius: var(--radius-sm);
  border: 2px solid var(--border);
  background: var(--card);
  color: var(--text);
  font-size: 13px;
  font-family: var(--font-body);
  outline: none;
  transition: border-color 0.2s var(--ease-out);
}

.dev-search:focus {
  border-color: var(--accent);
}

.dev-body {
  flex: 1;
  display: grid;
  grid-template-columns: 320px minmax(0, 1fr);
  grid-template-rows: minmax(0, 2fr) minmax(0, 1fr);
  gap: 12px 16px;
  min-height: 0;
}

.dev-list {
  grid-row: 1 / 3;
  min-height: 0;
  overflow: auto;
  padding: 4px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.dev-row {
  display: grid;
  grid-template-columns: 52px minmax(0, 1fr) minmax(0, 112px);
  align-items: baseline;
  gap: 8px;
  width: 100%;
  padding: 5px 8px;
  border: 0;
  border-radius: 8px;
  background: none;
  color: var(--text);
  font: inherit;
  font-size: 12.5px;
  text-align: left;
  cursor: pointer;
}

.dev-row:hover {
  background: rgba(var(--accent-rgb), 0.08);
}

.dev-row.active {
  background: rgba(var(--accent-rgb), 0.16);
}

.dev-dex {
  color: var(--text2);
  font-variant-numeric: tabular-nums;
}

.dev-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dev-form {
  margin-left: 6px;
  color: var(--text2);
  font-size: 12px;
}

.dev-female {
  margin-left: 4px;
  color: var(--accent-purple);
  font-weight: 700;
}

.dev-model {
  color: var(--text2);
  font-family: ui-monospace, Consolas, monospace;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dev-stage {
  display: flex;
  flex-direction: column;
  min-height: 0;
  padding: 10px 12px 12px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.dev-stage-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 2px 2px 10px;
}

.dev-stage-name {
  min-width: 0;
}

.dev-stage-title {
  font-size: 16px;
  font-weight: 700;
}

.dev-stage-meta {
  display: block;
  margin-top: 2px;
  font-size: 12px;
  color: var(--text2);
}

.dev-stage-meta code {
  color: var(--text);
  font-family: ui-monospace, Consolas, monospace;
}

.dev-stage-tools {
  display: flex;
  align-items: center;
  gap: 12px;
  font-size: 13px;
  white-space: nowrap;
}

.dev-stage-tools a {
  color: var(--accent);
  text-decoration: none;
}

.dev-stage-tools a:hover {
  text-decoration: underline;
}

.dev-gender {
  display: flex;
  gap: 6px;
}

.dev-gender-btn {
  width: 30px;
  height: 30px;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--bg2);
  color: var(--text2);
  font-size: 14px;
  cursor: pointer;
  transition: all 0.2s var(--ease-out);
}

.dev-gender-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.dev-gender-btn.active {
  background: rgba(var(--accent-rgb), 0.25);
  border-color: var(--accent);
  color: var(--accent);
}

/* 模型视图占一半宽度，另一半是选中的贴图 */
.dev-stage-body {
  flex: 1;
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
  gap: 12px;
  min-height: 0;
}

.dev-viewer {
  min-width: 0;
  min-height: 0;
}

.dev-textures {
  grid-column: 2;
  grid-row: 2;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.dev-textures-head {
  padding: 2px 2px 8px;
  font-size: 13px;
  font-weight: 700;
  color: var(--text2);
}

.dev-texture-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 12px;
}

.dev-texture {
  display: block;
  min-width: 0;
  padding: 6px;
  border: 2px solid transparent;
  border-radius: 10px;
  background: none;
  color: var(--text);
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition:
    border-color 0.15s var(--ease-out),
    background-color 0.15s var(--ease-out);
}

.dev-texture:hover {
  background: rgba(var(--accent-rgb), 0.08);
}

.dev-texture.active {
  border-color: var(--accent);
}

/* 棋盘格衬出贴图的透明部分；高度随视口收缩，矮屏上一行卡片也放得下 */
.dev-texture-img {
  display: flex;
  align-items: center;
  justify-content: center;
  height: clamp(80px, 14vh, 160px);
  padding: 6px;
  border: 1px solid var(--border);
  border-radius: 8px;
  background: repeating-conic-gradient(#2a3650 0% 25%, #1e293f 0% 50%) 0 0 / 16px 16px;
}

.dev-texture-name {
  display: block;
  margin-top: 6px;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dev-texture-meta {
  display: block;
  font-size: 12px;
  color: var(--text2);
}

.dev-texture-uses {
  display: -webkit-box;
  margin-top: 2px;
  font-size: 11.5px;
  color: var(--text2);
  overflow-wrap: anywhere;
  -webkit-box-orient: vertical;
  -webkit-line-clamp: 2;
  overflow: hidden;
}

.dev-message {
  padding: 40px;
  text-align: center;
  color: var(--text2);
  font-size: 13px;
}

.dev-error {
  color: var(--accent);
}

/* 窄屏放不下两栏时上下堆叠，恢复自然滚动 */
@media (max-width: 1100px) {
  .dev {
    height: auto;
  }

  .dev-body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto;
  }

  .dev-list {
    grid-row: auto;
    max-height: 50vh;
  }

  .dev-stage-body {
    grid-template-columns: minmax(0, 1fr);
  }

  .dev-viewer,
  .tex-inspector {
    height: 70vw;
    max-height: 420px;
  }

  .dev-textures {
    grid-column: auto;
    grid-row: auto;
    max-height: 50vh;
  }
}
</style>
