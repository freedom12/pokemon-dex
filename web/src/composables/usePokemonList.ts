import { computed, ref, watch } from 'vue'
import {
  currentLang, getDexList, getPokemon, getTypes,
  type DexListEntry, type Pokemon, type TypeEntry,
} from '../data'

/** 图鉴列表里的一格：全国图鉴下是同一编号的全部形态，图鉴模式下只含该图鉴收录的形态 */
export interface PokemonGroup { dexNum: number; forms: Pokemon[] }

/** 离开列表时留下的状态，刷新或从详情页回来时还原 */
interface SavedListState {
  search: string
  type: string
  dex: string
  page: number
  scrollTop: number
}

const STORAGE_KEY = 'pokemon-list'

function readSavedState(): Partial<SavedListState> {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw) as Partial<SavedListState> | null
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function writeSavedState(state: SavedListState) {
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // 存储不可用时，状态只在本次会话的内存里保留
  }
}

// 列表页靠 keep-alive 保留内存里的状态；这里是跨页面共享的第二份，详情页据此决定「上一个 / 下一个」，
// 刷新页面或直接打开详情页后回到列表也靠它还原
const saved = readSavedState()

const search = ref(saved.search ?? '')
const typeFilter = ref(saved.type ?? '')
const dexFilter = ref(saved.dex ?? '')
const page = ref(saved.page ?? 1)
/** 离开列表时的滚动位置 */
let scrollTop = saved.scrollTop ?? 0

const allPokemon = ref<Pokemon[]>([])
const types = ref<TypeEntry[]>([])
const dexList = ref<DexListEntry[]>([])
const loaded = ref(false)
const error = ref('')

function persist() {
  writeSavedState({
    search: search.value,
    type: typeFilter.value,
    dex: dexFilter.value,
    page: page.value,
    scrollTop,
  })
}

watch([search, typeFilter, dexFilter], () => { page.value = 1 })
watch([search, typeFilter, dexFilter, page], persist)
// 名称换了语言，原来的搜索词不再有意义
watch(currentLang, () => {
  search.value = ''
  loaded.value = false
  error.value = ''
})

/** 列表和详情页都会用到列表数据，加载一次即可；切换语言后清空重载 */
async function load() {
  if (loaded.value) return
  const lang = currentLang.value
  try {
    const [p, t, d] = await Promise.all([getPokemon(), getTypes(), getDexList()])
    if (currentLang.value !== lang) return
    allPokemon.value = p
    types.value = t
    dexList.value = d
    loaded.value = true
  } catch {
    error.value = '数据加载失败，请刷新重试'
  }
}

/** 全国图鉴顺序：按编号分组，同一编号的形态放在同一格 */
const national = computed<PokemonGroup[]>(() => {
  const groups = new Map<number, PokemonGroup>()
  for (const p of allPokemon.value) {
    const group = groups.get(p.dexNum)
    if (group) group.forms.push(p)
    else groups.set(p.dexNum, { dexNum: p.dexNum, forms: [p] })
  }
  return [...groups.values()]
})

/** 按图鉴内的收录顺序排列，只包含图鉴收录的形态 */
function groupsInDex(dex: DexListEntry): PokemonGroup[] {
  const byId = new Map(allPokemon.value.map(p => [p.id, p]))
  const groups = new Map<number, PokemonGroup>()
  for (const id of dex.pokemonIds) {
    const p = byId.get(id)
    if (!p) continue
    const group = groups.get(p.dexNum)
    if (group) group.forms.push(p)
    else groups.set(p.dexNum, { dexNum: p.dexNum, forms: [p] })
  }
  return [...groups.values()]
}

/** 图鉴模式下的格子顺序；图鉴数据还没到或没有这个图鉴时，每个形态单独一格 */
const ordered = computed<PokemonGroup[]>(() => {
  if (!dexFilter.value) return national.value
  const dex = dexList.value.find(d => d.id === dexFilter.value)
  return dex ? groupsInDex(dex) : allPokemon.value.map(p => ({ dexNum: p.dexNum, forms: [p] }))
})

/** 列表当前显示的格子：图鉴顺序，再按搜索词和属性筛选 */
const groups = computed<PokemonGroup[]>(() => {
  const q = search.value.toLowerCase()
  return ordered.value.filter(g =>
    (!q ||
      g.forms.some(p => p.name.toLowerCase().includes(q)) ||
      String(g.dexNum).includes(q) ||
      String(g.dexNum).padStart(4, '0').includes(q)) &&
    (!typeFilter.value || g.forms.some(p => p.types.some(t => t.id === typeFilter.value)))
  )
})

/**
 * 上一个 / 下一个沿着列表当前的顺序走，同一编号的形态用详情页里的形态按钮切换。
 * 当前宝可梦不在筛选结果里（比如直接打开的链接）时，退回全国图鉴顺序。
 */
function getNeighbors(current: Pick<Pokemon, 'id'>): { prev: Pokemon | null; next: Pokemon | null } {
  const contains = (list: PokemonGroup[]) => list.some(g => g.forms.some(p => p.id === current.id))
  const list = contains(groups.value) ? groups.value : national.value
  const index = list.findIndex(g => g.forms.some(p => p.id === current.id))
  if (index < 0) return { prev: null, next: null }
  return { prev: list[index - 1]?.forms[0] ?? null, next: list[index + 1]?.forms[0] ?? null }
}

/** 离开列表时记下滚动位置 */
function rememberScroll() {
  scrollTop = window.scrollY
  persist()
}

/** 回到列表时还原滚动位置 */
function restoreScroll() {
  window.scrollTo({ top: scrollTop, left: 0, behavior: 'instant' })
}

export function usePokemonList() {
  return {
    search, typeFilter, dexFilter, page,
    loaded, error, types, dexList, groups,
    load, getNeighbors, rememberScroll, restoreScroll,
  }
}
