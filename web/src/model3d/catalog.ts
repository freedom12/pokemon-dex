import { ShaderLib } from './builder/shaderLib'
import { getBundlesBaseUrl, getCatalogUrl, getModelViewerBaseUrl } from './config'
import type { CatalogModelEntry, ModelCatalog } from './types'

interface CachedRemoteStore {
  catalogPromise: Promise<ModelCatalog> | null
  modelMapPromise: Promise<Map<string, CatalogModelEntry>> | null
  shaderLibPromise: Promise<ShaderLib> | null
}

const stores = new Map<string, CachedRemoteStore>()

function getStore(baseUrl?: string): CachedRemoteStore {
  const key = getModelViewerBaseUrl(baseUrl)
  let store = stores.get(key)
  if (!store) {
    store = {
      catalogPromise: null,
      modelMapPromise: null,
      shaderLibPromise: null,
    }
    stores.set(key, store)
  }
  return store
}

/** Loads and caches remote catalog.json */
export function loadModelCatalog(baseUrl?: string): Promise<ModelCatalog> {
  const store = getStore(baseUrl)
  if (!store.catalogPromise) {
    const url = getCatalogUrl(baseUrl)
    store.catalogPromise = fetch(url)
      .then((res) => {
        if (!res.ok) throw new Error(`Failed to load catalog.json: HTTP ${res.status}`)
        return res.json() as Promise<ModelCatalog>
      })
      .catch((err) => {
        store.catalogPromise = null
        store.modelMapPromise = null
        throw err
      })
  }
  return store.catalogPromise
}

/** Returns a cached name -> CatalogModelEntry map */
export function getCatalogModelMap(baseUrl?: string): Promise<Map<string, CatalogModelEntry>> {
  const store = getStore(baseUrl)
  if (!store.modelMapPromise) {
    store.modelMapPromise = loadModelCatalog(baseUrl)
      .then((cat) => {
        const map = new Map<string, CatalogModelEntry>()
        for (const m of cat.models) map.set(m.name, m)
        return map
      })
      .catch((err) => {
        store.modelMapPromise = null
        throw err
      })
  }
  return store.modelMapPromise
}

/** Looks up a single model entry by name (e.g. "pm0001_00_00") */
export async function findCatalogModel(
  modelName: string,
  baseUrl?: string,
): Promise<CatalogModelEntry | null> {
  if (!modelName) return null
  const map = await getCatalogModelMap(baseUrl)
  return map.get(modelName) ?? null
}

/** Loads and caches the shared Unity shader bundle (mtshaders.unity3d) */
export function loadSharedShaderLib(baseUrl?: string): Promise<ShaderLib> {
  const store = getStore(baseUrl)
  if (!store.shaderLibPromise) {
    store.shaderLibPromise = loadModelCatalog(baseUrl)
      .then((cat) => ShaderLib.load(getBundlesBaseUrl(baseUrl) + cat.shaders))
      .catch((err) => {
        store.shaderLibPromise = null
        throw err
      })
  }
  return store.shaderLibPromise
}
