/**
 * 量每个模型的包围盒，写成 public/data/modelBounds.json
 * 大小对比页（/dev/size）靠它排队伍：不用等模型构建好，一开始就知道每只站在哪儿、画面要多高
 *
 *   pnpm bounds                        从远程 PocketMonsterViewer 下载模型来量
 *   pnpm bounds --local=<目录>          从本地的一份来量（里面有 bundles/ 和 catalog.json），快
 *   pnpm bounds --slice=1/4             只量四分之一，几个进程一起跑；量过的记在 scripts/cache 里，最后不带 slice 再跑一遍合成
 *
 * 量和运行时后台线程用的是同一段代码（src/model3d/lineup/measureModel.ts）
 */
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { buildModel } from '../src/model3d/builder/modelBuilder'
import { ShaderLib } from '../src/model3d/builder/shaderLib'
import { DEFAULT_MODEL_VIEWER_BASE, getModelViewerBaseUrl } from '../src/model3d/config'
import { encodeBounds } from '../src/model3d/lineup/bounds'
import { measureModel } from '../src/model3d/lineup/measureModel'
import type { CatalogModelEntry, ModelCatalog } from '../src/model3d/types'
import { getDataDir, getDirname, parseArgs, readJson, writeJson } from './lib/utils'

type Bounds = Record<string, number[]>

const args = parseArgs()
const here = getDirname(import.meta.url)
const cacheDir = resolve(here, 'cache')
const slice = typeof args.slice === 'string' ? args.slice.split('/').map(Number) : null

// 给了 --base 才用它，不然不碰 import.meta.env（脚本里没有）
const base = getModelViewerBaseUrl((args.base as string) ?? DEFAULT_MODEL_VIEWER_BASE)
const bundles = `${base}bundles/`

// 本地的那一份：模型和着色器都从磁盘读
if (typeof args.local === 'string') {
  const local = resolve(args.local)
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input)
    if (!url.startsWith(base)) throw new Error(`unexpected url ${url}`)
    return new Response(readFileSync(resolve(local, url.slice(base.length))))
  }) as typeof fetch
}

const catalog: ModelCatalog =
  typeof args.local === 'string'
    ? JSON.parse(readFileSync(resolve(args.local, 'catalog.json'), 'utf-8'))
    : await (await fetch(`${base}catalog.json`)).json()
const byName = new Map<string, CatalogModelEntry>(catalog.models.map((m) => [m.name, m]))

// dex 用到的模型：图鉴里每一只的，有独立雌性模型的也算
const rows = readJson<{ m?: string; mf?: string }[]>(resolve(getDataDir(import.meta.url), 'pokemon.json')) ?? []
const names = [...new Set(rows.flatMap((row) => [row.m, row.mf]).filter((name): name is string => !!name))].sort()

// 量过的记在缓存里，几个 slice 各记各的，合成时都算上
const cacheFile = resolve(cacheDir, `_model_bounds${slice ? `_${slice[0]}` : ''}.json`)
const measured: Bounds = Object.assign(
  {},
  ...readdirSync(cacheDir)
    .filter((f) => f.startsWith('_model_bounds'))
    .map((f) => readJson<Bounds>(resolve(cacheDir, f))),
)
const fresh: Bounds = {}
const failed: string[] = []
const t0 = performance.now()
let done = 0
const lib = await ShaderLib.load(bundles + catalog.shaders)
for (const [i, name] of names.entries()) {
  if (slice && i % slice[1] !== slice[0]) continue
  if (measured[name]) continue
  try {
    const entry = byName.get(name)
    if (!entry) throw new Error('catalog.json 里没有这个模型')
    const { idle, roar } = measureModel(name, await buildModel(entry, bundles, lib))
    fresh[name] = encodeBounds({ idle, roar: roar?.extent ?? null })
  } catch (err) {
    failed.push(`${name}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (++done % 100 === 0) console.log(`${done} 量过，${((performance.now() - t0) / 1000).toFixed(0)} 秒`)
}

const all: Bounds = { ...measured, ...fresh }
writeJson(cacheFile, slice ? fresh : all)
const missing = names.filter((name) => !all[name])
if (slice) {
  console.log(`slice ${slice[0]}/${slice[1]}：${done} 个，失败 ${failed.length} 个`)
} else {
  writeJson(resolve(getDataDir(import.meta.url), 'modelBounds.json'), all)
  console.log(
    `modelBounds.json：${names.length - missing.length} / ${names.length} 个模型` +
      (missing.length ? `，没有的：${missing.join(' ')}` : ''),
  )
}
if (failed.length) {
  console.log(`失败 ${failed.length} 个：\n${failed.join('\n')}`)
  process.exitCode = 1
}
