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
            type="button"
            role="tab"
            class="dev-tab"
            :class="{ active: sideTab === 'materials' }"
            :aria-selected="sideTab === 'materials'"
            @click="sideTab = 'materials'"
          >
            材质<span class="dev-count">{{ materials.length }}</span>
          </button>
          <button
            type="button"
            role="tab"
            class="dev-tab"
            :class="{ active: sideTab === 'textures' }"
            :aria-selected="sideTab === 'textures'"
            @click="sideTab = 'textures'"
          >
            贴图<span class="dev-count">{{ textures.length }}</span>
          </button>
        </div>

        <div v-if="sideTab === 'materials'" class="dev-side-body dev-mats">
          <template v-if="materialDetail">
            <div class="dev-mat-head">
              <button type="button" class="dev-back" @click="selectedMaterial = null">← 部位与材质</button>
              <div class="dev-mat-name" :title="materialDetail.name">{{ materialDetail.name }}</div>
              <div class="dev-mat-sub">
                <code v-if="materialDetail.shaderName">{{ materialDetail.shaderName }}</code>
                <span v-else class="dev-muted">没有 shader 名</span>
                <span class="dev-chip">queue {{ materialDetail.queue }}</span>
                <span class="dev-chip">{{ materialDetail.passes.length }} pass</span>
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
                @click="openPart(u.part)"
              >
                {{ u.partName }} <span class="dev-muted">slot {{ u.slot }}</span>
              </button>
              <span v-if="!materialDetail.usedBy.length" class="dev-muted">没有部位用到（只在解码里出现）</span>
            </div>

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
                  @click="pickTexture(t.file)"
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

            <template v-if="materialDetail.passes.length">
              <div class="dev-sec-h">渲染状态</div>
              <div class="dev-passes">
                <div v-for="(p, i) in materialDetail.passes" :key="i" class="dev-pass">
                  <div class="dev-pass-head">
                    <span class="dev-chip">pass {{ i }}</span>
                    <code :title="p.shader">{{ p.shader }}</code>
                  </div>
                  <div class="dev-pass-state">
                    LightMode <b>{{ p.lightMode }}</b> · Cull <b>{{ cullName(p.cull) }}</b> · Z
                    <b>{{ zName(p.zTest, p.zWrite) }}</b> · 混合 <b>{{ blendName(p.src, p.dst) }}</b> · queue
                    <b>{{ p.queue }}</b>
                  </div>
                </div>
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
            <div v-if="!loadedInfo || !parts.length" class="dev-message">
              {{ preview ? '正在读取材质…' : '选择一只宝可梦' }}
            </div>
            <template v-else>
              <div
                v-for="part in parts"
                :key="part.index"
                class="dev-part"
                :class="{ isolated: isolation && isolation.part === part.index && isolation.slot === null }"
              >
                <div class="dev-part-head">
                  <button type="button" class="dev-part-toggle" @click="togglePart(part.index)">
                    <span class="dev-caret">{{ openParts.has(part.index) ? '▾' : '▸' }}</span>
                    <span class="dev-part-name" :title="part.name">{{ part.name }}</span>
                    <span class="dev-part-meta">
                      <span>{{ part.tris.toLocaleString() }} tris</span>
                      <span v-if="part.group >= 0" class="dev-chip">组 {{ part.group }}</span>
                      <span v-if="part.drivers.length" class="dev-chip">{{ part.drivers.length }} 驱动</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    class="dev-isolate"
                    :class="{ active: isolation && isolation.part === part.index && isolation.slot === null }"
                    :aria-pressed="!!isolation && isolation.part === part.index && isolation.slot === null"
                    :title="isolation && isolation.part === part.index && isolation.slot === null ? '显示全部' : '3D 里只看这个部位'"
                    @click="toggleIsolate(part.index)"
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
                    <button type="button" class="dev-slot-select" @click="selectMaterial(s.material)">
                      <span class="dev-dot" :style="{ backgroundColor: slotColor(s.material) }"></span>
                      <span class="dev-chip">slot {{ s.slot }}</span>
                      <span class="dev-slot-mat" :title="materialName(s.material)">{{ materialName(s.material) }}</span>
                      <span class="dev-muted">{{ s.tris.toLocaleString() }} tris</span>
                    </button>
                    <button
                      type="button"
                      class="dev-isolate dev-isolate-sm"
                      :class="{ active: isolation && isolation.part === part.index && isolation.slot === s.slot }"
                      :aria-pressed="!!isolation && isolation.part === part.index && isolation.slot === s.slot"
                      :title="isolation && isolation.part === part.index && isolation.slot === s.slot ? '显示全部' : '3D 里只看这个 submesh（slot ' + s.slot + '）'"
                      @click="toggleIsolateSlot(part.index, s.slot)"
                    >
                      ◎
                    </button>
                  </div>
                  <div v-if="part.drivers.length" class="dev-drivers">
                    <span
                      v-for="d in part.drivers"
                      :key="d.slot + '-' + d.property"
                      class="dev-chip dev-driver"
                      :title="'slot ' + d.slot + ' · propertyType ' + d.propertyType"
                      >{{ d.property }}</span
                    >
                  </div>
                </div>
              </div>
            </template>
          </template>
        </div>

        <div v-else class="dev-side-body dev-tex">
          <div class="dev-tex-scroll">
            <div v-if="textures.length" class="dev-texture-grid">
              <button
                v-for="(t, i) in textures"
                :key="i + ':' + t.name"
                type="button"
                class="dev-texture"
                :class="{ active: i === textureIndex }"
                @click="textureIndex = i"
              >
                <span class="dev-texture-img">
                  <ModelTextureThumb :texture="t" />
                </span>
                <span class="dev-texture-name" :title="t.name">{{ t.name }}</span>
                <span v-if="t.usedBy.length" class="dev-texture-use" :title="t.usedBy.join('\n')">{{ t.usedBy.length }} 处引用</span>
              </button>
            </div>
            <div v-else class="dev-message">
              {{ texturesPending ? '加载中...' : loadFailure || (preview ? '这个模型没有贴图' : '选择一只宝可梦') }}
            </div>
          </div>
          <div class="dev-uv">
            <TextureInspector :texture="shown?.texture ?? null" :edges="shown?.edges ?? null" />
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import ModelTextureThumb from '../components/ModelTextureThumb.vue'
import TextureInspector from '../components/TextureInspector.vue'
import { getPokemon } from '../data'
import type { LoadedModelInfo, ModelFloatUsage, ModelMaterialSummary, ModelTextureInfo } from '../model3d'
import type { Pokemon, PokemonModelView } from '../types'

