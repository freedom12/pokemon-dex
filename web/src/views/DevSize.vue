<template>
  <div class="size">
    <div class="page-header">
      <div>
        <div class="page-title">体型对比</div>
      </div>
      <div class="size-tools">
        <div class="size-jump">
          <input
            v-model="query"
            class="search-bar"
            placeholder="跳转到名称 / 图鉴号"
            aria-label="跳转到某一只宝可梦"
            role="combobox"
            :aria-expanded="showHits"
            aria-controls="size-hits"
            :aria-activedescendant="showHits ? `size-hit-${hits[active]}` : undefined"
            autocomplete="off"
            @focus="searching = true"
            @blur="searching = false"
            @input="onQuery"
            @keydown="onQueryKey"
          />
          <ul v-if="showHits" id="size-hits" ref="hitsRef" class="size-hits" role="listbox">
            <li
              v-for="(hit, i) in hits"
              :id="`size-hit-${hit}`"
              :key="hit"
              class="size-hit"
              :class="{ active: i === active }"
              role="option"
              :aria-selected="i === active"
              @mousedown.prevent
              @mousemove="active = i"
              @click="choose(hit)"
            >
              <span class="size-hit-dex">{{ dexLabel(rows[hit].p) }}</span>
              <span class="size-hit-name">
                {{ hitLabels[i].name
                }}<span
                  v-if="hitLabels[i].gender"
                  class="size-hit-gender"
                  :class="hitLabels[i].gender === '♀' ? 'size-hit-female' : 'size-hit-male'"
                  >{{ hitLabels[i].gender }}</span
                ><span v-if="hitLabels[i].form" class="size-hit-form">{{ hitLabels[i].form }}</span>
              </span>
              <span class="size-hit-model">{{ rows[hit].female ? rows[hit].p.modelFemale : rows[hit].p.model }}</span>
            </li>
          </ul>
        </div>
      </div>
    </div>

    <div v-if="error" class="size-message size-error">{{ error }}</div>
    <div v-else-if="!loaded" class="size-message">加载中...</div>
    <template v-else>
      <div class="size-stage">
        <PokemonLineup
          ref="lineupRef"
          :entries="entries"
          :playing="playing"
          :speed="speed"
          :manual="EXPORT"
          :enhanced="enhanced"
          @progress="onProgress"
          @roar="onRoar"
        />
      </div>

      <div class="size-controls">
        <button type="button" class="size-btn" title="起点" @click="seekStart">⏮</button>
        <button type="button" class="size-btn" title="上一只 (←)" @click="lineupRef?.step(-1)">‹</button>
        <button
          type="button"
          class="size-btn size-play"
          :title="playing ? '暂停 (空格)' : '播放 (空格)'"
          @click="togglePlay"
        >
          {{ playing ? '❚❚' : '▶' }}
        </button>
        <button type="button" class="size-btn" title="下一只 (→)" @click="lineupRef?.step(1)">›</button>
        <button type="button" class="size-btn" title="终点" @click="seekEnd">⏭</button>

        <input
          class="size-progress"
          type="range"
          min="0"
          :max="rows.length - 1"
          step="1"
          :value="shownIndex"
          aria-label="进度"
          @input="onScrub"
          @change="onScrubEnd"
        />
        <span class="size-count">{{ shownIndex + 1 }} / {{ rows.length }}</span>

        <label class="size-speed" title="镜头沿着队伍移动的快慢">
          速度
          <select v-model.number="speed" class="size-speed-select">
            <option v-for="s in SPEEDS" :key="s" :value="s">{{ s }}×</option>
          </select>
        </label>

        <button
          type="button"
          class="size-btn size-enhanced"
          :class="{ active: soundOn }"
          :aria-pressed="soundOn"
          :title="soundOn ? '动画播放时播放叫声：开' : '动画播放时播放叫声：关'"
          @click="toggleSound"
        >
          叫声
        </button>
        <button
          type="button"
          class="size-btn size-enhanced"
          :class="{ active: enhanced }"
          :title="enhanced ? '增强渲染：开（阴影、高光、环境反射、遮蔽）' : '增强渲染：关'"
          @click="toggleEnhanced"
        >
          增强
        </button>
        <span class="size-fps" :title="'画面的帧率'">{{ fps }} fps</span>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { getModelBounds, getPokemon } from '../data'
