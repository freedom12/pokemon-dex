import type { AnimationEventData } from '../types/model'
import { eulerToQuat, type Quat } from './math'
import { mirrorPoint, mirrorQuat } from './space'

export interface UnityAnimationClipAsset {
  m_Name: string
  m_SampleRate?: number
  m_MuscleClip: {
    m_StartTime: number
    m_StopTime: number
    m_LoopTime: boolean | number
    m_Clip: {
      data: {
        m_StreamedClip: {
          curveCount: number
          data: Uint32Array
        }
        m_DenseClip: {
          m_CurveCount: number
          m_SampleArray: Float32Array
          m_SampleRate?: number
          m_BeginTime: number
        }
        m_ConstantClip: {
          data: Float32Array
        }
      }
    }
  }
  m_ClipBindingConstant: {
    genericBindings: Array<{
      path: number
      attribute: number
      typeID: number
      customType?: number
    }>
  }
  m_Events?: Array<{
    time: number
    functionName: string
    data?: string
    intParameter?: number
  }>
}

export interface DecodedNodeTrack {
  pos?: Float32Array
  rot?: Float32Array
  scl?: Float32Array
}

export interface DecodedAnimationClip {
  duration: number
  frames: number
  loop: boolean
  tracks: Map<number, DecodedNodeTrack>
  events: AnimationEventData[]
}

type StreamedKey = [time: number, c3: number, c2: number, c1: number, c0: number]

function decodeStreamed(words: Uint32Array): Map<number, StreamedKey[]> {
  const dv = new DataView(words.buffer, words.byteOffset, words.byteLength)
  const curves = new Map<number, StreamedKey[]>()
  let p = 0
  const n = words.byteLength
  while (p + 8 <= n) {
    const time = dv.getFloat32(p, true)
    const nk = dv.getUint32(p + 4, true)
    p += 8
    for (let k = 0; k < nk; k++) {
      const idx = dv.getInt32(p, true)
      const key: StreamedKey = [
        time,
        dv.getFloat32(p + 4, true),
        dv.getFloat32(p + 8, true),
        dv.getFloat32(p + 12, true),
        dv.getFloat32(p + 16, true),
      ]
      p += 20
      let list = curves.get(idx)
      if (!list) {
        list = []
        curves.set(idx, list)
      }
      list.push(key)
    }
  }
  return curves
}

function sampleStreamed(keys: StreamedKey[], t: number): number {
  let lo = 0
  let hi = keys.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (keys[mid][0] <= t) lo = mid
    else hi = mid - 1
  }
  const k = keys[lo]
  const t0 = k[0]
  if (t0 < -1e30 || t0 > 1e30) return k[4]
  const dt = t - t0
  const v = ((k[1] * dt + k[2]) * dt + k[3]) * dt + k[4]
  return Number.isFinite(v) ? v : k[4]
}

/** Decodes a Unity MuscleClip animation into per-node resampled TRS tracks */
export function decodeClip(
  t: UnityAnimationClipAsset,
  pathOfHash: Map<number, number>,
): DecodedAnimationClip {
  const mc = t.m_MuscleClip
  const cd = mc.m_Clip.data
  const start = mc.m_StartTime
  const stop = mc.m_StopTime
  const dur = Math.max(stop - start, 1e-4)
  const rate = Math.min(Math.max(t.m_SampleRate || 30, 15), 60)
  const nf = Math.max(2, Math.floor(dur * rate + 1e-4) + 1)

  // Nudge past float32 key times so stepped curves do not switch a frame late
  const times = new Float64Array(nf)
  for (let i = 0; i < nf; i++) {
    times[i] = start + ((stop - start) * i) / (nf - 1) + 1e-6
  }

  const S = cd.m_StreamedClip.curveCount
  const D = cd.m_DenseClip.m_CurveCount
  const constant = cd.m_ConstantClip.data
  const C = constant.length
  const streamed = S ? decodeStreamed(cd.m_StreamedClip.data) : new Map<number, StreamedKey[]>()
  const dense = cd.m_DenseClip.m_SampleArray
  const dFrames = D ? Math.floor(dense.length / D) : 0
  const drate = cd.m_DenseClip.m_SampleRate || rate
  const dbegin = cd.m_DenseClip.m_BeginTime

  const sampleCurve = (ciRaw: number): Float64Array => {
    const out = new Float64Array(nf)
    let ci = ciRaw
    if (ci < S) {
      const keys = streamed.get(ci)
      if (keys) {
        for (let i = 0; i < nf; i++) out[i] = sampleStreamed(keys, times[i])
      }
      return out
    }
    ci -= S
    if (ci < D) {
      for (let i = 0; i < nf; i++) {
        const f = Math.min(Math.max((times[i] - dbegin) * drate, 0), dFrames - 1)
        const f0 = Math.floor(f)
        const f1 = Math.min(f0 + 1, dFrames - 1)
        const a = f - f0
        out[i] = dense[f0 * D + ci] * (1 - a) + dense[f1 * D + ci] * a
      }
      return out
    }
    ci -= D
    out.fill(ci < C ? constant[ci] : 0)
    return out
  }

  const tracks = new Map<number, DecodedNodeTrack>()
  let ci = 0
  for (const b of t.m_ClipBindingConstant.genericBindings) {
    const attr = b.attribute
    const tid = b.typeID
    const n = tid === 4 ? (attr === 2 ? 4 : 3) : 1
    if (tid === 4 && attr >= 1 && attr <= 4) {
      const node = pathOfHash.get(b.path >>> 0)
      if (node !== undefined) {
        const comps: Float64Array[] = []
        for (let k = 0; k < n; k++) comps.push(sampleCurve(ci + k))
        let tr = tracks.get(node)
        if (!tr) {
          tr = {}
          tracks.set(node, tr)
        }
        if (attr === 1) {
          const a = new Float32Array(nf * 3)
          for (let i = 0; i < nf; i++) {
            a.set(mirrorPoint([comps[0][i], comps[1][i], comps[2][i]]), i * 3)
          }
          tr.pos = a
        } else if (attr === 3) {
          const a = new Float32Array(nf * 3)
          for (let i = 0; i < nf; i++) {
            a[i * 3] = comps[0][i]
            a[i * 3 + 1] = comps[1][i]
            a[i * 3 + 2] = comps[2][i]
          }
          tr.scl = a
        } else {
          const a = new Float32Array(nf * 4)
          let prev: Quat | null = null
          for (let i = 0; i < nf; i++) {
            let q: Quat
            if (attr === 2) {
              const raw: Quat = [comps[0][i], comps[1][i], comps[2][i], comps[3][i]]
              const l = Math.hypot(raw[0], raw[1], raw[2], raw[3]) || 1
              q = [raw[0] / l, raw[1] / l, raw[2] / l, raw[3] / l]
            } else {
              q = eulerToQuat(comps[0][i], comps[1][i], comps[2][i], b.customType ?? 4)
            }
            if (prev && q[0] * prev[0] + q[1] * prev[1] + q[2] * prev[2] + q[3] * prev[3] < 0) {
              q = [-q[0], -q[1], -q[2], -q[3]]
            }
            prev = q
            a.set(mirrorQuat(q), i * 4)
          }
          tr.rot = a
        }
      }
    }
    ci += n
  }

  const events: AnimationEventData[] = (t.m_Events || []).map((e) => ({
    time: e.time,
    fn: e.functionName,
    data: e.data || '',
    int: e.intParameter ?? 0,
  }))

  return { duration: dur, frames: nf, loop: !!mc.m_LoopTime, tracks, events }
}
