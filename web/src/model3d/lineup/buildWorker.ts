// ─── 大小对比的后台线程：构建一个模型，量出它的范围 ──────────────────────────────
//
// 主线程通过 modelSource.ts 派来一个模型名，这里解码它（builder），交给 measureModel.ts 量默认动作和吼叫动作
// 全程的包围盒，把数据和范围交回去；二进制数据转移所有权，不拷贝。

import { findCatalogModel, loadSharedShaderLib } from '../catalog'
import { buildModel } from '../builder/modelBuilder'
import { getBundlesBaseUrl } from '../config'
import type { BuildReply, BuildRequest, LineupModelData } from './modelSource'
import { measureModel } from './measureModel'

const jobs = new Map<number, AbortController>()

self.onmessage = (e: MessageEvent<BuildRequest>) => {
  const request = e.data
  if ('abort' in request) {
    jobs.get(request.id)?.abort()
    return
  }
  void build(request)
}

async function build(request: { id: number; name: string; baseUrl?: string }): Promise<void> {
  const abort = new AbortController()
  jobs.set(request.id, abort)
  try {
    const entry = await findCatalogModel(request.name, request.baseUrl)
    if (!entry) throw new Error(`Model "${request.name}" was not found in remote catalog`)
    const lib = await loadSharedShaderLib(request.baseUrl)
    const built = await buildModel(entry, getBundlesBaseUrl(request.baseUrl), lib, abort.signal)
    const data: LineupModelData = measureModel(request.name, built)
    self.postMessage({ id: request.id, data } satisfies BuildReply, { transfer: transferables(built) })
  } catch (err) {
    // 放弃的也回一声：主线程等到回复才把线程空出来派下一个
    const error = err instanceof Error ? err.message : String(err)
    self.postMessage({ id: request.id, error } satisfies BuildReply)
  } finally {
    jobs.delete(request.id)
  }
}

/** 一个构建好的模型占用的缓冲区：交给主线程时转移所有权 */
function transferables(built: LineupModelData['built']): ArrayBuffer[] {
  const buffers = [built.bin, ...[...built.textures.values()].map((t) => t.rgba.buffer as ArrayBuffer)]
  return [...new Set(buffers)]
}
