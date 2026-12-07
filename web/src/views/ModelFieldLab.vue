<template>
  <div class="lab">
    <div class="page-header lab-header">
      <div>
        <div class="page-title">
          模型字段核对
          <span class="lab-tag">临时页面</span>
        </div>
        <div class="lab-sub">
          核对 pokemonModel.json 中 modelHeightFix / posOffsetFix 取值特殊的模型，确认是否需要用于默认视角。
          「实测」为待机动作整段的包围盒（cm）。按命名规则推导的超极巨化条目没有主数据行，未列出。
        </div>
      </div>
    </div>

    <div v-if="error" class="loading" style="color: var(--accent)">{{ error }}</div>
    <div v-else-if="!loaded" class="loading">加载中...</div>
    <template v-else>
      <div class="lab-toolbar">
        <div class="filter-bar lab-scopes">
          <button
            v-for="s in scopes"
            :key="s.key"
            type="button"
            class="filter-btn"
            :class="{ active: scope === s.key }"
            @click="scope = s.key"
          >
            {{ s.label }}<span class="lab-count">{{ s.count }}</span>
          </button>
          <select
            v-if="scope === 'height' || scope === 'both'"
            v-model.number="threshold"
            class="lab-select"
            aria-label="身高偏差阈值"
          >
            <option v-for="t in [10, 20, 30, 50]" :key="t" :value="t">偏差 > {{ t }}%</option>
          </select>
        </div>
        <div class="lab-tools">
          <span class="lab-hint">↑ / ↓ 切换，点击表头排序</span>
          <input v-model="query" class="lab-search" type="search" placeholder="搜索名称 / 图鉴号 / 模型名" />
        </div>
      </div>

      <div class="lab-body">
        <div ref="tableRef" class="lab-table-wrap">
          <table class="data-table lab-table">
            <thead>
              <tr>
                <th class="sortable" :class="sortClass('dex')" @click="setSort('dex')">No.</th>
                <th>名称</th>
                <th>模型</th>
                <th class="sortable" :class="sortClass('height')" title="modelHeightFix（cm）" @click="setSort('height')">
                  fix 身高
                </th>
                <th class="sortable" :class="sortClass('measured')" title="待机动作整段包围盒的高度（cm）" @click="setSort('measured')">
                  实测身高
                </th>
                <th class="sortable" :class="sortClass('deviation')" title="实测身高相对 modelHeightFix 的偏差" @click="setSort('deviation')">
                  偏差
                </th>
                <th class="sortable" :class="sortClass('offsetY')" title="posOffsetFix，默认 [0, 10, 0]" @click="setSort('offsetY')">
                  posOffsetFix
                </th>
                <th class="sortable" :class="sortClass('feet')" title="待机动作整段包围盒的最低点（cm，相对模型原点）" @click="setSort('feet')">
                  实测离地
                </th>
              </tr>
            </thead>
            <tbody>
              <tr
                v-for="r in visibleRows"
                :key="r.id"
                :data-row="r.id"
                :class="{ active: r.id === selectedId }"
                @click="select(r.id)"
              >
                <td class="lab-dim">{{ dexLabel(r) }}</td>
                <td>
                  <span class="lab-name">{{ r.name }}</span>
                  <span v-if="r.form" class="lab-form">{{ r.form }}</span>
                  <span v-if="r.variants.length > 1" class="lab-female" title="雌性模型的字段不同">♀</span>
                </td>
                <td class="lab-mono lab-dim">{{ r.variants[0].model }}</td>
                <td class="lab-num">{{ r.variants[0].v[0] }}</td>
                <td class="lab-num">{{ measuredHeight(r) ?? '—' }}</td>
                <td class="lab-num" :class="deviationClass(r)">{{ deviationLabel(r) }}</td>
                <td :class="{ 'lab-off': !isDefaultOffset(r.variants[0].v) }">
                  {{ offsetLabel(r.variants[0].v) }}
                </td>
                <td class="lab-num">{{ feetOf(r) ?? '—' }}</td>
              </tr>
            </tbody>
          </table>
          <div v-if="!visibleRows.length" class="lab-empty">没有符合条件的条目</div>
        </div>

        <aside class="lab-side">
          <template v-if="selected && activeVariant">
            <div class="lab-side-head">
              <div>
                <div class="lab-side-name">
                  {{ selected.name }}<span v-if="selected.form" class="lab-form"> ({{ selected.form }})</span>
                </div>
                <div class="lab-side-meta">
                  #{{ dexLabel(selected) }} · {{ selected.id }} ·
                  <RouterLink :to="`/pokemon/${selected.id}`" target="_blank">详情页</RouterLink>
                </div>
              </div>
              <div v-if="selected.variants.length > 1" class="lab-gender">
                <button
                  v-for="va in selected.variants"
                  :key="va.gender"
                  type="button"
                  class="lab-gender-btn"
                  :class="{ active: va.gender === gender }"
                  @click="gender = va.gender"
                >
                  {{ va.gender === 'male' ? '♂' : '♀' }}
                </button>
              </div>
            </div>

            <!-- 字段核对用的是正面平视 + 网格，方便对照高度和离地情况 -->
            <div class="lab-preview">
              <PokemonModelViewer
                :model-name="preview?.model ?? ''"
                :model-view="preview?.view ?? null"
                initial-show-grid
                front-view
              />
            </div>
            <div class="lab-model">模型 <code>{{ activeVariant.model }}</code></div>

            <dl class="lab-kv">
              <template v-for="[k, val] in fieldRows" :key="k">
                <dt>{{ k }}</dt>
                <dd>{{ val }}</dd>
              </template>
            </dl>

            <template v-if="activeVariant.geo">
              <div class="lab-section">实测（待机动作整段包围盒）</div>
              <dl class="lab-kv">
                <template v-for="[k, val] in measuredRows" :key="k">
                  <dt>{{ k }}</dt>
                  <dd>{{ val }}</dd>
                </template>
              </dl>

              <svg v-if="chart" class="lab-chart" viewBox="0 0 360 230" role="img" aria-label="字段与实测高度示意图">
                <g v-for="t in chart.ticks" :key="t">
                  <line class="lab-chart-grid" :x1="chart.axisX" :x2="chart.plotRight" :y1="chart.y(t)" :y2="chart.y(t)" />
                  <text class="lab-chart-tick" :x="chart.axisX - 6" :y="chart.y(t)" text-anchor="end" dominant-baseline="middle">
                    {{ t }}
                  </text>
                </g>
                <!-- 模型原点所在的地面 -->
                <line class="lab-chart-ground" :x1="chart.axisX" :x2="chart.plotRight" :y1="chart.y(0)" :y2="chart.y(0)" />
                <!-- 实测包围盒 -->
                <rect
                  class="lab-chart-box"
                  :x="chart.boxX"
                  :y="chart.y(chart.maxY)"
                  :width="chart.boxW"
                  :height="Math.max(chart.y(chart.minY) - chart.y(chart.maxY), 2)"
                  rx="6"
                />
                <!-- modelHeightFix：自原点起算的高度 -->
                <line class="lab-chart-h" :x1="chart.axisX" :x2="chart.plotRight" :y1="chart.y(chart.h)" :y2="chart.y(chart.h)" />
                <!-- viewCenterYFix：注视点 -->
                <path
                  class="lab-chart-cy"
                  :d="`M${chart.axisX + 2},${chart.y(chart.centerY) - 4} L${chart.axisX + 9},${chart.y(chart.centerY)} L${chart.axisX + 2},${chart.y(chart.centerY) + 4} Z`"
                />
                <!-- posOffsetFix：自原点起算的位移 -->
                <template v-if="chart.offY !== 0">
                  <line class="lab-chart-off" :x1="chart.arrowX" :x2="chart.arrowX" :y1="chart.y(0)" :y2="chart.shaftEnd" />
                  <path
                    class="lab-chart-off"
                    :d="`M${chart.arrowX - 4},${chart.arrowTip - chart.arrowWing} L${chart.arrowX},${chart.arrowTip} L${chart.arrowX + 4},${chart.arrowTip - chart.arrowWing}`"
                  />
                </template>
                <circle v-else class="lab-chart-off" :cx="chart.arrowX" :cy="chart.y(0)" r="3" />
                <line
                  v-for="l in chart.labels"
                  :key="l.name"
                  class="lab-chart-lead"
                  :class="l.cls"
                  :x1="chart.plotRight"
                  :x2="chart.plotRight + 5"
                  :y1="l.trueY"
                  :y2="l.at"
                />
                <text
                  v-for="l in chart.labels"
                  :key="l.name"
                  class="lab-chart-label"
                  :class="l.cls"
                  :x="chart.plotRight + 8"
                  :y="l.at"
                  dominant-baseline="middle"
                >
                  {{ l.name }}
                </text>
              </svg>
              <div class="lab-chart-note">示意图：蓝色块为实测范围，虚线为 modelHeightFix，▲ 为注视点 viewCenterYFix，箭头为 posOffsetFix 的 Y 分量。</div>
            </template>
          </template>
          <div v-else class="lab-side-empty">点击左侧任意一行查看模型</div>
        </aside>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { getPokemon } from '../data'
