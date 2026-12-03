/**
 * TCGdex API service with caching
 * Docs: https://tcgdex.dev
 */

// TCGdex 数据语言：en 拥有最完整的系列、卡图与价格数据
const LANG = 'en'
const BASE = `https://api.tcgdex.net/v2/${LANG}`

// ─── TCGdex raw response types ───────────────────────────────────────────────

interface TcgdexCardCount {
  total: number
  official: number
}

interface TcgdexSetBrief {
  id: string
  name: string
  logo?: string
  symbol?: string
  cardCount: TcgdexCardCount
}

interface TcgdexSet extends TcgdexSetBrief {
  releaseDate?: string
  serie?: { id: string; name: string }
  legal?: Record<string, boolean | string>
  cards?: TcgdexCardBrief[]
}

interface TcgdexSerieBrief {
  id: string
  name: string
  logo?: string
}

interface TcgdexSerie extends TcgdexSerieBrief {
  releaseDate?: string
  sets?: TcgdexSetBrief[]
}

interface TcgdexCardBrief {
  id: string
  localId: string | number
  name: string
  image?: string
}

interface TcgdexAttack {
  name: string
  cost?: string[]
  damage?: number | string
  effect?: string
}

interface TcgdexAbility {
  name: string
  effect?: string
  type: string
}

interface TcgdexPriceVariant {
  lowPrice?: number
  midPrice?: number
  highPrice?: number
  marketPrice?: number
  directLowPrice?: number
}

interface TcgdexTcgplayerPricing {
  updated?: string
  unit?: string
  [variant: string]: unknown
}

interface TcgdexCardmarketPricing {
  updated?: string
  unit?: string
  avg?: number
  low?: number
  trend?: number
}

interface TcgdexPricing {
  tcgplayer?: TcgdexTcgplayerPricing | null
  cardmarket?: TcgdexCardmarketPricing | null
}

interface TcgdexCard extends TcgdexCardBrief {
  category: string
  illustrator?: string
  rarity?: string
  set: TcgdexSetBrief
  dexId?: number[]
  hp?: number
  types?: string[]
  evolveFrom?: string
  description?: string
  stage?: string
  suffix?: string
  item?: { name: string; effect: string }
  effect?: string
  trainerType?: string
  energyType?: string
  abilities?: TcgdexAbility[]
  attacks?: TcgdexAttack[]
  weaknesses?: { type: string; value: string }[]
  resistances?: { type: string; value: string }[]
  retreat?: number
  regulationMark?: string
  legal?: Record<string, boolean | string>
  pricing?: TcgdexPricing
}

// ─── Public UI types ─────────────────────────────────────────────────────────

export interface PtcgSerie {
  id: string
  name: string
  logo: string
}

export interface PtcgSet {
  id: string
  name: string
  series: string
  seriesId: string
  printedTotal: number
  total: number
  images: { symbol: string; logo: string }
}

export interface PtcgCardBrief {
  id: string
  name: string
  number: string
  images: { small: string; large: string }
}

export interface PtcgCard {
  id: string
  name: string
  supertype: string
  subtypes?: string[]
  hp?: string
  types?: string[]
  evolvesFrom?: string
  rules?: string[]
  attacks?: { name: string; cost: string[]; convertedEnergyCost: number; damage: string; text: string }[]
  abilities?: { name: string; text: string; type: string }[]
  weaknesses?: { type: string; value: string }[]
  resistances?: { type: string; value: string }[]
  retreatCost?: string[]
  convertedRetreatCost?: number
  number: string
  artist?: string
  rarity?: string
  flavorText?: string
  nationalPokedexNumbers?: number[]
  regulationMark?: string
  legalities?: Record<string, string>
  images: { small: string; large: string }
  set: PtcgSet
  tcgplayer?: {
    url?: string
    updatedAt: string
    prices: Record<string, { low?: number; mid?: number; high?: number; market?: number; directLow?: number | null }>
  }
  cardmarket?: {
    url?: string
    updatedAt: string
    prices: Record<string, number>
  }
}

// ─── Caching ─────────────────────────────────────────────────────────────────

const cache = new Map<string, Promise<unknown>>()

async function cachedFetch<T>(url: string): Promise<T | null> {
  let promise = cache.get(url)
  if (!promise) {
    promise = fetch(url)
      .then(res => (res.ok ? (res.json() as Promise<T>) : null))
      .catch(() => null)
    cache.set(url, promise)
  }
  const data = (await promise) as T | null
  if (data == null) cache.delete(url)
  return data
}

