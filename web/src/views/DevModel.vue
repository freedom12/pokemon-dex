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
        <input v-model="query" class="search-bar" style="width: 320px; max-width: 100%" placeholder="搜索名称 / 图鉴号 / 模型名" />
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
              <RouterLink v-if="selected" :to="'/pokemon/' + selected.id" target="_blank">详情页</RouterLink>
            </div>
          </header>
          <div class="dev-viewer">
            <div v-if="isolation" class="dev-isolate-chip">
              只看 <code>{{ isolationLabel }}</code>
              <button type="button" title="显示全部" @click="clearIsolate">×</button>
            </div>
            <PokemonModelViewer
              ref="viewerRef"
              :model-name="preview.model"
              :model-view="preview.view"
              :has-shiny="!!preview.shiny"
              :visibility-group="preview.group"
              view-gizmo
              keep-view
              v-model:shiny="shiny"
              @loaded="onLoaded"
              @error="onLoadError"
              @skeleton-change="skeletonVisible = $event"
              @clip-change="currentClip = $event"
            />
          </div>
          <ul v-if="problems.length" class="dev-problems">
            <li v-for="(problem, i) in problems" :key="i">
              <code>{{ problem.kind }}</code> {{ problem.subject }}：{{ problem.message }}
            </li>
          </ul>
        </template>
        <div v-else class="dev-message">点击左侧任意一只宝可梦</div>
      </section>

      <aside class="dev-side">
        <div class="dev-tabs" role="tablist">
          <button
            v-for="t in tabs"
            :key="t.key"
            type="button"
            role="tab"
            class="dev-tab"
            :class="{ active: sideTab === t.key }"
            :aria-selected="sideTab === t.key"
            @click="sideTab = t.key"
          >
            {{ t.label }}<span class="dev-count">{{ t.count }}</span>
          </button>
        </div>

        <MaterialInspector
          v-if="sideTab === 'materials'"
          :parts="parts"
          :materials="materials"
          :textures="textures"
          :selected-material="selectedMaterial"
          :open-parts="openParts"
          :isolation="isolation"
          :has-info="!!loadedInfo"
          :has-preview="!!preview"
          @select-material="onSelectMaterial"
          @open-part="openPart"
          @toggle-part="togglePart"
          @toggle-isolation="toggleIsolation"
          @pick-texture="pickTexture"
        />
        <TexturePanel
          v-else-if="sideTab === 'textures'"
          :textures="textures"
          :texture-index="textureIndex"
          :pending="texturesPending"
          :load-failure="loadFailure"
          :has-preview="!!preview"
          :texture="shown?.texture ?? null"
          :edges="shown?.edges ?? null"
          @select-texture="onSelectTexture"
        />
        <BonePanel
          v-else-if="sideTab === 'bones'"
          :nodes="loadedInfo?.nodes ?? []"
          :skins="loadedInfo?.skins ?? []"
          :selected-node="selectedNode"
          :skeleton-visible="skeletonVisible"
          :has-info="!!loadedInfo"
          :has-preview="!!preview"
          @select-node="selectNode"
          @toggle-skeleton="toggleSkeleton"
        />
        <AnimationPanel
          v-else
          :clips="loadedInfo?.clips ?? []"
          :layers="loadedInfo?.layers ?? []"
          :expressions="loadedInfo?.expressions ?? []"
          :current-clip="currentClip"
          :default-clip="loadedInfo?.defaultClipIndex ?? -1"
          :has-info="!!loadedInfo"
          :has-preview="!!preview"
          @select-clip="selectClip"
          @locate-node="locateNode"
        />
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import AnimationPanel from '../components/AnimationPanel.vue'
import BonePanel from '../components/BonePanel.vue'
import MaterialInspector from '../components/MaterialInspector.vue'
import TexturePanel from '../components/TexturePanel.vue'
import { getPokemon } from '../data'
import type { LoadedModelInfo, ModelMaterialSummary, ModelTextureInfo } from '../model3d'
import type { Pokemon, PokemonModelView } from '../types'