import type { PokemonModelView } from '../types'

/**
 * 临时页面：浏览 pokemonModel.json 中 modelHeightFix / posOffsetFix 取值特殊的模型，
 * 用来确认这两个字段是否需要参与默认视角。确认后可整体删除：
 * 本文件、router.ts 里的 /lab/model-fields 路由、public/data/_dev/。
 */

const PokemonModelViewer = defineAsyncComponent(() => import('../components/PokemonModelViewer.vue'))

/** pokemonModel.json 的一行字段：[身高, 偏移X, 偏移Y, 偏移Z, 注视点, scale1, scaleHome, scaleBank, scaleView, scaleTrade, trd比例, 俯仰下限, 俯仰上限] */
type ModelFields = number[]

/** 实测几何（cm）：[最低点, 最高点, 宽, 高, 深, 中心X, 中心Z, 首帧最低点, 首帧最高点, 首帧中心] */
type Geometry = number[]

type FieldMap = Record<string, { m: string; v: ModelFields; f?: string; fv?: ModelFields }>
type GeometryMap = Record<string, Geometry>

interface LabVariant {
  gender: 'male' | 'female'
  model: string
  v: ModelFields
  geo: Geometry | null
  view: PokemonModelView | null
}

interface LabRow {
  id: string
  dexNum: number
  formNo: number
  name: string
  form: string
  dexHeight: string
  /** 同一个模型被其它图鉴条目引用，且这两个字段的取值不同 */
  shared: boolean
  variants: LabVariant[]
}

