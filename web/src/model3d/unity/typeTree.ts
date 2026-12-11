import type { TypeTreeNode } from '../types/unity'
import { BinaryReader, decodeUtf8 } from './binaryReader'
import { COMMON_STRINGS } from './commonStrings'

type PrimitiveReader = (r: BinaryReader) => unknown

const PRIM: Record<string, PrimitiveReader> = {
  bool: (r) => r.u8_() !== 0,
  SInt8: (r) => r.i8(),
  UInt8: (r) => r.u8_(),
  char: (r) => r.u8_(),
  short: (r) => r.i16(),
  SInt16: (r) => r.i16(),
  'unsigned short': (r) => r.u16(),
  UInt16: (r) => r.u16(),
  int: (r) => r.i32(),
  SInt32: (r) => r.i32(),
  'unsigned int': (r) => r.u32(),
  UInt32: (r) => r.u32(),
  'Type*': (r) => r.u32(),
  'long long': (r) => r.i64(),
  SInt64: (r) => r.i64(),
  'unsigned long long': (r) => r.u64(),
  UInt64: (r) => r.u64(),
  FileSize: (r) => r.u64(),
  float: (r) => r.f32(),
  double: (r) => r.f64(),
}

type TypedArrayCtor =
  | Uint8ArrayConstructor
  | Int8ArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Int32ArrayConstructor
  | Uint32ArrayConstructor
  | Float32ArrayConstructor

const TYPED: Record<string, [TypedArrayCtor, number]> = {
  UInt8: [Uint8Array, 1],
  char: [Uint8Array, 1],
  SInt8: [Int8Array, 1],
  bool: [Uint8Array, 1],
  float: [Float32Array, 4],
  int: [Int32Array, 4],
  SInt32: [Int32Array, 4],
  UInt32: [Uint32Array, 4],
  'unsigned int': [Uint32Array, 4],
  SInt16: [Int16Array, 2],
  short: [Int16Array, 2],
  UInt16: [Uint16Array, 2],
  'unsigned short': [Uint16Array, 2],
}

export function readTypeTreeBlob(r: BinaryReader, version: number): TypeTreeNode {
  const n = r.i32()
  const strSize = r.i32()
  const raw: TypeTreeNode[] = []
  for (let i = 0; i < n; i++) {
    const nd: TypeTreeNode = {
      version: r.u16(),
      level: r.u8_(),
      flags: r.u8_(),
      typeOff: r.u32(),
      nameOff: r.u32(),
      size: r.i32(),
      index: r.i32(),
      meta: r.i32(),
      type: '',
      name: '',
      children: [],
    }
    if (version >= 19) r.p += 8
    raw.push(nd)
  }

  const strs = r.bytes(strSize)
  const readStr = (off: number): string => {
    if (off & 0x80000000) {
      const idx = off & 0x7fffffff
      return COMMON_STRINGS[idx] ?? String(idx)
    }
    let e = off
    while (strs[e] !== 0) e++
    return decodeUtf8(strs.subarray(off, e))
  }

  for (const nd of raw) {
    nd.type = readStr(nd.typeOff)
    nd.name = readStr(nd.nameOff)
  }

  const stack: TypeTreeNode[] = []
  for (const nd of raw) {
    nd.children = []
    while (stack.length && stack[stack.length - 1].level >= nd.level) {
      stack.pop()
    }
    if (stack.length) {
      stack[stack.length - 1].children.push(nd)
    }
    stack.push(nd)
  }
  return raw[0]
}

function readArray(r: BinaryReader, arr: TypeTreeNode): unknown {
  const n = r.i32()
  const elem = arr.children[1]
  const tp = TYPED[elem.type]
  if (tp && elem.children.length === 0) {
    const [Ctor, sz] = tp
    const bytes = r.bytes(n * sz)
    if (bytes.buffer instanceof ArrayBuffer && bytes.byteOffset % sz === 0) {
      return new Ctor(bytes.buffer, bytes.byteOffset, n)
    }
    return new Ctor(bytes.slice().buffer, 0, n)
  }
  const out = new Array<unknown>(n)
  if (elem.type === 'pair' && elem.children.length === 2) {
    for (let i = 0; i < n; i++) {
      out[i] = [readTypeTree(r, elem.children[0]), readTypeTree(r, elem.children[1])]
    }
  } else {
    for (let i = 0; i < n; i++) {
      out[i] = readTypeTree(r, elem)
    }
  }
  return out
}

export function readTypeTree(r: BinaryReader, node: TypeTreeNode): unknown {
  let value: unknown
  let align = (node.meta & 0x4000) !== 0
  const t = node.type
  const prim = PRIM[t]

  if (prim && node.children.length === 0) {
    value = prim(r)
  } else if (t === 'string') {
    const len = r.i32()
    value = decodeUtf8(r.bytes(len))
    if (node.children[0] && (node.children[0].meta & 0x4000) !== 0) {
      align = true
    }
  } else if (t === 'TypelessData') {
    const len = r.i32()
    value = r.bytes(len)
  } else if (
    (node.children.length === 1 && node.children[0].type === 'Array') ||
    (node.flags & 1) !== 0
  ) {
    const arr = (node.flags & 1) !== 0 ? node : node.children[0]
    if ((arr.meta & 0x4000) !== 0) align = true
    value = readArray(r, arr)
  } else if (t === 'pair' && node.children.length === 2) {
    value = [readTypeTree(r, node.children[0]), readTypeTree(r, node.children[1])]
  } else {
    const obj: Record<string, unknown> = {}
    for (const c of node.children) {
      obj[c.name] = readTypeTree(r, c)
    }
    value = obj
  }

  if (align) r.align(4)
  return value
}