/**
 * 开发用页面：逐个检查 3D 模型的显示。左侧是图鉴里有模型的全部条目（含没有主数据行的超极巨化），
 * 中间是与详情页相同的模型视图，右侧是检查器：按部位列出每个部位用到的材质（材质详情里有贴图、颜色、
 * 渲染状态和 ShaderProperty 驱动），另一页是贴图列表和选中贴图的 UV 窗口。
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
  const i = info.textures.indexOf(t)
  return i < 0 ? null : info.meshUvEdges(i)
})

watch([selectedTexture, selectedEdges], ([texture, edges]) => {
  if (texture) shown.value = { texture, edges }
})

// ─── 检查器：材质 / 部位 ─────────────────────────────────────────────────────

type SideTab = 'materials' | 'textures'
const sideTab = ref<SideTab>('materials')
/** 正在看哪个材质（LoadedModelInfo.materials 里的位置）；null 时是部位列表 */
const selectedMaterial = ref<number | null>(null)
/** 展开的部位 */
const openParts = ref<Set<number>>(new Set())
/** 3D 里只看哪个部位/哪个 submesh（slot 为 null 是整块部位）；null 是全部 */
const isolation = ref<{ part: number; slot: number | null } | null>(null)

const materials = computed<ModelMaterialSummary[]>(() => loadedInfo.value?.materials ?? [])
const parts = computed(() => loadedInfo.value?.parts ?? [])
const isolationLabel = computed(() => {
  const iso = isolation.value
  if (!iso) return ''
  const part = parts.value.find((x) => x.index === iso.part)
  const name = part?.name ?? '#' + iso.part
  return iso.slot === null ? name : name + ' · slot ' + iso.slot
})
const materialDetail = computed<ModelMaterialSummary | null>(() =>
  selectedMaterial.value === null ? null : (materials.value[selectedMaterial.value] ?? null),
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
  for (const m of materials.value) for (const p of m.passes) keys.add(p.shader)
  return keys.size
})

