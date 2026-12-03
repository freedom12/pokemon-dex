<template>
  <div class="page-header">
    <div>
      <div class="page-title">宝可梦卡牌 PTCG</div>
      <div class="ptcg-breadcrumb">
        <router-link to="/ptcg" class="ptcg-crumb" :class="{ active: level === 'series' }">All Series</router-link>
        <template v-if="level === 'sets'">
          <span class="ptcg-sep">›</span>
          <span class="ptcg-crumb active">{{ currentSeriesName }}</span>
        </template>
        <template v-if="level === 'cards'">
          <template v-if="setSeriesId">
            <span class="ptcg-sep">›</span>
            <router-link :to="`/ptcg/serie/${encodeURIComponent(setSeriesId)}`" class="ptcg-crumb">{{ setSeriesName }}</router-link>
          </template>
          <span class="ptcg-sep">›</span>
          <span class="ptcg-crumb active">{{ currentSet?.name }}</span>
        </template>
      </div>
    </div>
  </div>

  <div v-if="loading" class="loading">加载中...</div>

  <template v-if="!loading && level === 'series'">
    <PtcgSerieList :series="mainSeries" @select="goToSeries" />
    <template v-if="specialSeries.length">
      <div class="ptcg-group-divider"></div>
      <PtcgSerieList :series="specialSeries" @select="goToSeries" />
    </template>
  </template>
  <PtcgSetList v-if="!loading && level === 'sets'" :sets="sets" @select="goToSet" />
  <PtcgCardGrid v-if="!loading && level === 'cards'" :cards="cards" />
</template>

<script setup lang="ts">
defineOptions({ name: 'PtcgView' })
import { ref, computed, watch } from 'vue'
import { useRouter, useRoute } from 'vue-router'
import PtcgSerieList from '../components/PtcgSerieList.vue'
import PtcgSetList from '../components/PtcgSetList.vue'
import PtcgCardGrid from '../components/PtcgCardGrid.vue'
import { fetchSeriesList, fetchSeries, fetchSet, fetchCardsBySet, type PtcgSerie, type PtcgSet, type PtcgCardBrief } from '../ptcg/api'
import { SPECIAL_SERIES_IDS } from '../constants/ptcg'

const router = useRouter()
const route = useRoute()

const pending = ref(0)
const loading = computed(() => pending.value > 0)
const seriesList = ref<PtcgSerie[]>([])
const sets = ref<PtcgSet[]>([])
const cards = ref<PtcgCardBrief[]>([])
const currentSet = ref<PtcgSet | null>(null)

const serieId = computed(() => route.params.serieId as string | undefined)
const setId = computed(() => route.params.setId as string | undefined)
const level = computed(() => {
  if (setId.value) return 'cards'
  if (serieId.value) return 'sets'
  return 'series'
})

const currentSeriesName = computed(() => {
  if (!serieId.value) return ''
  const id = decodeURIComponent(serieId.value)
  return seriesList.value.find(s => s.id === id)?.name ?? id
})

// 为 set 详情页面包屑找到所属系列
const setSeriesName = computed(() => currentSet.value?.series ?? '')
const setSeriesId = computed(() => currentSet.value?.seriesId ?? '')

// 主系列 / 特殊系列分组（特殊系列按固定顺序排列）
const mainSeries = computed(() => seriesList.value.filter(s => !SPECIAL_SERIES_IDS.includes(s.id)))
const specialSeries = computed(() =>
  SPECIAL_SERIES_IDS
    .map(id => seriesList.value.find(s => s.id === id))
    .filter((s): s is PtcgSerie => Boolean(s))
)

async function loadSeries() {
  if (seriesList.value.length) return
  pending.value++
  try {
    seriesList.value = (await fetchSeriesList()).reverse()
  } finally { pending.value-- }
}

async function loadSets(id: string) {
  pending.value++
  sets.value = []
  try {
    sets.value = (await fetchSeries(id)).reverse()
  } finally { pending.value-- }
}

async function loadCards(id: string) {
  // 如果已经加载过同一个 set，跳过
  if (currentSet.value?.id === id && cards.value.length) return
  pending.value++
  cards.value = []
  currentSet.value = null
  try {
    const [set, cardList] = await Promise.all([fetchSet(id), fetchCardsBySet(id)])
    currentSet.value = set
    cards.value = cardList
  } finally { pending.value-- }
}

function goToSeries(s: PtcgSerie) {
  router.push(`/ptcg/serie/${encodeURIComponent(s.id)}`)
}

function goToSet(s: PtcgSet) {
  router.push(`/ptcg/set/${s.id}`)
}

function loadForRoute() {
  loadSeries()
  if (setId.value) {
    loadCards(setId.value)
  } else {
    cards.value = []
    currentSet.value = null
    if (serieId.value) {
      loadSets(serieId.value)
    } else {
      sets.value = []
    }
  }
}

watch(() => route.fullPath, loadForRoute)
loadForRoute()
</script>

<style scoped>
.ptcg-breadcrumb {
  display: flex; align-items: center; gap: 4px;
  font-size: 14px; color: var(--text2); margin-top: 4px;
}
.ptcg-crumb {
  cursor: pointer; padding: 2px 6px; border-radius: 4px; transition: all .15s;
  text-decoration: none; color: var(--text2);
}
.ptcg-crumb:hover { color: var(--accent); text-decoration: none; }
.ptcg-crumb.active { color: var(--text); cursor: default; }
.ptcg-sep { color: var(--text2); font-size: 12px; }

.ptcg-group-divider {
  margin: 24px 0 16px;
  border-top: 1px solid var(--border);
  padding-top: 12px;
}
</style>
