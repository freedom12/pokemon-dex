/** 远程 PocketMonsterViewer 资源根地址 */
export const DEFAULT_MODEL_VIEWER_BASE = 'https://hisuianvaiken.github.io/PocketMonsterViewer/'

export function getModelViewerBaseUrl(override?: string): string {
  const raw = override ?? import.meta.env.VITE_MODEL_VIEWER_BASE ?? DEFAULT_MODEL_VIEWER_BASE
  return raw.endsWith('/') ? raw : `${raw}/`
}

export function getBundlesBaseUrl(baseUrl?: string): string {
  return `${getModelViewerBaseUrl(baseUrl)}bundles/`
}

export function getCatalogUrl(baseUrl?: string): string {
  return `${getModelViewerBaseUrl(baseUrl)}catalog.json`
}

/**
 * 资源字节从哪来。浏览器是 `fetch`，构建脚本是磁盘，测试可以是内存里的 Map —— 只有这一个地方要换，
 * 不用再去 patch 全局 `fetch`。
 */
export interface AssetTransport {
  fetchBinary(url: string, signal?: AbortSignal): Promise<Uint8Array>
}

export async function fetchBinary(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  const res = await fetch(url, { signal })
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`)
  }
  return new Uint8Array(await res.arrayBuffer())
}

/** 缺省的取法：浏览器的 fetch */
export const defaultTransport: AssetTransport = { fetchBinary }