type ScopeKey = 'all' | 'offset' | 'height' | 'both' | 'shared'
type SortKey = 'dex' | 'height' | 'measured' | 'deviation' | 'offsetY' | 'feet'

const DEFAULT_OFFSET_Y = 10

const loaded = ref(false)
const error = ref('')
const rows = ref<LabRow[]>([])
const rowById = new Map<string, LabRow>()

const scope = ref<ScopeKey>('offset')
const threshold = ref(30)
const query = ref('')
const sortKey = ref<SortKey>('dex')
const sortDir = ref<1 | -1>(1)
const selectedId = ref<string | null>(null)
const gender = ref<'male' | 'female'>('male')
const tableRef = ref<HTMLElement | null>(null)

const heightOf = (r: LabRow): number => r.variants[0].v[0]
const feetOf = (r: LabRow): number | null => r.variants[0].geo?.[0] ?? null
const measuredHeight = (r: LabRow): number | null => r.variants[0].geo?.[3] ?? null
const isDefaultOffset = (v: ModelFields): boolean => v[1] === 0 && v[2] === DEFAULT_OFFSET_Y && v[3] === 0

function formatDeviation(d: number | null): string {
  return d === null ? '—' : `${d >= 0 ? '+' : ''}${Math.round(d * 100)}%`
}

/** 实测身高相对 modelHeightFix 的偏差，没有实测数据时为 null */
function deviationOfVariant(va: LabVariant): number | null {
  const measured = va.geo?.[3]
  const height = va.v[0]
  return measured !== undefined && height > 0 ? measured / height - 1 : null
}

const deviationOf = (r: LabRow): number | null => deviationOfVariant(r.variants[0])

function deviationLabel(r: LabRow): string {
  return formatDeviation(deviationOf(r))
}

function deviationClass(r: LabRow): Record<string, boolean> {
  const d = deviationOf(r)
  return { 'lab-warn': d !== null && Math.abs(d) >= 0.5, 'lab-dim': d !== null && Math.abs(d) < threshold.value / 100 }
}

function offsetLabel(v: ModelFields): string {
  return isDefaultOffset(v) ? `[0, ${v[2]}, 0]` : v[1] === 0 && v[3] === 0 ? `Y ${v[2]}` : `[${v[1]}, ${v[2]}, ${v[3]}]`
}