import { decodeBounds, type LineupEntry, type LineupProgress } from '../model3d'
import { labelText } from '../model3d/lineup/floorLabel'
import type { Pokemon } from '../types'

/**
 * 开发用页面：宝可梦按真实大小排成一排，镜头从左往右检阅过去，每只到画面正中时吼叫一声。画面、加载和
 * 运镜都在 PokemonLineup 和 model3d/lineup 里，这里是队伍的数据和播放控制。
 */

const PokemonLineup = defineAsyncComponent(() => import('../components/PokemonLineup.vue'))

const SPEEDS = [0.5, 1, 1.5, 2, 3, 4]
/** 导出视频：整页只剩画面，由外面的脚本一帧一帧推（见 scripts/render-size-video.ts） */
const EXPORT = new URLSearchParams(location.search).has('export')
/** 图鉴号在这之后有独立雌性模型的，雌性也排进队伍 */
const FEMALE_AFTER = 493
/** 无极巨化的无极汰那没有自己的模型，用的还是普通形态那一个：不排进队伍 */
const NO_OWN_MODEL = new Set(['DI0890001'])
/** 下拉里最多列这么多条，要后面的就输入得更具体 */
const MAX_HITS = 100

/** 队伍里的一行：图鉴里的一只，或者它的雌性；有独立雌性模型时，默认行同时是雄性那一行 */
interface Row {
  p: Pokemon
  female: boolean
  male: boolean
}

const loaded = ref(false)
const error = ref('')
const rows = shallowRef<Row[]>([])
/** 传给画面的队伍 */
const entries = shallowRef<LineupEntry[]>([])

const query = ref('')
/** 搜索框有没有焦点；选过一条或者按了 Esc 之后，改了输入才再展开 */
const searching = ref(false)
const dismissed = ref(false)
const active = ref(0)
const hitsRef = ref<HTMLElement | null>(null)
const playing = ref(true)
/** 动画的吼叫动作播放时同步放叫声；默认关，不记忆到下次打开 */
const soundOn = ref(false)
const speed = ref(1)
/** 增强渲染：阴影、高光、环境反射、遮蔽。开着时顺手量一下帧率，看能否跑得动 */
const enhanced = ref(new URLSearchParams(location.search).has('enhanced'))
/** 画面的帧率，每半秒更新一次 */
const fps = ref(0)
const progress = shallowRef<LineupProgress>({ index: 0, ended: false })
/** 拖动进度条时先只移动滑块，松手才跳过去 */
const scrubIndex = ref<number | null>(null)
const lineupRef = ref<InstanceType<typeof PokemonLineup> | null>(null)

function dexLabel(p: Pokemon): string {
  return `#${String(p.dexNum).padStart(4, '0')}${p.formNo ? `-${p.formNo}` : ''}`
}

const shownIndex = computed(() =>
  Math.min(Math.max(scrubIndex.value ?? progress.value.index, 0), rows.value.length - 1),
)

/** 名称、形态里带着输入的字，或者图鉴号正好是它（25 / 025 / 25-1 都行） */
function matches(row: Row, text: string): boolean {
  const dex = `${row.p.dexNum}${row.p.formNo ? `-${row.p.formNo}` : ''}`
  return (
    row.p.name.toLowerCase().includes(text) ||
    row.p.form.toLowerCase().includes(text) ||
    dex === text.replace(/^#/, '').replace(/^0+/, '')
  )
}

/** 对得上的那几只在队伍里的序号，按队伍的先后 */
const hits = computed(() => {
  const text = query.value.trim().toLowerCase()
  if (!text) return []
  const found: number[] = []
  rows.value.forEach((row, index) => {
    if (matches(row, text)) found.push(index)
  })
  return found.slice(0, MAX_HITS)
})
const showHits = computed(() => searching.value && !dismissed.value && hits.value.length > 0)
/** 候选那一行的名牌文字：名字、♂/♀、形态名都照地上名牌的写法 */
const hitLabels = computed(() => hits.value.map((index) => labelText(entries.value[index])))

function onQuery() {
  dismissed.value = false
  active.value = 0
  if (hitsRef.value) hitsRef.value.scrollTop = 0
}

/** 上下键换选中的那一条，回车跳过去，Esc 收起；输入法组字时的按键不算 */
function onQueryKey(e: KeyboardEvent) {
  if (e.isComposing) return
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    if (!showHits.value) return
    e.preventDefault()
    const count = hits.value.length
    active.value = (active.value + (e.key === 'ArrowDown' ? 1 : count - 1)) % count
  } else if (e.key === 'Enter') {
    if (!showHits.value) return
    e.preventDefault()
    choose(hits.value[active.value])
  } else if (e.key === 'Escape') {
    dismissed.value = true
  }
}

