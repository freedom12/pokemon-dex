import type { SerializedTypeInfo, UnityBundle, UnityPPtr } from '../types/unity'
import { BinaryReader } from './binaryReader'
import { readBundle } from './bundle'
import { readTypeTree, readTypeTreeBlob } from './typeTree'

export const CID = {
  GameObject: 1,
  Transform: 4,
  Material: 21,
  MeshRenderer: 23,
  Texture2D: 28,
  MeshFilter: 33,
  Mesh: 43,
  Shader: 48,
  TextAsset: 49,
  AnimationClip: 74,
  Animator: 95,
  MonoBehaviour: 114,
  SkinnedMeshRenderer: 137,
  AssetBundle: 142,
} as const

export interface SerializedObjectRef {
  file: SerializedFile
  pathID: bigint
  start: number
  size: number
  type: SerializedTypeInfo
  classID: number
  cachedValue?: unknown
}

function readSerializedType(
  r: BinaryReader,
  version: number,
  typeTreeOn: boolean,
  isRef: boolean,
): SerializedTypeInfo {
  const t: SerializedTypeInfo = {
    classID: r.i32(),
    scriptTypeIndex: 0,
  }
  r.u8_() // isStrippedType
  t.scriptTypeIndex = r.i16()
  if (isRef || t.classID === CID.MonoBehaviour) r.p += 16 // script id
  r.p += 16 // old type hash
  if (typeTreeOn) {
    t.nodes = readTypeTreeBlob(r, version)
    if (version >= 21) {
      if (isRef) {
        r.cstr()
        r.cstr()
        r.cstr()
      } else {
        const n = r.i32()
        r.p += 4 * n
      }
    }
  }
  return t
}

export class SerializedFile {
  readonly name: string
  readonly env: AssetEnv
  readonly version: number
  readonly unityVersion: string
  readonly platform: number
  readonly types: SerializedTypeInfo[] = []
  readonly objects = new Map<bigint, SerializedObjectRef>()
  readonly objectList: SerializedObjectRef[] = []
  readonly externals: string[] = []
  private readonly u8: Uint8Array
  private readonly le: boolean

  constructor(name: string, u8: Uint8Array, env: AssetEnv) {
    this.name = name
    this.env = env
    const r = new BinaryReader(u8, false)
    r.u32()
    r.u32()
    const version = r.u32()
    r.u32()
    this.version = version
    if (version < 22) {
      throw new Error(`SerializedFile version ${version} is not supported`)
    }
    const endian = r.u8_()
    r.p += 3
    r.u32()
    r.i64()
    const dataOffset = Number(r.i64())
    r.i64()
    r.le = endian === 0
    this.unityVersion = r.cstr()
    this.platform = r.i32()

    const typeTreeOn = r.u8_() !== 0
    const typeCount = r.i32()
    for (let i = 0; i < typeCount; i++) {
      this.types.push(readSerializedType(r, version, typeTreeOn, false))
    }

    const objCount = r.i32()
    for (let i = 0; i < objCount; i++) {
      r.align(4)
      const pathID = r.i64()
      const start = Number(r.i64()) + dataOffset
      const size = r.u32()
      const typeIdx = r.i32()
      const t = this.types[typeIdx]
      const obj: SerializedObjectRef = {
        file: this,
        pathID,
        start,
        size,
        type: t,
        classID: t.classID,
      }
      this.objects.set(pathID, obj)
      this.objectList.push(obj)
    }

    const scriptCount = r.i32()
    for (let i = 0; i < scriptCount; i++) {
      r.i32()
      r.align(4)
      r.i64()
    }

    const extCount = r.i32()
    for (let i = 0; i < extCount; i++) {
      r.cstr()
      r.p += 16
      r.i32()
      this.externals.push(r.cstr())
    }

    this.u8 = u8
    this.le = r.le
  }

  read<T = Record<string, unknown>>(obj: SerializedObjectRef): T {
    if (obj.cachedValue !== undefined) return obj.cachedValue as T
    if (!obj.type.nodes) {
      throw new Error(`TypeTree missing for classID ${obj.classID}`)
    }
    const r = new BinaryReader(this.u8.subarray(obj.start, obj.start + obj.size), this.le)
    obj.cachedValue = readTypeTree(r, obj.type.nodes)
    return obj.cachedValue as T
  }

  /** Resolves a Unity PPtr { m_FileID, m_PathID } into its object descriptor */
  resolve(pptr: UnityPPtr | null | undefined): SerializedObjectRef | null {
    if (!pptr) return null
    const pid = typeof pptr.m_PathID === 'bigint' ? pptr.m_PathID : BigInt(pptr.m_PathID || 0)
    if (pid === 0n) return null
    if (pptr.m_FileID) {
      const ext = this.externals[pptr.m_FileID - 1]
      const targetFile = ext ? this.env.fileByExternal(ext) : null
      return targetFile?.objects.get(pid) ?? null
    }
    return this.objects.get(pid) ?? null
  }
}

export class AssetEnv {
  readonly files = new Map<string, SerializedFile>()
  readonly resources = new Map<string, Uint8Array>()

  addBundle(buf: Uint8Array | ArrayBuffer): UnityBundle {
    const bundle = readBundle(buf)
    for (const [path, data] of Object.entries(bundle.files)) {
      const key = path.toLowerCase()
      if (/\.res[s]?$/.test(key)) {
        this.resources.set(key, data)
        continue
      }
      const sf = new SerializedFile(path, data, this)
      this.files.set(key, sf)
    }
    return bundle
  }

  fileByExternal(ext: string): SerializedFile | null {
    const k = ext.toLowerCase().split('/').pop() ?? ''
    return this.files.get(k) ?? null
  }

  resource(path: string): Uint8Array | null {
    const k = path.toLowerCase().split('/').pop() ?? ''
    return this.resources.get(k) ?? null
  }

  *objects(): Generator<SerializedObjectRef> {
    for (const f of this.files.values()) {
      yield* f.objectList
    }
  }

  read<T = Record<string, unknown>>(obj: SerializedObjectRef): T {
    return obj.file.read<T>(obj)
  }
}
