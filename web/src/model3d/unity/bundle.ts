import type { UnityBundle, UnityBundleNode } from '../types/unity'
import { BinaryReader, lz4Decompress } from './binaryReader'

function decompressBlock(src: Uint8Array, size: number, comp: number): Uint8Array {
  if (comp === 0) return src
  if (comp === 2 || comp === 3) return lz4Decompress(src, size)
  throw new Error(`Unsupported UnityFS bundle compression: ${comp} (LZMA not implemented)`)
}

/** Reads a UnityFS asset bundle (v7/v8, uncompressed or LZ4/LZ4HC blocks) */
export function readBundle(buf: Uint8Array | ArrayBuffer): UnityBundle {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf)
  const r = new BinaryReader(u8, false)
  const sig = r.cstr()
  if (sig !== 'UnityFS') {
    throw new Error(`Not a UnityFS bundle: ${sig}`)
  }
  const version = r.u32()
  r.cstr() // player version
  r.cstr() // engine version
  r.i64() // bundle size
  const cbi = r.u32()
  const ubi = r.u32()
  const flags = r.u32()
  if (version >= 7) r.align(16)

  const biRaw = flags & 0x80 ? u8.subarray(u8.length - cbi) : r.bytes(cbi)
  const bi = decompressBlock(biRaw, ubi, flags & 0x3f)
  const br = new BinaryReader(bi, false)
  br.p += 16 // uncompressed data hash

  const nBlocks = br.i32()
  const blocks: Array<{ u: number; c: number; f: number }> = []
  for (let i = 0; i < nBlocks; i++) {
    blocks.push({ u: br.u32(), c: br.u32(), f: br.u16() })
  }

  const nNodes = br.i32()
  const nodes: UnityBundleNode[] = []
  for (let i = 0; i < nNodes; i++) {
    const off = Number(br.i64())
    const size = Number(br.i64())
    const f = br.u32()
    const path = br.cstr()
    nodes.push({ off, size, f, path })
  }

  if (flags & 0x200) r.align(16)

  const total = blocks.reduce((acc, b) => acc + b.u, 0)
  const data = new Uint8Array(total)
  let di = 0
  for (const b of blocks) {
    const src = r.bytes(b.c)
    data.set(decompressBlock(src, b.u, b.f & 0x3f), di)
    di += b.u
  }

  const files: Record<string, Uint8Array> = {}
  for (const nd of nodes) {
    files[nd.path] = data.subarray(nd.off, nd.off + nd.size)
  }
  return { files, nodes }
}