function choose(index: number) {
  dismissed.value = true
  seek(index)
}

// 上下键选到的那一条要看得见
watch(active, () => {
  hitsRef.value?.children[active.value]?.scrollIntoView({ block: 'nearest' })
})

function onProgress(next: LineupProgress) {
  progress.value = next
}

function toggleEnhanced() {
  enhanced.value = !enhanced.value
}

/** 正在播放的叫声：同一时间只放一只，新的吼叫会打断旧的 */
let cryAudio: HTMLAudioElement | null = null

/** 放第 index 只的叫声 */
function playCry(index: number) {
  const src = rows.value[index]?.p.cry
  if (!src) return
  const audio = (cryAudio ??= new Audio())
  audio.preload = 'auto'
  audio.src = src
  audio.currentTime = 0
  void audio.play().catch(() => {
    // 自动播放被浏览器拦住或音频加载失败时只是不出声，不打断动画
  })
}

/** 宝可梦开始播吼叫动作（跳到它、上一只 / 下一只到位、检阅经过）时放它的叫声 */
function onRoar(index: number) {
  if (soundOn.value) playCry(index)
}

function stopCry() {
  if (!cryAudio) return
  cryAudio.pause()
  cryAudio.currentTime = 0
}

/** 停掉并释放音频：离开页面时调用 */
function disposeCry() {
  if (!cryAudio) return
  cryAudio.pause()
  cryAudio.removeAttribute('src')
  cryAudio.load()
  cryAudio = null
}

function toggleSound() {
  soundOn.value = !soundOn.value
  if (!soundOn.value) {
    stopCry()
    return
  }
  // 打开时趁这次点击直接播当前这一只：既让用户马上听到反馈，也在 iOS Safari 等浏览器里
  // 用一次真实手势解锁这个 Audio，否则之后动画里异步调 play() 会被自动播放策略拦住。
  playCry(progress.value.index)
}

/**
 * 量画面的帧率：数半秒里走了几帧。播不播放都量（画面照常刷新），只在播放时才有意义
 */
let frames = 0
let since = performance.now()
let counting = false
function countFrame(): void {
  if (!counting) return
  frames++
  const now = performance.now()
  if (now - since >= 500) {
    fps.value = Math.round((frames * 1000) / (now - since))
    frames = 0
    since = now
  }
  requestAnimationFrame(countFrame)
}

function togglePlay() {
  // 到了队尾：再按播放就从起点重头检阅
  if (progress.value.ended) seekStart()
  playing.value = !playing.value
}

// 镜头自己停在队尾时，按钮跟着回到“播放”
watch(
  () => progress.value.ended,
  (ended) => {
    if (ended) playing.value = false
  },
)

function seek(index: number) {
  lineupRef.value?.seek(index)
}

/** 路线的起点：第一只整个还在画面右边时镜头所在的头一个整米，那儿摆着一只精灵球 */
function seekStart() {
  lineupRef.value?.seekStart()
}

/** 路线的终点：最后一只整个出了画面之后的头一个整米，那儿摆着一只精灵球 */
function seekEnd() {
  lineupRef.value?.seekEnd()
}

function onScrub(e: Event) {
  scrubIndex.value = Number((e.target as HTMLInputElement).value)
}

function onScrubEnd(e: Event) {
  seek(Number((e.target as HTMLInputElement).value))
  scrubIndex.value = null
}