function dexLabel(r: LabRow): string {
  return `${String(r.dexNum).padStart(4, '0')}${r.formNo ? `-${r.formNo}` : ''}`
}

/** 这两个字段（连同注视点）是否不同 */
function differsForReview(a: ModelFields, b: ModelFields): boolean {
  return a.slice(0, 5).some((x, i) => x !== b[i])
}

async function loadDev<T>(name: string): Promise<T> {
  const res = await fetch(`${import.meta.env.BASE_URL}data/_dev/${name}`)
  if (!res.ok) throw new Error(`Failed to load ${name}: ${res.status}`)
  return res.json() as Promise<T>
}

async function load() {
  const [list, fields, geometry] = await Promise.all([
    getPokemon(),
    loadDev<FieldMap>('modelFields.json'),
    loadDev<GeometryMap>('modelGeometry.json'),
  ])
  const toVariant = (gender: 'male' | 'female', model: string, v: ModelFields, view: PokemonModelView | null): LabVariant => ({
    gender,
    model,
    v,
    geo: geometry[model] ?? null,
    view,
  })
  const loadedRows: LabRow[] = list
    .filter((p) => fields[p.id])
    .sort((a, b) => a.dexNum - b.dexNum || a.formNo - b.formNo)
    .map((p) => {
      const e = fields[p.id]
      const variants = [toVariant('male', e.m, e.v, p.modelView)]
      if (e.f && e.fv && differsForReview(e.fv, e.v)) variants.push(toVariant('female', e.f, e.fv, p.modelViewFemale))
      return {
        id: p.id,
        dexNum: p.dexNum,
        formNo: p.formNo,
        name: p.name,
        form: p.form,
        dexHeight: p.height,
        shared: false,
        variants,
      }
    })
  // 同一个模型被多条目引用且字段不同
  const byModel = new Map<string, LabRow[]>()
  for (const r of loadedRows) byModel.set(r.variants[0].model, [...(byModel.get(r.variants[0].model) ?? []), r])
  for (const group of byModel.values()) {
    const differs = group.length > 1 && group.some((r) => differsForReview(r.variants[0].v, group[0].variants[0].v))
    if (differs) for (const r of group) r.shared = true
  }
  for (const r of loadedRows) rowById.set(r.id, r)
  rows.value = loadedRows
}

// ─── 筛选与排序 ─────────────────────────────────────────────────────────────

const isOffsetSpecial = (r: LabRow): boolean => !isDefaultOffset(r.variants[0].v)
const isHeightSpecial = (r: LabRow): boolean => {
  const d = deviationOf(r)
  return d !== null && Math.abs(d) > threshold.value / 100
}

const scopes = computed(() => {
  const count = (test: (r: LabRow) => boolean) => rows.value.reduce((n, r) => n + (test(r) ? 1 : 0), 0)
  return [
    { key: 'all' as ScopeKey, label: '全部', count: count(() => true) },
    { key: 'offset' as ScopeKey, label: 'posOffsetFix 非默认', count: count(isOffsetSpecial) },
    { key: 'height' as ScopeKey, label: '实测身高偏差大', count: count(isHeightSpecial) },
    { key: 'both' as ScopeKey, label: '两者皆是', count: count((r) => isOffsetSpecial(r) && isHeightSpecial(r)) },
    { key: 'shared' as ScopeKey, label: '同模型字段不一致', count: count((r) => r.shared) },
  ]
})

const sortValueOf: Record<SortKey, (r: LabRow) => number> = {
  dex: (r) => r.dexNum * 100 + r.formNo,
  height: heightOf,
  measured: (r) => measuredHeight(r) ?? Number.NEGATIVE_INFINITY,
  deviation: (r) => Math.abs(deviationOf(r) ?? Number.NaN) || Number.NEGATIVE_INFINITY,
  offsetY: (r) => r.variants[0].v[2],
  feet: (r) => feetOf(r) ?? Number.NEGATIVE_INFINITY,
}

