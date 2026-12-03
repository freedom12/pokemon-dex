import type { AssetEnv } from '../unity/serializedFile'
import { halfToFloat } from './math'

export interface UnityMeshChannel {
  stream: number
  offset: number
  format: number
  dimension: number
}

export interface UnitySubMesh {
  firstByte: number
  indexCount: number
  baseVertex?: number
  topology: number
}

export interface UnityMeshAsset {
  m_Name: string
  m_MeshCompression: number
  m_VertexData: {
    m_VertexCount: number
    m_DataSize?: Uint8Array
    m_Channels: UnityMeshChannel[]
  }
  m_StreamData?: {
    path?: string
    offset: bigint | number
    size: number
  }
  m_IndexBuffer: Uint8Array
  m_IndexFormat: number
  m_SubMeshes: UnitySubMesh[]
  m_BindPose: Record<string, number>[]
  m_LocalAABB?: {
    m_Center?: { x: number; y: number; z: number }
  }
}

export interface DecodedChannel<T extends Float32Array | Uint32Array> {
  data: T
  dim: number
}

export interface DecodedMesh {
  nv: number
  pos: DecodedChannel<Float32Array> | null
  nrm: DecodedChannel<Float32Array> | null
  tan: DecodedChannel<Float32Array> | null
  col: DecodedChannel<Float32Array> | null
  uv: Array<DecodedChannel<Float32Array> | null>
  bw: DecodedChannel<Float32Array> | null
  bi: DecodedChannel<Uint32Array> | null
  subs: Array<Uint32Array | null>
}

const FMT_SIZE = [4, 2, 1, 1, 2, 2, 1, 1, 2, 2, 4, 4]

/** Decodes a Unity 2019+ vertex layout mesh */
export function decodeMesh(m: UnityMeshAsset, env: AssetEnv): DecodedMesh {
  if (m.m_MeshCompression) {
    throw new Error(`Compressed meshes are not supported: ${m.m_Name}`)
  }
  const vd = m.m_VertexData
  const nv = vd.m_VertexCount
  let data = vd.m_DataSize
  if ((!data || !data.length) && m.m_StreamData?.path) {
    const res = env.resource(m.m_StreamData.path)
    if (!res) {
      throw new Error(`Missing mesh stream resource: ${m.m_StreamData.path}`)
    }
    const off = Number(m.m_StreamData.offset)
    data = res.subarray(off, off + m.m_StreamData.size)
  }
  if (!data) {
    throw new Error(`Missing vertex data for mesh: ${m.m_Name}`)
  }

  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const ch = vd.m_Channels.map((c) => ({
    stream: c.stream,
    offset: c.offset,
    format: c.format,
    dim: c.dimension & 0xf,
  }))
  const nStreams = 1 + Math.max(0, ...ch.map((c) => c.stream))
  const streams: Array<{ offset: number; stride: number }> = []
  let off = 0
  for (let s = 0; s < nStreams; s++) {
    let stride = 0
    for (const c of ch) {
      if (c.stream === s && c.dim > 0) stride += c.dim * FMT_SIZE[c.format]
    }
    streams.push({ offset: off, stride })
    off += nv * stride
    if (off % 16) off += 16 - (off % 16)
  }

  const readFloat = (ci: number): DecodedChannel<Float32Array> | null => {
    const c = ch[ci]
    if (!c || !c.dim) return null
    const st = streams[c.stream]
    const out = new Float32Array(nv * c.dim)
    const sz = FMT_SIZE[c.format]
    for (let v = 0; v < nv; v++) {
      const base = st.offset + v * st.stride + c.offset
      for (let k = 0; k < c.dim; k++) {
        out[v * c.dim + k] = readComponent(dv, base + k * sz, c.format)
      }
    }
    return { data: out, dim: c.dim }
  }

  const readInt = (ci: number): DecodedChannel<Uint32Array> | null => {
    const c = ch[ci]
    if (!c || !c.dim) return null
    const st = streams[c.stream]
    const out = new Uint32Array(nv * c.dim)
    const sz = FMT_SIZE[c.format]
    for (let v = 0; v < nv; v++) {
      const base = st.offset + v * st.stride + c.offset
      for (let k = 0; k < c.dim; k++) {
        out[v * c.dim + k] = readComponent(dv, base + k * sz, c.format)
      }
    }
    return { data: out, dim: c.dim }
  }

  const uv: Array<DecodedChannel<Float32Array> | null> = []
  for (let i = 0; i < 8; i++) uv.push(readFloat(4 + i))

  const ib = m.m_IndexBuffer
  const u16 = m.m_IndexFormat === 0
  const idv = new DataView(ib.buffer, ib.byteOffset, ib.byteLength)
  const subs = m.m_SubMeshes.map((sm) => {
    const first = sm.firstByte / (u16 ? 2 : 4)
    const n = sm.indexCount
    const bv = sm.baseVertex || 0
    if (sm.topology !== 0) return null // triangles only
    const out = new Uint32Array(n)
    for (let i = 0; i < n; i++) {
      out[i] =
        (u16 ? idv.getUint16((first + i) * 2, true) : idv.getUint32((first + i) * 4, true)) + bv
    }
    return out
  })

  return {
    nv,
    pos: readFloat(0),
    nrm: readFloat(1),
    tan: readFloat(2),
    col: readFloat(3),
    uv,
    bw: readFloat(12),
    bi: readInt(13),
    subs,
  }
}

function readComponent(dv: DataView, p: number, format: number): number {
  switch (format) {
    case 0:
      return dv.getFloat32(p, true)
    case 1:
      return halfToFloat(dv.getUint16(p, true))
    case 2:
      return dv.getUint8(p) / 255
    case 3:
      return Math.max(dv.getInt8(p) / 127, -1)
    case 4:
      return dv.getUint16(p, true) / 65535
    case 5:
      return Math.max(dv.getInt16(p, true) / 32767, -1)
    case 6:
      return dv.getUint8(p)
    case 7:
      return dv.getInt8(p)
    case 8:
      return dv.getUint16(p, true)
    case 9:
      return dv.getInt16(p, true)
    case 10:
      return dv.getUint32(p, true)
    case 11:
      return dv.getInt32(p, true)
    default:
      return 0
  }
}