function materialName(i: number): string {
  return materials.value[i]?.name ?? '#' + i
}

/** 材质里的一张贴图按文件找载入后的那张（含尺寸与引用信息），没有就是 null */
function textureByFile(file: string | null): ModelTextureInfo | null {
  if (!file) return null
  return textures.value.find((t) => t.file === file) ?? null
}

function slotColor(i: number): string {
  const m = materials.value[i]
  if (!m) return 'transparent'
  const c = m.colors['_Color'] ?? Object.values(m.colors)[0]
  return c ? rgbaCss(c) : 'transparent'
}

function sizeText(t: ModelTextureInfo): string {
  return t.width + '×' + t.height
}

function selectMaterial(i: number): void {
  selectedMaterial.value = i
}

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
    viewerRef.value?.setIsolatedSlots(null)
    return
  }
  const part = parts.value.find((x) => x.index === iso.part)
  const keys = part
    ? iso.slot === null
      ? part.slots.map((s) => iso.part + ':' + s.slot)
      : [iso.part + ':' + iso.slot]
    : []
  viewerRef.value?.setIsolatedSlots(keys.length ? keys : null)
}

/** 3D 里只看这个部位（整块）；再点一次（或提示条上的 ×）恢复全部 */
function toggleIsolate(partIndex: number): void {
  const iso = isolation.value
  isolation.value = iso && iso.part === partIndex && iso.slot === null ? null : { part: partIndex, slot: null }
  applyIsolation()
}