const visibleRows = computed(() => {
  const q = query.value.trim().toLowerCase()
  const list = rows.value.filter((r) => {
    if (scope.value === 'offset' && !isOffsetSpecial(r)) return false
    if (scope.value === 'height' && !isHeightSpecial(r)) return false
    if (scope.value === 'both' && !(isOffsetSpecial(r) && isHeightSpecial(r))) return false
    if (scope.value === 'shared' && !r.shared) return false
    if (!q) return true
    return (
      r.name.toLowerCase().includes(q) ||
      r.form.toLowerCase().includes(q) ||
      r.variants[0].model.toLowerCase().includes(q) ||
      String(r.dexNum) === q ||
      dexLabel(r) === q
    )
  })
  const valueOf = sortValueOf[sortKey.value]
  const byDex = sortValueOf.dex
  const dir = sortDir.value
  return list.sort((a, b) => (valueOf(a) - valueOf(b) || byDex(a) - byDex(b)) * dir)
})

function setSort(key: SortKey) {
  if (sortKey.value === key) sortDir.value = sortDir.value === 1 ? -1 : 1
  else {
    sortKey.value = key
    sortDir.value = 1
  }
}

function sortClass(key: SortKey): Record<string, boolean> {
  return { asc: sortKey.value === key && sortDir.value === 1, desc: sortKey.value === key && sortDir.value === -1 }
}

// ─── 选中条目与预览 ─────────────────────────────────────────────────────────

const selected = computed(() => (selectedId.value ? (rowById.get(selectedId.value) ?? null) : null))
const activeVariant = computed(() => selected.value?.variants.find((va) => va.gender === gender.value) ?? selected.value?.variants[0] ?? null)

function select(id: string) {
  if (selectedId.value === id) return
  selectedId.value = id
  gender.value = 'male'
  nextTick(() => {
    tableRef.value?.querySelector(`[data-row="${id}"]`)?.scrollIntoView({ block: 'nearest' })
  })
}

// 连续按键时不要每个模型都下载一遍，稍等一下再加载 3D 预览
const previewKey = ref('')
let previewTimer: number | undefined
watch(
  () => (activeVariant.value ? `${selectedId.value}:${activeVariant.value.model}` : ''),
  (key) => {
    window.clearTimeout(previewTimer)
    previewTimer = window.setTimeout(() => {
      previewKey.value = key
    }, 150)
  },
)
const preview = computed(() => {
  const [id, model] = previewKey.value.split(':')
  return rowById.get(id ?? '')?.variants.find((va) => va.model === model) ?? null
})

function onKey(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null
  if (target && ['INPUT', 'SELECT', 'TEXTAREA'].includes(target.tagName)) return
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
  e.preventDefault()
  const list = visibleRows.value
  if (!list.length) return
  const index = list.findIndex((r) => r.id === selectedId.value)
  const next = index < 0 ? 0 : Math.min(Math.max(index + (e.key === 'ArrowDown' ? 1 : -1), 0), list.length - 1)
  select(list[next].id)
}

const fieldRows = computed(() => {
  const va = activeVariant.value
  const r = selected.value
  if (!va || !r) return []
  const v = va.v
  return [
    ['modelHeightFix', `${v[0]} cm`],
    ['图鉴身高', r.dexHeight || '—'],
    ['posOffsetFix', `[${v[1]}, ${v[2]}, ${v[3]}]`],
    ['viewCenterYFix', String(v[4])],
    ['viewAngleMin / Max', `${v[11]} / ${v[12]}`],
    ['scale1 / Home / Bank', `${v[5]} / ${v[6]} / ${v[7]}`],
    ['scaleView / Trade', `${v[8]} / ${v[9]}`],
    ['trdDemoPosRatioFix', String(v[10])],
  ]
})

const measuredRows = computed(() => {
  const va = activeVariant.value
  if (!va?.geo) return []
  const g = va.geo
  return [
    ['最低点 ~ 最高点', `${g[0]} ~ ${g[1]} cm`],
    ['包围盒 高 / 宽 / 深', `${g[3]} / ${g[2]} / ${g[4]} cm`],
    ['相对 modelHeightFix', formatDeviation(deviationOfVariant(va))],
    ['包围盒中心 Y', `${Math.round((g[0] + g[1]) / 2)} cm`],
    ['待机首帧 最低 ~ 最高', `${g[7]} ~ ${g[8]} cm`],
    ['叠加 posOffsetFix 后最低点', `${g[0] + va.v[2]} cm`],
  ]
})

// 侧视示意图：把字段值和实测范围画在同一根以模型原点为零的高度轴上
interface ChartLabel {
  name: string
  cls: string
  at: number
  trueY: number
}