/**
 * 开发用页面：逐个检查 3D 模型的显示。左侧是图鉴里有模型的全部条目（含没有主数据行的超极巨化），
 * 中间是与详情页相同的模型视图，右侧是检查器：材质页（按部位列出材质，详情里有贴图、颜色、渲染状态
 * 和 ShaderProperty 驱动）交给 MaterialInspector，贴图页（贴图列表 + 选中贴图的 UV 窗口）交给
 * TexturePanel，骨骼页（节点树与蒙皮骨骼）交给 BonePanel，动画页（动作 / 事件 / 图层 / 表情通道）交给
 * AnimationPanel。选中哪个材质、展开哪些部位、3D 里隔离哪一块、UV 跟着哪一帧刷新、当前动作与视口骨骼显隐
 * 都留在本页（查看器的设置是后两者的来源），子组件只读 props、用 emits 请求改动。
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
  return String(p.dexNum).padStart(4, '0') + (p.formNo ? '-' + p.formNo : '')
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
const viewerRef = ref<InstanceType<typeof PokemonModelViewer> | null>(null)
const textures = shallowRef<ModelTextureInfo[]>([])
const texturesPending = ref(false)
/** 选中的贴图在 textures 里的位置 */
const textureIndex = ref(-1)
const loadedInfo = shallowRef<LoadedModelInfo | null>(null)
/** 纹理窗口里的一张：选中的那张和它当前的 UV */
const shown = shallowRef<{ texture: ModelTextureInfo; edges: Float32Array | null } | null>(null)
/** 这个模型解码时跳过的部分；正常模型为空 */
const problems = computed(() => loadedInfo.value?.problems ?? [])

const selectedTexture = computed(() => textures.value[textureIndex.value] ?? null)
const selectedEdges = computed(() => {
  const t = selectedTexture.value
  const info = loadedInfo.value
  if (!t || !info) return null
  return info.meshUvEdges(t.file)
})

watch([selectedTexture, selectedEdges], ([texture, edges]) => {
  if (texture) shown.value = { texture, edges }
})

// ─── 检查器：材质 / 部位 ─────────────────────────────────────────────────────

type SideTab = 'materials' | 'textures' | 'bones' | 'animations'
/** 右栏的页签：名字与计数；顺序就是显示顺序 */
const tabs = computed<{ key: SideTab; label: string; count: number }[]>(() => [
  { key: 'materials', label: '材质', count: materials.value.length },
  { key: 'textures', label: '贴图', count: textures.value.length },
  { key: 'bones', label: '骨骼', count: boneCount.value },
  { key: 'animations', label: '动画', count: animations.value.length },
])
const sideTab = ref<SideTab>('materials')
/** 正在看哪个材质（LoadedModelInfo.materials 里的位置）；null 时是部位列表 */
const selectedMaterial = ref<number | null>(null)
/** 展开的部位 */
const openParts = ref<Set<number>>(new Set())
/** 3D 里只看哪个部位（slot 为 null 是整块）；null 是全部 */
const isolation = ref<{ part: number; slot: number | null } | null>(null)
/** 骨骼页选中的节点（同时决定 3D 里高亮哪根骨骼） */
const selectedNode = ref<number | null>(null)
/** 3D 视口里是否显示骨骼：查看器的设置是唯一来源，改动经 skeleton-change 回来 */
const skeletonVisible = ref(false)
/** 正在播的动作（查看器 settings.clipIndex 的镜像，经 clip-change 回来；-1 是没有） */
const currentClip = ref(-1)

const materials = computed<ModelMaterialSummary[]>(() => loadedInfo.value?.materials ?? [])
/** 查看器动作下拉里的那些动作（可播的）；动画页列的是全部，含表情看表片段与层内片段 */
const animations = computed(() => loadedInfo.value?.animations ?? [])
/** 页签上的骨骼数：所有蒙皮网格的骨骼加起来 */
const boneCount = computed(() => (loadedInfo.value?.skins ?? []).reduce((sum, s) => sum + s.bones, 0))
const parts = computed(() => loadedInfo.value?.parts ?? [])
const isolationLabel = computed(() => {
  const iso = isolation.value
  if (!iso) return ''
  const part = parts.value.find((x) => x.index === iso.part)
  const name = part?.name ?? '#' + iso.part
  return iso.slot === null ? name : name + ' · slot ' + iso.slot
})
function openPart(i: number): void {
  selectedMaterial.value = null
  const next = new Set(openParts.value)
  next.add(i)
  openParts.value = next
}

function togglePart(i: number): void {
  const next = new Set(openParts.value)
  if (next.has(i)) next.delete(i)
  else next.add(i)
  openParts.value = next
}

/** 把隔离状态推给 3D：整块部位 = 它所有 slot 的键 */
function applyIsolation(): void {
  const iso = isolation.value
  if (!iso) {
    viewerRef.value?.api.setIsolatedSlots(null)
    return
  }
  const part = parts.value.find((x) => x.index === iso.part)
  const slots = part
    ? iso.slot === null
      ? part.slots.map((s) => ({ part: iso.part, slot: s.slot }))
      : [{ part: iso.part, slot: iso.slot }]
    : []
  viewerRef.value?.api.setIsolatedSlots(slots.length ? slots : null)
}

/** 只看整块部位（slot 为 null）或单个 submesh；再点一次恢复全部 */
function toggleIsolation(part: number, slot: number | null): void {
  const iso = isolation.value
  isolation.value = iso && iso.part === part && iso.slot === slot ? null : { part, slot }
  applyIsolation()
}