function onKey(e: KeyboardEvent) {
  const target = e.target as HTMLElement | null
  if (target && ['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(target.tagName)) return
  if (e.key === ' ') {
    e.preventDefault()
    togglePlay()
  } else if (e.key === 'ArrowRight') {
    e.preventDefault()
    lineupRef.value?.step(1)
  } else if (e.key === 'ArrowLeft') {
    e.preventDefault()
    lineupRef.value?.step(-1)
  } else if (e.key === 'Home') {
    seekStart()
  } else if (e.key === 'End') {
    seekEnd()
  }
}

onMounted(async () => {
  try {
    const list = await getPokemon()
    // 构建阶段量好的包围盒：有它，队伍一交进来就整条排开；读不到也只是等模型构建出来再排
    const measured = await getModelBounds().catch(() => ({}) as Record<string, number[]>)
    // 和模型检查页同一个顺序：图鉴号、形态编号、条目 id；有独立雌性模型的排在雄性后面；极巨化的都排在最后
    rows.value = list
      .filter((p) => p.model && !NO_OWN_MODEL.has(p.id))
      .sort(
        (a, b) =>
          Number(a.isDMax) - Number(b.isDMax) || a.dexNum - b.dexNum || a.formNo - b.formNo || a.id.localeCompare(b.id),
      )
      .flatMap((p) => {
        // 图鉴号在这之后有独立雌性模型的，雌性也排进队伍；有雌性行时默认这一行就是雄性
        const paired = p.dexNum > FEMALE_AFTER && !!p.modelFemale
        return [{ p, female: false, male: paired }, ...(paired ? [{ p, female: true, male: false }] : [])]
      })
    // 同一形态的 k 条目共用一个模型，只差模型的可见组（霜奶仙的糖饰）：kN 对应第 N 组
    entries.value = rows.value.map(({ p, female, male }) => {
      const k = /k(\d+)$/.exec(p.id)
      const model = female ? p.modelFemale : p.model
      return {
        id: female ? `${p.id}F` : p.id,
        name: p.name,
        height: p.height,
        form: p.form,
        female,
        male,
        model,
        group: k ? Number(k[1]) : 0,
        // 超极巨化的模型在数据里只有真实大小的一成左右，队伍里统一放大十倍；别的本来就是真实大小
        gigantamax: p.isDMax,
        bounds: measured[model] ? decodeBounds(measured[model]) : null,
      }
    })
    loaded.value = true
    if (EXPORT) installExport()
  } catch {
    error.value = '数据加载失败，请刷新重试'
  }
  window.addEventListener('keydown', onKey)
  counting = true
  requestAnimationFrame(countFrame)
})

/** 导出视频的脚本用：等画面挂好（ready）、定步长走帧（step）、等模型构建完（building） */
function installExport(): void {
  document.body.classList.add('export-size')
  ;(window as unknown as { sizeExport?: unknown }).sizeExport = {
    ready: () => !!lineupRef.value,
    /** 队伍里有几只、第一个超极巨化在第几只：选段导出用 */
    count: () => rows.value.length,
    gmaxStart: () => rows.value.findIndex((row) => row.p.isDMax),
    seek,
    seekStart,
    seekEnd,
    speed: (value: number) => {
      speed.value = value
    },
    manual: (on: boolean) => lineupRef.value?.setManual(on),
    step: (dt: number, draw = true) => lineupRef.value?.stepFrame(dt, draw),
    building: () => lineupRef.value?.building() ?? 0,
    /** 等该构建的模型都构建完（在页面里等，不用每帧来回问） */
    settle: async () => {
      while ((lineupRef.value?.building() ?? 0) > 0) await new Promise((done) => setTimeout(done, 20))
    },
    /** 每只的名牌文字和它到画面正中的时间（秒，从路线起点算）：导出的清单用 */
    timeline: () => {
      const times = lineupRef.value?.centreTimes() ?? []
      return rows.value.map((row, i) => {
        const entry = entries.value[i]
        // 名牌上写的就是这个：名字（带 ♂/♀），后面跟形态名
        const text = labelText(entry)
        const label = [text.name, text.gender, text.form].filter(Boolean).join(' ')
        return {
          index: i,
          id: entry.id,
          name: entry.name,
          form: entry.form ?? '',
          female: !!entry.female,
          gigantamax: !!row.p.isDMax,
          height: row.p.height,
          label,
          seconds: times[i] ?? null,
        }
      })
    },
  }
}

onBeforeUnmount(() => {
  counting = false
  disposeCry()
  window.removeEventListener('keydown', onKey)
  // 导出模式改的是整个 document 的样式：走之前还回去，不然跳页之后导航栏还藏着一路
  document.body.classList.remove('export-size')
  delete (window as unknown as { sizeExport?: unknown }).sizeExport
})
</script>

<style scoped>
/* 高度和模型检查页一样铺满导航栏以下的视口：画面占满，下面一行控制 */
.size {
  display: flex;
  flex-direction: column;
  height: calc(100vh - 60px - 36px);
}

.size-tools {
  display: flex;
  align-items: center;
  gap: 12px;
}

.size-jump {
  position: relative;
  width: 320px;
  max-width: 100%;
}

/* 候选列表和模型检查页的列表同一套样式（DevModel.vue 的 .dev-list / .dev-row），只是浮在搜索框下面 */
.size-hits {
  position: absolute;
  top: calc(100% + 6px);
  left: 0;
  right: 0;
  z-index: 200;
  max-height: 420px;
  overflow-y: auto;
  padding: 4px;
  list-style: none;
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}

.size-hit {
  display: grid;
  grid-template-columns: 52px minmax(0, 1fr) minmax(0, 112px);
  align-items: baseline;
  gap: 8px;
  padding: 5px 8px;
  border-radius: 8px;
  color: var(--text);
  font-size: 12.5px;
  cursor: pointer;
}

.size-hit:hover {
  background: rgba(var(--accent-rgb), 0.08);
}

.size-hit.active {
  background: rgba(var(--accent-rgb), 0.16);
}

.size-hit-dex {
  color: var(--text2);
  font-variant-numeric: tabular-nums;
}

.size-hit-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.size-hit-form {
  margin-left: 6px;
  color: var(--text2);
  font-size: 12px;
}

.size-hit-gender {
  margin-left: 4px;
  font-weight: 700;
}

.size-hit-male {
  color: #5b9bd5;
}

.size-hit-female {
  color: var(--accent-purple);
}

.size-hit-model {
  color: var(--text2);
  font-family: ui-monospace, Consolas, monospace;
  font-size: 12px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.size-stage {
  flex: 1;
  position: relative;
  min-height: 0;
}

.size-controls {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-top: 12px;
}

.size-btn {
  width: 34px;
  height: 32px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 8px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text2);
  font-size: 13px;
  cursor: pointer;
  transition: all 0.2s var(--ease-out);
}

.size-btn:hover {
  border-color: var(--accent);
  color: var(--accent);
}

/* 播放 / 暂停比别的宽一些 */
.size-play {
  width: 44px;
  font-size: 12px;
  letter-spacing: 1px;
}

/* 增强渲染：开着的时候按钮点成强调色 */
.size-enhanced {
  width: auto;
  padding: 0 10px;
  font-size: 12px;
}

.size-enhanced.active {
  border-color: var(--accent);
  background: rgba(var(--accent-rgb), 0.14);
  color: var(--accent);
}

.size-fps {
  color: var(--text2);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.size-progress {
  flex: 1;
  min-width: 0;
  accent-color: var(--accent);
  cursor: pointer;
}

.size-count {
  color: var(--text2);
  font-size: 12px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.size-speed {
  display: flex;
  align-items: center;
  gap: 6px;
  color: var(--text2);
  font-size: 12px;
  white-space: nowrap;
}

.size-speed-select {
  height: 28px;
  padding: 0 8px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--card);
  color: var(--text);
  font-size: 12px;
  outline: none;
  cursor: pointer;
}

.size-speed-select:focus {
  border-color: var(--accent);
}

.size-message {
  padding: 40px;
  text-align: center;
  color: var(--text2);
  font-size: 13px;
}

.size-error {
  color: var(--accent);
}

/* 窄屏放不下时上下堆叠，恢复自然滚动 */
@media (max-width: 1100px) {
  .size {
    height: auto;
  }

  .size-stage {
    height: 70vw;
    max-height: 560px;
  }

  .size-controls {
    flex-wrap: wrap;
  }
}
</style>

<style>
/* 导出视频（?export=1）：整页只剩画面，脚本按 1920×1080 抓帧 */
body.export-size .nav,
body.export-size .page-header,
body.export-size .size-controls {
  display: none !important;
}

body.export-size .container {
  max-width: none !important;
  padding: 0 !important;
}

body.export-size .size {
  height: 100vh !important;
}

body.export-size .size-stage {
  height: auto !important;
  max-height: none !important;
  flex: 1;
}
</style>