const chart = computed(() => {
  const va = activeVariant.value
  if (!va?.geo) return null
  const [minY, maxY] = va.geo
  const [h, , offY, , centerY] = va.v
  const H = 230
  const pad = 14
  const axisX = 52
  const plotRight = 252
  const boxX = axisX + 16
  const boxW = plotRight - boxX - 40
  const lo = Math.min(0, minY, offY)
  const hi = Math.max(maxY, h, centerY)
  const span = Math.max(hi - lo, 20)
  const y = (cm: number) => pad + ((hi - cm) / span) * (H - 2 * pad)
  const step = [1, 2, 5, 10, 20, 25, 50, 100, 200, 250, 500, 1000, 2000, 5000].find((s) => span / s <= 5) ?? 10000
  const ticks: number[] = []
  for (let t = Math.ceil(lo / step) * step; t <= hi; t += step) ticks.push(t)

  // 右侧标签：数值接近时上下错开，引线指向真实高度
  const gap = 13
  const labels: ChartLabel[] = [
    { name: 'modelHeightFix', cls: 'h', at: y(h), trueY: y(h) },
    { name: 'viewCenterYFix', cls: 'cy', at: y(centerY), trueY: y(centerY) },
    { name: 'posOffsetFix', cls: 'off', at: y(offY), trueY: y(offY) },
  ].sort((a, b) => a.at - b.at)
  for (let i = 1; i < labels.length; i++) labels[i].at = Math.max(labels[i].at, labels[i - 1].at + gap)
  let limit = H - pad
  for (let i = labels.length - 1; i >= 0; i--) {
    labels[i].at = Math.min(labels[i].at, limit)
    limit = labels[i].at - gap
  }

  // 位移箭头：从原点指向偏移后的位置，箭头留在目标一端
  const startY = y(0)
  const endY = y(offY)
  const dir = Math.sign(endY - startY)
  return {
    axisX,
    plotRight,
    y,
    ticks,
    minY,
    maxY,
    h,
    offY,
    centerY,
    boxX,
    boxW,
    arrowX: plotRight - 18,
    shaftEnd: endY - dir * 6,
    arrowTip: endY,
    arrowWing: dir * 6,
    labels,
  }
})

