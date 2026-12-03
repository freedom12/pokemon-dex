export type Vec3 = [number, number, number]
export type Quat = [number, number, number, number]
export type Mat4Rows = [
  [number, number, number, number],
  [number, number, number, number],
  [number, number, number, number],
  [number, number, number, number],
]

/** Unity (left-handed) -> Three.js (right-handed) position mirror on X */
export function convPos(v: Vec3): Vec3 {
  return [-v[0], v[1], v[2]]
}

/** Unity (left-handed) -> Three.js (right-handed) quaternion mirror on X */
export function convQuat(q: Quat): Quat {
  return [q[0], -q[1], -q[2], q[3]]
}

export function mat44FromUnity(m: Record<string, number>): Mat4Rows {
  const rows: number[][] = []
  for (let i = 0; i < 4; i++) {
    const row: number[] = []
    for (let j = 0; j < 4; j++) {
      row.push(m[`e${i}${j}`] ?? 0)
    }
    rows.push(row)
  }
  return rows as Mat4Rows
}

/** S * M * S with S = diag(-1, 1, 1, 1) */
export function mirrorMat(M: Mat4Rows): Mat4Rows {
  const s = [-1, 1, 1, 1]
  return M.map((row, i) => row.map((v, j) => v * s[i] * s[j])) as Mat4Rows
}

export function quatMul(a: Quat, b: Quat): Quat {
  const [x1, y1, z1, w1] = a
  const [x2, y2, z2, w2] = b
  return [
    w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
    w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
    w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
    w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
  ]
}

const ROT_ORDERS = ['XYZ', 'XZY', 'YZX', 'YXZ', 'ZXY', 'ZYX'] as const

export function eulerToQuat(ex: number, ey: number, ez: number, order: number): Quat {
  const seq = ROT_ORDERS[order >= 0 && order < 6 ? order : 4]
  const ang = [(ex * Math.PI) / 180, (ey * Math.PI) / 180, (ez * Math.PI) / 180]
  let q: Quat | null = null
  for (const ch of seq) {
    const a = 'XYZ'.indexOf(ch)
    const qa: Quat = [0, 0, 0, Math.cos(ang[a] / 2)]
    qa[a] = Math.sin(ang[a] / 2)
    q = q ? quatMul(qa, q) : qa
  }
  return q ?? [0, 0, 0, 1]
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    }
    t[n] = c >>> 0
  }
  return t
})()

const textEncoder = new TextEncoder()

export function crc32(str: string): number {
  const b = textEncoder.encode(str)
  let c = 0xffffffff
  for (let i = 0; i < b.length; i++) {
    c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8)
  }
  return (c ^ 0xffffffff) >>> 0
}

/** IEEE 754 binary16 -> number */
export function halfToFloat(h: number): number {
  const s = (h & 0x8000) >> 15
  const e = (h & 0x7c00) >> 10
  const f = h & 0x03ff
  if (e === 0) return (s ? -1 : 1) * Math.pow(2, -14) * (f / 1024)
  if (e === 31) return f ? NaN : s ? -Infinity : Infinity
  return (s ? -1 : 1) * Math.pow(2, e - 15) * (1 + f / 1024)
}

export function pathIdKey(p: bigint | number | undefined): string {
  return String(typeof p === 'bigint' ? p : BigInt(p || 0))
}

/** 4-byte aligned binary buffer builder */
export class BufferBuilder {
  private readonly parts: Uint8Array[] = []
  private size = 0

  add(typed: ArrayBufferView): [offset: number, byteLength: number] {
    if (this.size % 4) {
      const pad = 4 - (this.size % 4)
      this.parts.push(new Uint8Array(pad))
      this.size += pad
    }
    const bytes = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength)
    const off = this.size
    this.parts.push(bytes)
    this.size += bytes.byteLength
    return [off, bytes.byteLength]
  }

  build(): ArrayBuffer {
    const out = new Uint8Array(this.size)
    let p = 0
    for (const b of this.parts) {
      out.set(b, p)
      p += b.byteLength
    }
    return out.buffer
  }
}