function clearIsolate(): void {
  isolation.value = null
  applyIsolation()
}

/** 点材质的贴图槽：切到贴图页并选中那张（贴图页里按名称排，所以按对象找） */
function pickTexture(file: string | null): void {
  if (!file) return
  const i = textures.value.findIndex((t) => t.file === file)
  if (i < 0) return
  textureIndex.value = i
  sideTab.value = 'textures'
}

/** 骨骼页选了一个节点：记下来，并让视口高亮那根骨骼 */
function selectNode(index: number): void {
  selectedNode.value = index
  viewerRef.value?.api.setBoneHighlight(index)
}

/** 动画页点了某个可播片段：让查看器切过去（状态经 clip-change 回来） */
function selectClip(index: number): void {
  currentClip.value = index
  viewerRef.value?.api.setClip(index)
}

/** 动画页点了片段驱动的辅助节点：跳到骨骼页选中它，视口随之高亮 */
function locateNode(index: number): void {
  sideTab.value = 'bones'
  selectNode(index)
}

/** 切换视口里的骨骼显隐（查看器设置里的那个开关） */
function toggleSkeleton(): void {
  viewerRef.value?.api.setSkeletonVisible(!skeletonVisible.value)
}

/** 材质页请求选中某个材质；null 是点返回回到部位列表 */
function onSelectMaterial(index: number | null): void {
  selectedMaterial.value = index
}

/** 贴图页请求选中某一张 */
function onSelectTexture(index: number): void {
  textureIndex.value = index
}

// ─── UV 线跟着当前帧 ─────────────────────────────────────────────────────────

let stopFrames = () => {}
let frameTick = 0

/**
 * 动作会移动贴图的 UV 变换（第二层、眼睛图鉴、火焰遮罩的滚动），所以窗口的 UV 线按当前帧刷新：隔两帧看一次，
 * 变换没动时引擎给的是同一个数组，不用重画
 */
function onFrame() {
  const info = loadedInfo.value
  const current = shown.value
  if (!info || !current) return
  if (++frameTick % 3) return
  const edges = info.meshUvEdges(current.texture.file)
  if (edges !== current.edges) shown.value = { texture: current.texture, edges }
}