onMounted(async () => {
  try {
    await load()
    loaded.value = true
    if (visibleRows.value.length) selectedId.value = visibleRows.value[0].id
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
/* 临时页面需要更宽的工作区，脱离 .container 的 1240px 限制 */
:global(.container:has(.lab)) {
  max-width: 1800px;
}

/* 高度铺满导航栏以下的视口，表格与预览面板各自滚动，页面本身不滚动 */
.lab {
  --lab-nav-h: 60px;
  display: flex;
  flex-direction: column;
  height: calc(100vh - var(--lab-nav-h));
  margin-bottom: -36px; /* 抵消 .container 的底部内边距 */
}

.lab-tag {
  display: inline-block;
  vertical-align: middle;
  margin-left: 10px;
  padding: 2px 10px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--accent-warm);
  color: var(--accent-warm);
  font-size: 12px;
  font-weight: 700;
  letter-spacing: 0;
}

.lab-sub {
  margin-top: 4px;
  font-size: 13px;
  color: var(--text2);
}

.lab-toolbar {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px 16px;
}

.lab-scopes {
  margin: 0;
}

.lab-count {
  margin-left: 6px;
  opacity: 0.7;
  font-weight: 600;
}

.lab-tools {
  display: flex;
  align-items: center;
  gap: 12px;
}

.lab-hint {
  font-size: 12px;
  color: var(--text2);
}

.lab-search,
.lab-select {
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

.lab-search {
  width: 250px;
}

.lab-search:focus,
.lab-select:focus {
  border-color: var(--accent);
}

.lab-body {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 400px;
  grid-template-rows: minmax(0, 1fr);
  gap: 16px;
  margin-top: 4px;
  min-height: 0;
}

.lab-table-wrap {
  min-height: 0;
  overflow: auto;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.lab-table {
  font-size: 12.5px;
}

.lab-table th,
.lab-table td {
  padding: 6px 10px;
  white-space: nowrap;
}

.lab-table th {
  cursor: pointer;
  user-select: none;
}

.lab-table th.sortable::after {
  content: '↕';
  margin-left: 4px;
  opacity: 0.35;
}

.lab-table th.asc::after {
  content: '▲';
  opacity: 1;
}

.lab-table th.desc::after {
  content: '▼';
  opacity: 1;
}

.lab-table tbody tr {
  cursor: pointer;
}

.lab-table tbody tr.active td {
  background: rgba(var(--accent-rgb), 0.16);
}

.lab-num {
  text-align: right;
  font-variant-numeric: tabular-nums;
}

.lab-dim {
  color: var(--text2);
}

.lab-mono {
  font-family: ui-monospace, Consolas, monospace;
  font-size: 12px;
}

.lab-form {
  margin-left: 6px;
  color: var(--text2);
  font-size: 12px;
}

.lab-female {
  margin-left: 4px;
  color: var(--accent-purple);
  font-weight: 700;
}

/* 非默认偏移 */
.lab-off {
  color: var(--accent-warm);
  font-weight: 700;
}

.lab-warn {
  color: var(--accent-cool);
}

.lab-empty {
  padding: 40px;
  text-align: center;
  color: var(--text2);
}

.lab-side {
  min-height: 0;
  overflow-y: auto;
  padding: 12px;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.lab-side-empty {
  padding: 60px 20px;
  text-align: center;
  color: var(--text2);
  font-size: 13px;
}

.lab-side-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 2px 2px 10px;
}

.lab-side-name {
  font-size: 16px;
  font-weight: 700;
}

.lab-side-meta {
  font-size: 12px;
  color: var(--text2);
}

.lab-gender {
  display: flex;
  gap: 6px;
}

.lab-gender-btn {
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

.lab-gender-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.lab-gender-btn.active {
  background: rgba(var(--accent-rgb), 0.25);
  border-color: var(--accent);
  color: var(--accent);
}

.lab-preview {
  aspect-ratio: 1 / 1;
}

.lab-model {
  margin: 8px 2px 10px;
  font-size: 12px;
  color: var(--text2);
}

.lab-model code {
  color: var(--text);
  font-family: ui-monospace, Consolas, monospace;
}

.lab-section {
  margin: 12px 2px 4px;
  font-size: 12px;
  font-weight: 700;
  color: var(--text2);
}

.lab-kv {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 3px 14px;
  font-size: 12.5px;
}

.lab-kv dt {
  color: var(--text2);
}

.lab-kv dd {
  font-variant-numeric: tabular-nums;
}

.lab-chart {
  display: block;
  width: 100%;
  margin-top: 8px;
  font-size: 10px;
}

.lab-chart-grid {
  stroke: var(--border);
  stroke-width: 1;
}

.lab-chart-tick {
  fill: var(--text2);
  font-size: 10px;
}

.lab-chart-ground {
  stroke: var(--text2);
  stroke-width: 1.5;
}

.lab-chart-box {
  fill: rgba(var(--accent-rgb), 0.16);
  stroke: var(--accent);
  stroke-width: 1;
}

.lab-chart-h {
  stroke: var(--accent-warm);
  stroke-width: 1.5;
  stroke-dasharray: 5 4;
}

.lab-chart-cy {
  fill: var(--accent-lime);
}

.lab-chart-off {
  stroke: var(--accent-purple);
  stroke-width: 1.5;
  fill: none;
}

.lab-chart-lead {
  stroke-width: 1;
  opacity: 0.6;
}

.lab-chart-label {
  font-size: 10px;
  font-weight: 600;
}

.lab-chart-lead.h,
.lab-chart-label.h {
  stroke: var(--accent-warm);
  fill: var(--accent-warm);
}

.lab-chart-lead.cy,
.lab-chart-label.cy {
  stroke: var(--accent-lime);
  fill: var(--accent-lime);
}

.lab-chart-lead.off,
.lab-chart-label.off {
  stroke: var(--accent-purple);
  fill: var(--accent-purple);
}

.lab-chart-note {
  margin-top: 4px;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text2);
}

/* 窄屏放不下两栏时上下堆叠，恢复自然滚动 */
@media (max-width: 1100px) {
  .lab {
    height: auto;
    margin-bottom: 0;
  }

  .lab-body {
    grid-template-columns: minmax(0, 1fr);
    grid-template-rows: auto;
  }

  .lab-table-wrap {
    max-height: 60vh;
  }
}
</style>
