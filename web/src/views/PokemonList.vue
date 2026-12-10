<template>
  <div v-if="error" class="loading" style="color:var(--accent)">{{ error }}</div>
  <div v-else-if="!loaded" class="loading">加载中...</div>
  <template v-else>
    <div class="page-header">
      <div>
        <div class="page-title">宝可梦列表</div>
        <div class="page-count">共 {{ groups.length }} 个宝可梦</div>
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        <IconSelect v-model="typeFilter" :options="typeOptions" placeholder="全部属性">
          <template #icon="{ option }">
            <TypeIcon :tid="option.value" :size="20" />
          </template>
        </IconSelect>
        <DexSelect v-model="dexFilter" :options="dexList" />
        <input
          class="search-bar" style="max-width:320px"
          v-model="search" placeholder="搜索名称或编号..."
        />
      </div>
    </div>
    <div class="card-grid">
      <PokemonCard
        v-for="g in paged" :key="g.forms[0].id"
        :pokemonList="g.forms" @click="(p) => $router.push(`/pokemon/${p.id}`)"
      />
    </div>
    <Pagination v-model="page" :totalPages="totalPages" />
  </template>
</template>

<script setup lang="ts">
defineOptions({ name: 'PokemonList' })
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'
import { usePokemonList } from '../composables/usePokemonList'
import PokemonCard from '../components/PokemonCard.vue'
import DexSelect from '../components/DexSelect.vue'
import IconSelect from '../components/IconSelect.vue'
import TypeIcon from '../components/TypeIcon.vue'
import Pagination from '../components/Pagination.vue'

// 筛选、页码和滚动位置放在 composable 里：从详情页回来时原样还原，详情页也用它决定上一个 / 下一个
const {
  search, typeFilter, dexFilter, page,
  loaded, error, types, dexList, groups,
  load, rememberScroll, restoreScroll,
} = usePokemonList()

const pageSize = 60

const typeOptions = computed(() =>
  types.value.map(ty => ({ value: ty.id, label: ty.name }))
)

const totalPages = computed(() => Math.ceil(groups.value.length / pageSize))
const paged = computed(() => {
  const start = (page.value - 1) * pageSize
  return groups.value.slice(start, start + pageSize)
})

// 路由不再把列表滚到顶部，由这里还原离开前的位置
onActivated(() => {
  restoreScroll()
  // 刷新页面时也要记下位置，重新加载后回到原处；只在列表页显示期间监听，免得记下别的页面的位置
  window.addEventListener('pagehide', rememberScroll)
})
// keep-alive 停用组件时页面已经换成新内容，读不到旧的滚动位置，所以要在离开路由前记录
onBeforeRouteLeave(rememberScroll)
onDeactivated(() => window.removeEventListener('pagehide', rememberScroll))
onBeforeUnmount(() => window.removeEventListener('pagehide', rememberScroll))

onMounted(async () => {
  await load()
  await nextTick()
  restoreScroll()
})
</script>