/** 3D 里只看这个 submesh（一个 slot / 材质）；再点一次恢复全部 */
function toggleIsolateSlot(partIndex: number, slot: number): void {
  const iso = isolation.value
  isolation.value = iso && iso.part === partIndex && iso.slot === slot ? null : { part: partIndex, slot }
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

function rgbaCss(c: [number, number, number, number]): string {
  const to255 = (x: number) => Math.round(Math.min(Math.max(x, 0), 1) * 255)
  return 'rgba(' + to255(c[0]) + ', ' + to255(c[1]) + ', ' + to255(c[2]) + ', ' + Math.min(Math.max(c[3], 0), 1) + ')'
}

function formatFloat(v: number): string {
  if (!Number.isFinite(v)) return String(v)
  return String(Number(v.toPrecision(4)))
}

function floatUsageTitle(usage: ModelFloatUsage): string {
  if (usage === 'shader') return '着色器在用（变体 GLSL 里采样）'
  if (usage === 'state') return '只用于渲染状态（剔除 / 深度 / 混合 / 模板）'
  return '这个材质里没用到（其它着色器或其它变体遗留的属性）'
}

/** Unity 的 CullMode / CompareFunction / BlendMode，只为了看起来像人话 */
const CULL_NAMES: Record<number, string> = { 0: 'Off', 1: 'Front', 2: 'Back' }
const ZTEST_NAMES: Record<number, string> = {
  1: 'Never',
  2: 'Less',
  3: 'Equal',
  4: 'LEqual',
  5: 'Greater',
  6: 'NotEqual',
  7: 'GEqual',
  8: 'Always',
}
const BLEND_NAMES: Record<number, string> = {
  0: 'Zero',
  1: 'One',
  2: 'DstColor',
  3: 'SrcColor',
  4: '1-DstColor',
  5: 'SrcAlpha',
  6: '1-SrcColor',
  7: 'DstAlpha',
  8: '1-DstAlpha',
  10: '1-SrcAlpha',
}

function cullName(v: number): string {
  return CULL_NAMES[v] ?? String(v)
}

function zName(zTest: number, zWrite: number): string {
  return (ZTEST_NAMES[zTest] ?? String(zTest)) + (zWrite ? ' · 写' : ' · 不写')
}

function blendName(src: number, dst: number): string {
  if (src === 1 && dst === 0) return '不透明'
  return (BLEND_NAMES[src] ?? String(src)) + ' → ' + (BLEND_NAMES[dst] ?? String(dst))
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
  const i = info.textures.indexOf(current.texture)
  const edges = i < 0 ? null : info.meshUvEdges(i)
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
  // 每换一个模型都从第一张贴图看起
  textureIndex.value = info.textures.length ? 0 : -1
  // 部位默认全展开，扫一眼就知道每个部分用了什么材质
  selectedMaterial.value = null
  openParts.value = new Set(info.parts.map((p) => p.index))
  isolation.value = null
  // 视图这时已经挂好，可以跟着它的帧刷新 UV 线
  stopFrames()
  stopFrames = viewerRef.value?.onFrame(onFrame) ?? (() => {})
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

.dev-count {
  padding: 0 6px;
  border-radius: 999px;
  background: var(--bg3);
  color: var(--text2);
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
}

.dev-side-body {
  flex: 1;
  min-height: 0;
  overflow: auto;
  padding: 10px 12px 14px;
}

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

.dev-sec-h {
  margin: 10px 0 4px;
  color: var(--text2);
  font-size: 12px;
  font-weight: 700;
}

.dev-muted {
  color: var(--text2);
  font-size: 12px;
}

.dev-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.dev-chip {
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
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 2px 4px;
  border: 1px solid transparent;
  border-radius: 6px;
  background: var(--bg);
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

.dev-isolate-sm {
  width: 22px;
  height: 22px;
  margin-right: 0;
  font-size: 12px;
}

.dev-dot {
  width: 10px;
  height: 10px;
  border-radius: 3px;
  border: 1px solid oklch(1 0 0 / 0.18);
  flex: 0 0 auto;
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
  margin-top: 6px;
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

.dev-pass-state {
  margin-top: 3px;
  color: var(--text2);
  font-size: 11.5px;
  line-height: 1.5;
}

.dev-pass-state b {
  color: var(--text);
  font-weight: 600;
}

.dev-floats {
  margin-top: 10px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: var(--bg2);
}

.dev-floats > summary {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 9px;
  color: var(--text2);
  font-size: 12px;
  cursor: pointer;
}

.dev-float-list {
  padding: 0 9px 8px;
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

/* 贴图页 */
.dev-tex {
  display: flex;
  flex-direction: column;
  padding: 0;
  overflow: hidden;
}

.dev-tex-scroll {
  flex: 0 1 auto;
  min-height: 0;
  max-height: 38%;
  overflow: auto;
  padding: 10px 12px;
}

.dev-uv {
  flex: 1 1 auto;
  min-height: 220px;
  border-top: 1px solid var(--border);
}

/* 预览窗口铺满剩下的高度（组件自己按容器尺寸画） */
.dev-uv :deep(.tex-inspector) {
  height: 100%;
  border: 0;
  border-radius: 0;
}

.dev-texture-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(108px, 1fr));
  gap: 8px;
}

.dev-texture {
  display: block;
  min-width: 0;
  padding: 4px;
  border: 2px solid transparent;
  border-radius: 8px;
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
  height: clamp(56px, 8vh, 88px);
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 6px;
  background: repeating-conic-gradient(#2a3650 0% 25%, #1e293f 0% 50%) 0 0 / 16px 16px;
}

.dev-texture-name {
  display: block;
  margin-top: 4px;
  font-family: ui-monospace, Consolas, monospace;
  font-size: 11px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dev-texture-use {
  display: block;
  color: var(--text2);
  font-size: 10px;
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

  .dev-uv {
    flex: 1 1 auto;
    min-height: 260px;
  }

  .dev-tex-scroll {
    max-height: 50%;
  }
}
</style>