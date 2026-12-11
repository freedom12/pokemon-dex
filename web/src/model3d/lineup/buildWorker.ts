// ─── 大小对比的后台线程：构建一个模型，量出它的范围 ──────────────────────────────
//
// 主线程通过 modelSource.ts 派来一个模型名，这里用模型库（assets/library.ts）构建它 —— 目录、着色器库、
// 解码的顺序和查看器是同一份 —— 交给 measureModel.ts 量默认动作和吼叫动作全程的包围盒，把数据和范围交回去；
// 二进制数据转移所有权，不拷贝。

import { ModelLibrary } from '../assets/library'
import type { BuildReply, BuildRequest, LineupModelData } from './modelSource'
import { measureModel } from './measureModel'

const jobs = new Map<number, AbortController>()

/** 这个线程的模型库：目录和着色器库跨活共用，换个模型不用重新下一次 */
let library: ModelLibrary | null = null

function getLibrary(baseUrl?: string): ModelLibrary {
  library ??= new ModelLibrary({ baseUrl })
  return library
}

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
    const { built } = await getLibrary(request.baseUrl).load(request.name, { signal: abort.signal })
    const data: LineupModelData = measureModel(built)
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
