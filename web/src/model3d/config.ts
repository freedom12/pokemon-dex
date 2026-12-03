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

export async function fetchBinary(url: string, signal?: AbortSignal): Promise<Uint8Array> {
  const res = await fetch(url, { signal })
  if (!res.ok) {
    throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`)
  }
  return new Uint8Array(await res.arrayBuffer())
}
