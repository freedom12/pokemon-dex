/**
 * 从 PokeAPI 拉取完整的原始道具数据
 *
 * 输出: web/scripts/cache/_pokeapi_items.json
 * 存储 PokeAPI 返回的完整原始 JSON，不做任何字段筛选或转换。
 * 数据的映射和转换统一在 build-data.ts 中完成。
 *
 * 用法: pnpm tsx scripts/fetch-items.ts
 *       pnpm tsx scripts/fetch-items.ts --from=500
 *       pnpm tsx scripts/fetch-items.ts --max=2200
 */
import { resolve } from 'path'
import { fetchWithRetry, parseArgs, runBatch, writeJson, getDirname } from './lib/utils'

const __dirname = getDirname(import.meta.url)
const OUT_FILE = resolve(__dirname, 'cache', '_pokeapi_items.json')

const args = parseArgs()
const FROM = parseInt(args.from as string) || 1
const MAX = parseInt(args.max as string) || 3000
const CONCURRENCY = 5
const REQUEST_TIMEOUT_MS = 15000

const ids = Array.from({ length: MAX - FROM + 1 }, (_, i) => FROM + i)
const startedAt = Date.now()
const elapsed = () => ((Date.now() - startedAt) / 1000).toFixed(1)
console.log(
  `📋 拉取 PokeAPI 道具 ID ${FROM}~${MAX}，共 ${ids.length} 个（并发 ${CONCURRENCY}）`,
)
console.log(`   输出: ${OUT_FILE}`)
console.log(`   请求超时: ${REQUEST_TIMEOUT_MS / 1000}s，失败自动重试`)

let done = 0
let notFound = 0
let failed = 0
async function fetchItem(itemId: number) {
  return fetchWithRetry(
    `https://pokeapi.co/api/v2/item/${itemId}`,
    {},
    3,
    REQUEST_TIMEOUT_MS,
  )
}

const results = (
  await runBatch(ids, CONCURRENCY, id => {
    const itemStartedAt = Date.now()
    let status = '✓'
    return fetchItem(id)
      .then(data => {
        if (!data) {
          notFound++
          status = '未找到'
        }
        return data
      })
      .catch(e => {
        failed++
        status = '✗'
        console.warn(`⚠️ 道具 ${id} 拉取失败: ${(e as Error).message}`)
        return null
      })
      .finally(() => {
        done++
        const pct = ((done / ids.length) * 100).toFixed(1)
        console.log(
          `  [${done}/${ids.length} ${pct}%] ${status} 道具 ${id} (${Date.now() - itemStartedAt}ms)`,
        )
      })
  })
).filter(Boolean)

writeJson(OUT_FILE, results)
console.log(`✅ 已写入 ${OUT_FILE}`)
console.log(
  `   成功 ${results.length} 个，未找到 ${notFound} 个，失败 ${failed} 个，耗时 ${elapsed()}s`,
)
