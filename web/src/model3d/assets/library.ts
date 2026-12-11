// ─── 模型库：一个资源端点上的目录、着色器库，和"用模型名构建一个模型" ──────────────
//
// 一个资源端点（`catalog.json` + `bundles/`）只该有一个入口：目录在哪、共享着色器库怎么来、以及
// catalog → 着色器库 → buildModel 这条路的顺序、取消和错误文案。查看器、大小对比的后台线程、
// 构建脚本都用它，于是这份顺序只有一份，字节从哪来（网络 / 磁盘 / 内存）由构造时给的 `transport` 决定。
//
// 缓存的分界：
//   - 目录和共享着色器库按端点共用（换模型不该重新下一次），失败的不留，下次再试；
//   - 构建出来的 `BuiltModel` 不缓存：它按模型带着整份二进制和已解码的贴图，一只有几十 MB。
//     要复用就由调用方管（大小对比的 `ModelSource` 按模型名去重，查看器用加载序号作废旧的）。

import { buildModel } from '../builder/modelBuilder'
import { ShaderLib } from '../builder/shaderLib'
import {
  defaultTransport,
  getBundlesBaseUrl,
  getCatalogUrl,
  getModelViewerBaseUrl,
  type AssetTransport,
} from '../config'
import type { BuiltModel, CatalogModelEntry, ModelCatalog } from '../types/model'

/** 构建一个模型的结果：数据本身，和这一次构建花的时间（不含目录和着色器库） */
export interface ModelBuild {
  built: BuiltModel
  buildTimeMs: number
}

export interface ModelLibraryOptions {
  /** 资源根地址；缺省取部署配置（`VITE_MODEL_VIEWER_BASE`）里的那一个 */
  baseUrl?: string
  /** 字节从哪来；缺省是浏览器的 fetch。脚本、测试、离线镜像在这里注入 */
  transport?: AssetTransport
}

interface Slot<T> {
  promise?: Promise<T>
}

interface Endpoint {
  catalog: Slot<ModelCatalog>
  entries: Slot<Map<string, CatalogModelEntry>>
  shaders: Slot<ShaderLib>
}

function createEndpoint(): Endpoint {
  return { catalog: {}, entries: {}, shaders: {} }
}

/** 同一份远端资源在整个页面（或线程）里共用一次请求；失败的不留，下次再试 */
function shared<T>(slot: Slot<T>, load: () => Promise<T>): Promise<T> {
  if (!slot.promise) {
    slot.promise = load().catch((error) => {
      slot.promise = undefined
      throw error
    })
  }
  return slot.promise
}

/** 用缺省传输方式的那些库共用的端点表（浏览器、后台线程各一份模块实例） */
const sharedEndpoints = new Map<string, Endpoint>()

function sharedEndpoint(baseUrl: string): Endpoint {
  let endpoint = sharedEndpoints.get(baseUrl)
  if (!endpoint) {
    endpoint = createEndpoint()
    sharedEndpoints.set(baseUrl, endpoint)
  }
  return endpoint
}

export class ModelLibrary {
  /** 规范化后的资源根地址（带结尾斜杠） */
  readonly baseUrl: string
  /** 模型包所在的目录（`…/bundles/`） */
  readonly bundlesBaseUrl: string
  private readonly transport: AssetTransport
  private readonly endpoint: Endpoint

  constructor(options: ModelLibraryOptions = {}) {
    this.baseUrl = getModelViewerBaseUrl(options.baseUrl)
    this.bundlesBaseUrl = getBundlesBaseUrl(this.baseUrl)
    this.transport = options.transport ?? defaultTransport
    // 注入了自己传输方式的库（脚本、测试）不和别人共用端点：它请求的"同一个地址"未必是同一份字节
    this.endpoint = options.transport ? createEndpoint() : sharedEndpoint(this.baseUrl)
  }

  /** 目录（`catalog.json`） */
  catalog(): Promise<ModelCatalog> {
    return shared(this.endpoint.catalog, async () => {
      const bytes = await this.transport.fetchBinary(getCatalogUrl(this.baseUrl))
      return JSON.parse(new TextDecoder().decode(bytes)) as ModelCatalog
    })
  }

  /** 目录里的一个条目；没有这个模型时 null */
  async entry(name: string): Promise<CatalogModelEntry | null> {
    if (!name) return null
    const entries = await shared(this.endpoint.entries, async () => {
      const catalog = await this.catalog()
      const map = new Map<string, CatalogModelEntry>()
      for (const model of catalog.models) map.set(model.name, model)
      return map
    })
    return entries.get(name) ?? null
  }

  /** 模型共用的着色器库（`mtshaders.unity3d`） */
  shaders(): Promise<ShaderLib> {
    return shared(this.endpoint.shaders, async () => {
      const catalog = await this.catalog()
      return ShaderLib.load(this.bundlesBaseUrl + catalog.shaders, { transport: this.transport })
    })
  }

  /**
   * 用模型名（如 `pm0001_00_00`）构建一个模型：查目录、要着色器库、解码并量好。
   * `signal` 只作废这一次调用自己的等待；解码本身由调用方按加载序号丢弃（见 `ModelViewerEngine.loadModel`）。
   */
  async load(name: string, options: { signal?: AbortSignal } = {}): Promise<ModelBuild> {
    const entry = await this.entry(name)
    if (!entry) throw new Error(`Model "${name}" was not found in remote catalog`)
    const shaders = await this.shaders()
    if (options.signal?.aborted) throw options.signal.reason
    const started = performance.now()
    const built = await buildModel({
      entry,
      bundlesBaseUrl: this.bundlesBaseUrl,
      shaders,
      transport: this.transport,
      signal: options.signal,
    })
    return { built, buildTimeMs: performance.now() - started }
  }
}
