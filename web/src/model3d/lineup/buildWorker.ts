// ─── 大小对比的后台线程：构建一个模型，量出它的范围 ──────────────────────────────
//
// 主线程通过 modelSource.ts 派来一个模型名，这里解码它（builder），量默认动作和吼叫动作全程的包围盒
// （modelRuntime 的 createPoseRig：不需要渲染器），把数据和范围交回去；二进制数据转移所有权，不拷贝。

import { findCatalogModel, loadSharedShaderLib } from '../catalog'
import { buildModel } from '../builder/modelBuilder'
import { getBundlesBaseUrl } from '../config'
import { clipExtent, createPoseRig } from '../renderer/modelRuntime'
import type * as THREE from 'three'
import type { BuiltModel } from '../types'
import type { BuildReply, BuildRequest, LineupModelData, ModelExtent } from './modelSource'

/**
 * 基础层里游戏给宝可梦的叫声用的状态。dex 用到的 1532 个非异色模型里 1258 个有它（时长 1.3–3.7 秒），其余
 * 只有待机和两个攻击动作（2026-12-10 扫描全部模型的结果）。
 */
const ROAR_STATE = 'ba02_roar01'
/** 没有叫声的那些改用特殊攻击的动作：上面那 274 个都有它（时长 1.7–4 秒，不循环） */
const SPECIAL_STATE = 'ba21_tokusyu01'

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
    const data = measure(request.name, built)
    self.postMessage({ id: request.id, data } satisfies BuildReply, { transfer: transferables(built) })
  } catch (err) {
    if (!abort.signal.aborted) {
      const error = err instanceof Error ? err.message : String(err)
      self.postMessage({ id: request.id, error } satisfies BuildReply)
    }
  } finally {
    jobs.delete(request.id)
  }
}

/**
 * 待机与吼叫两个动作全程的包围盒：吼叫的序号取自基础层里叫 `ROAR_STATE` 的状态，没有的话用特殊攻击的那个，
 * 它的包围盒不量（排位置只看待机的就够了）
 */
function measure(name: string, built: BuiltModel): LineupModelData {
  const { anim } = createPoseRig(built)
  const defaultClip = anim.getDefaultClipIndex()
  const base = anim.model.layers.find((layer) => layer.index === 0)
  const pick = (state: string): number => base?.states.find((s) => s.name === state)?.clip ?? -1
  const roar = pick(ROAR_STATE)
  const special = roar >= 0 ? -1 : pick(SPECIAL_STATE)
  return {
    name,
    built,
    idle: extentOf(clipExtent(anim, defaultClip)),
    roar:
      roar >= 0
        ? { clip: roar, extent: extentOf(clipExtent(anim, roar)) }
        : special >= 0
          ? { clip: special, extent: null }
          : null,
    defaultClip,
  }
}

function extentOf(box: THREE.Box3): ModelExtent {
  return {
    min: [box.min.x, box.min.y, box.min.z],
    max: [box.max.x, box.max.y, box.max.z],
  }
}

/** 一个构建好的模型占用的缓冲区：交给主线程时转移所有权 */
function transferables(built: BuiltModel): ArrayBuffer[] {
  const buffers = [built.bin, ...[...built.textures.values()].map((t) => t.rgba.buffer as ArrayBuffer)]
  return [...new Set(buffers)]
}