// 连续按键时不要每个模型都下载一遍，稍等一下再加载 3D 视图
let previewTimer: number | undefined
watch(wanted, (next) => {
  window.clearTimeout(previewTimer)
  if (next?.model !== preview.value?.model) {
    // 一选中别的模型就先把贴图和 UV 撤下来，不等防抖，也不等新模型加载完
    textures.value = []
    textureIndex.value = -1
    loadedInfo.value = null
    shown.value = null
    texturesPending.value = true
    loadFailure.value = ''
    selectedMaterial.value = null
    openParts.value = new Set()
    isolation.value = null
  }
  previewTimer = window.setTimeout(() => {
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
  loadFailure.value = ''
  // 换模型从第一张贴图看起
  textureIndex.value = info.textures.length ? 0 : -1
  // 部位默认全展开
  selectedMaterial.value = null
  openParts.value = new Set(info.parts.map((p) => p.index))
  isolation.value = null
  // 骨骼页的选中对新模型没有意义，视口里的高亮也一并撤掉
  selectedNode.value = null
  viewerRef.value?.api.setBoneHighlight(null)
  // 换了模型动作回到它的默认动作（查看器那边同样会设，并经 clip-change 报回来）
  currentClip.value = info.defaultClipIndex
  // 视图这时已经挂好，可以跟着它的帧刷新 UV 线
  stopFrames()
  stopFrames = viewerRef.value?.api.onFrame(onFrame) ?? (() => {})
}

/** 模型加载失败：页面这边也得收起"加载中"，并说明是哪一只没出来 */
function onLoadError(message: string) {
  texturesPending.value = false
  textures.value = []
  shown.value = null
  loadFailure.value = message
}

const loadFailure = ref('')

function select(id: string) {
  if (selectedId.value === id) return
  selectedId.value = id
  gender.value = 'male'
  nextTick(() => {
    listRef.value?.querySelector('[data-row="' + id + '"]')?.scrollIntoView({ block: 'nearest' })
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
  stopFrames()
  window.clearTimeout(previewTimer)
  window.removeEventListener('keydown', onKey)
})
</script>

<style scoped>
/* 与其它页面同宽（.container 的 1240px）。高度铺满导航栏以下的视口：页头留出上下的空隙，
   底部保留 .container 的内边距，列表、模型视图与检查器各自滚动，页面本身不滚动 */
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

.dev-body {
  flex: 1;
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr) 400px;
  grid-template-rows: minmax(0, 1fr);
  gap: 12px 16px;
  min-height: 0;
}

.dev-list {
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
  transition:
    border-color 0.2s var(--ease-out),
    color 0.2s var(--ease-out),
    background-color 0.2s var(--ease-out);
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

.dev-viewer {
  position: relative;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

/* 隔离提示条：压在模型视图左上角 */
.dev-isolate-chip {
  position: absolute;
  top: 8px;
  left: 8px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  max-width: calc(100% - 16px);
  padding: 3px 4px 3px 10px;
  border: 1px solid var(--accent);
  border-radius: 999px;
  background: rgba(18, 28, 46, 0.86);
  backdrop-filter: blur(8px);
  color: var(--text2);
  font-size: 11.5px;
}

.dev-isolate-chip code {
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text);
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
}

.dev-isolate-chip button {
  width: 18px;
  height: 18px;
  padding: 0;
  border: 0;
  border-radius: 999px;
  background: rgba(var(--accent-rgb), 0.18);
  color: var(--accent);
  font-size: 12px;
  line-height: 1;
  cursor: pointer;
}

.dev-isolate-chip button:hover {
  background: rgba(var(--accent-rgb), 0.34);
}

.dev-problems {
  margin: 8px 0 0;
  padding: 8px 12px;
  list-style: none;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: var(--bg2);
  color: var(--text2);
  font-size: 12px;
  line-height: 1.5;
}

.dev-problems code {
  color: var(--accent);
}

/* ── 右侧检查器 ──────────────────────────────────────────────────────────── */

.dev-side {
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
}

.dev-tabs {
  display: flex;
  gap: 4px;
  padding: 8px 8px 0;
  border-bottom: 1px solid var(--border);
}

.dev-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px 7px;
  border: 1px solid transparent;
  border-bottom: 0;
  border-radius: 8px 8px 0 0;
  background: none;
  color: var(--text2);
  font: inherit;
  font-size: 13px;
  cursor: pointer;
}

.dev-tab:hover {
  color: var(--text);
}

.dev-tab.active {
  margin-bottom: -1px;
  border-color: var(--border);
  background: var(--bg2);
  color: var(--text);
  font-weight: 700;
}

/* 材质 / 贴图检查器（子组件）里也复用下面两个原子。scoped 样式只到子组件根节点，所以它们写成
   :global：在 DevModel.vue 里留一份定义，子组件里不再重复抄一遍（类名都带 dev- 前缀，不会外溢） */
:global(.dev-count) {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--bg3);
  color: var(--text2);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

/* 两个检查器的滚动容器：材质页、贴图页的根节点都是它（子组件根节点带父级 scope 属性） */
.dev-side-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px 14px;
}

/* 材质 / 贴图 / 骨骼三个检查器共用的小原子：分段标题、小圆角标签、次要文字 */
:global(.dev-sec-h) {
  margin: 10px 0 4px;
  color: var(--text2);
  font-size: 12px;
  font-weight: 700;
}

:global(.dev-chip) {
  display: inline-flex;
  align-items: center;
  padding: 0 6px;
  border: 1px solid var(--border);
  border-radius: 999px;
  background: var(--bg2);
  color: var(--text2);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

:global(.dev-muted) {
  color: var(--text2);
  font-size: 12px;
}

/* 三个检查器的面板顶部摘要行（N 部位 / N 节点 / N 片段…，有的右边挂个按钮） */
:global(.dev-panel-summary) {
  display: flex;
  align-items: center;
  gap: 12px;
  color: var(--text2);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

/* 面板里的卡片：渲染状态、颜色、贴图槽、蒙皮、片段、图层……同一套边框、圆角与底色 */
:global(.dev-card) {
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
}

/* 「标签 / 值」两列对齐的表：渲染状态、选中节点；值用 <b> */
:global(.dev-kv) {
  display: grid;
  grid-template-columns: max-content minmax(0, 1fr);
  gap: 1px 10px;
  color: var(--text2);
  font-size: 11.5px;
  line-height: 1.45;
}

:global(.dev-kv b) {
  min-width: 0;
  color: var(--text);
  font-weight: 600;
  overflow-wrap: anywhere;
}

:global(.dev-message) {
  padding: 40px;
  text-align: center;
  color: var(--text2);
  font-size: 13px;
}

.dev-error {
  color: var(--accent);
}

/* 窄屏放不下三栏时上下堆叠，恢复自然滚动 */
@media (max-width: 1200px) {
  .dev {
    height: auto;
  }

  .dev-body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto;
  }

  .dev-list {
    max-height: 50vh;
  }

  .dev-viewer {
    height: 70vw;
    max-height: 420px;
  }

  .dev-side {
    max-height: 80vh;
  }
}
</style>