// ─── Mapping helpers ─────────────────────────────────────────────────────────

/** TCGdex 资源地址不带扩展名，需要补全；symbol 使用语言目录而非 univ 目录 */
function assetUrl(path: string | undefined, ext: 'png' | 'webp'): string {
  if (!path) return ''
  return `${path.replace('/univ/', '/' + LANG + '/')}.${ext}`
}

function cardImages(image?: string): PtcgCardBrief['images'] {
  return image
    ? { small: `${image}/low.webp`, large: `${image}/high.webp` }
    : { small: '', large: '' }
}

function mapCardBrief(raw: TcgdexCardBrief): PtcgCardBrief {
  return {
    id: raw.id,
    name: raw.name,
    number: String(raw.localId),
    images: cardImages(raw.image),
  }
}

function mapSet(raw: TcgdexSetBrief, serie?: { id: string; name: string }): PtcgSet {
  return {
    id: raw.id,
    name: raw.name,
    series: serie?.name ?? '',
    seriesId: serie?.id ?? '',
    printedTotal: raw.cardCount?.official ?? 0,
    total: raw.cardCount?.total ?? 0,
    images: { symbol: assetUrl(raw.symbol, 'png'), logo: assetUrl(raw.logo, 'webp') },
  }
}

function sortByNumber(a: PtcgCardBrief, b: PtcgCardBrief): number {
  const na = parseInt(a.number, 10)
  const nb = parseInt(b.number, 10)
  if (!Number.isNaN(na) && !Number.isNaN(nb) && na !== nb) return na - nb
  if (!Number.isNaN(na) && Number.isNaN(nb)) return -1
  if (Number.isNaN(na) && !Number.isNaN(nb)) return 1
  return a.number.localeCompare(b.number)
}

const CATEGORY_MAP: Record<string, string> = {
  Pokemon: 'Pokémon',
  Trainer: 'Trainer',
  Energy: 'Energy',
}

const STAGE_MAP: Record<string, string> = {
  Basic: 'Basic',
  Stage1: 'Stage 1',
  Stage2: 'Stage 2',
}

const ENERGY_TYPE_MAP: Record<string, string> = {
  Normal: 'Basic',
}

function mapSubtypes(raw: TcgdexCard): string[] | undefined {
  const subtypes: string[] = []
  if (raw.stage) subtypes.push(STAGE_MAP[raw.stage] ?? raw.stage)
  if (raw.suffix) subtypes.push(raw.suffix)
  if (raw.trainerType) subtypes.push(raw.trainerType)
  if (raw.energyType) subtypes.push(ENERGY_TYPE_MAP[raw.energyType] ?? raw.energyType)
  return subtypes.length ? subtypes : undefined
}

/** TCGdex 稀有度为句子式大小写（如 "Double rare"），统一为首字母大写 */
function normalizeRarity(rarity?: string): string | undefined {
  return rarity?.replace(/\b\w/g, c => c.toUpperCase())
}

function mapLegal(legal?: Record<string, boolean | string>): Record<string, string> | undefined {
  if (!legal) return undefined
  const result: Record<string, string> = {}
  for (const [format, value] of Object.entries(legal)) {
    if (value === true || value === 'Legal') result[format] = 'Legal'
    else if (value === 'Banned') result[format] = 'Banned'
    else result[format] = 'Not Legal'
  }
  return Object.keys(result).length ? result : undefined
}

function mapRules(raw: TcgdexCard): string[] | undefined {
  const rules: string[] = []
  if (raw.effect) rules.push(raw.effect)
  if (raw.item?.effect) rules.push(`${raw.item.name}: ${raw.item.effect}`)
  return rules.length ? rules : undefined
}

function isPriceVariant(value: unknown): value is TcgdexPriceVariant {
  if (typeof value !== 'object' || value === null) return false
  return 'lowPrice' in value || 'midPrice' in value || 'highPrice' in value ||
    'marketPrice' in value || 'directLowPrice' in value
}

