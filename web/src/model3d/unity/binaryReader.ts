const textDecoder = new TextDecoder('utf-8')

export function decodeUtf8(bytes: Uint8Array): string {
  return textDecoder.decode(bytes)
}

/** LZ4 block format decompression */
export function lz4Decompress(src: Uint8Array, outSize: number): Uint8Array {
  const dst = new Uint8Array(outSize)
  let si = 0
  let di = 0
  const n = src.length
  while (si < n) {
    const token = src[si++]
    let lit = token >> 4
    if (lit === 15) {
      let b: number
      do {
        b = src[si++]
        lit += b
      } while (b === 255)
    }
    dst.set(src.subarray(si, si + lit), di)
    si += lit
    di += lit
    if (si >= n) break
    const off = src[si] | (src[si + 1] << 8)
    si += 2
    let ml = token & 15
    if (ml === 15) {
      let b: number
      do {
        b = src[si++]
        ml += b
      } while (b === 255)
    }
    ml += 4
    let from = di - off
    if (off >= ml) {
      dst.copyWithin(di, from, from + ml)
      di += ml
    } else {
      for (let k = 0; k < ml; k++) {
        dst[di++] = dst[from++]
      }
    }
  }
  return di === outSize ? dst : dst.subarray(0, di)
}

export class BinaryReader {
  readonly u8: Uint8Array
  readonly dv: DataView
  p = 0
  le: boolean

  constructor(u8: Uint8Array, little = true) {
    this.u8 = u8
    this.dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength)
    this.le = little
  }

  u8_(): number {
    return this.u8[this.p++]
  }

  i8(): number {
    const v = this.dv.getInt8(this.p)
    this.p += 1
    return v
  }

  u16(): number {
    const v = this.dv.getUint16(this.p, this.le)
    this.p += 2
    return v
  }

  i16(): number {
    const v = this.dv.getInt16(this.p, this.le)
    this.p += 2
    return v
  }

  u32(): number {
    const v = this.dv.getUint32(this.p, this.le)
    this.p += 4
    return v
  }

  i32(): number {
    const v = this.dv.getInt32(this.p, this.le)
    this.p += 4
    return v
  }

  i64(): bigint {
    const v = this.dv.getBigInt64(this.p, this.le)
    this.p += 8
    return v
  }

  u64(): bigint {
    const v = this.dv.getBigUint64(this.p, this.le)
    this.p += 8
    return v
  }

  f32(): number {
    const v = this.dv.getFloat32(this.p, this.le)
    this.p += 4
    return v
  }

  f64(): number {
    const v = this.dv.getFloat64(this.p, this.le)
    this.p += 8
    return v
  }

  bytes(n: number): Uint8Array {
    const b = this.u8.subarray(this.p, this.p + n)
    this.p += n
    return b
  }

  cstr(): string {
    let e = this.p
    while (this.u8[e] !== 0) e++
    const s = decodeUtf8(this.u8.subarray(this.p, e))
    this.p = e + 1
    return s
  }

  align(n = 4): void {
    const r = this.p % n
    if (r) this.p += n - r
  }
}