function formatVariant(variant: string): string {
  return variant
    .split('-')
    .map(part => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

function mapTcgplayer(pricing?: TcgdexPricing): PtcgCard['tcgplayer'] {
  const raw = pricing?.tcgplayer
  if (!raw) return undefined
  const prices: NonNullable<PtcgCard['tcgplayer']>['prices'] = {}
  for (const [variant, value] of Object.entries(raw)) {
    if (!isPriceVariant(value)) continue
    prices[formatVariant(variant)] = {
      low: value.lowPrice,
      mid: value.midPrice,
      high: value.highPrice,
      market: value.marketPrice,
      directLow: value.directLowPrice ?? null,
    }
  }
  if (!Object.keys(prices).length) return undefined
  return { updatedAt: typeof raw.updated === 'string' ? raw.updated : '', prices }
}

function mapCardmarket(pricing?: TcgdexPricing): PtcgCard['cardmarket'] {
  const raw = pricing?.cardmarket
  if (!raw) return undefined
  const prices: Record<string, number> = {}
  if (typeof raw.avg === 'number') prices.averageSellPrice = raw.avg
  if (typeof raw.low === 'number') prices.lowPrice = raw.low
  if (typeof raw.trend === 'number') prices.trendPrice = raw.trend
  if (!Object.keys(prices).length) return undefined
  return { updatedAt: typeof raw.updated === 'string' ? raw.updated : '', prices }
}

function mapCard(raw: TcgdexCard): PtcgCard {
  return {
    id: raw.id,
    name: raw.name,
    supertype: CATEGORY_MAP[raw.category] ?? raw.category,
    subtypes: mapSubtypes(raw),
    hp: raw.hp != null ? String(raw.hp) : undefined,
    types: raw.types,
    evolvesFrom: raw.evolveFrom,
    rules: mapRules(raw),
    attacks: raw.attacks?.map(attack => ({
      name: attack.name,
      cost: attack.cost ?? [],
      convertedEnergyCost: attack.cost?.length ?? 0,
      damage: attack.damage != null ? String(attack.damage) : '',
      text: attack.effect ?? '',
    })),
    abilities: raw.abilities?.map(ability => ({
      name: ability.name,
      text: ability.effect ?? '',
      type: ability.type,
    })),
    weaknesses: raw.weaknesses,
    resistances: raw.resistances,
    retreatCost: raw.retreat ? Array.from({ length: raw.retreat }, () => 'Colorless') : undefined,
    convertedRetreatCost: raw.retreat,
    number: String(raw.localId),
    artist: raw.illustrator,
    rarity: normalizeRarity(raw.rarity),
    flavorText: raw.description,
    nationalPokedexNumbers: raw.dexId,
    regulationMark: raw.regulationMark,
    legalities: mapLegal(raw.legal),
    images: cardImages(raw.image),
    set: mapSet(raw.set),
    tcgplayer: mapTcgplayer(raw.pricing),
    cardmarket: mapCardmarket(raw.pricing),
  }
}

function getSetDetail(id: string): Promise<TcgdexSet | null> {
  return cachedFetch<TcgdexSet>(`${BASE}/sets/${encodeURIComponent(id)}`)
}

// ─── Series ──────────────────────────────────────────────────────────────────

export async function fetchSeriesList(): Promise<PtcgSerie[]> {
  const data = await cachedFetch<TcgdexSerieBrief[]>(`${BASE}/series`)
  if (!data) return []
  return data.map(serie => ({ id: serie.id, name: serie.name, logo: assetUrl(serie.logo, 'webp') }))
}

export async function fetchSeries(id: string): Promise<PtcgSet[]> {
  const data = await cachedFetch<TcgdexSerie>(`${BASE}/series/${encodeURIComponent(id)}`)
  if (!data?.sets) return []
  return data.sets.map(set => mapSet(set, { id: data.id, name: data.name }))
}

// ─── Sets & cards ────────────────────────────────────────────────────────────

export async function fetchSet(id: string): Promise<PtcgSet | null> {
  const data = await getSetDetail(id)
  return data ? mapSet(data, data.serie) : null
}

export async function fetchCardsBySet(setId: string): Promise<PtcgCardBrief[]> {
  const data = await getSetDetail(setId)
  return (data?.cards ?? []).map(mapCardBrief).sort(sortByNumber)
}

export async function fetchCardsByPokedex(dexNum: number): Promise<PtcgCardBrief[]> {
  const data = await cachedFetch<TcgdexCardBrief[]>(`${BASE}/cards?dexId=eq:${dexNum}`)
  return (data ?? []).map(mapCardBrief)
}

export async function fetchCard(id: string): Promise<PtcgCard | null> {
  const data = await cachedFetch<TcgdexCard>(`${BASE}/cards/${encodeURIComponent(id)}`)
  return data ? mapCard(data) : null
}