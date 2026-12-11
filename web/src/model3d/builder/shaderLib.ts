import { defaultTransport, type AssetTransport } from '../config'
import type { ShaderPropDef, ShaderVariantData, ShaderVariantKey } from '../types/model'
import { decodeUtf8, lz4Decompress } from '../unity/binaryReader'
import { AssetEnv, CID } from '../unity/serializedFile'
import { pathIdKey } from './math'

const GLES3 = 9
const RUNTIME_KW = new Set(['DIRECTIONAL'])
const IGNORED_KW = new Set([
  'DYNAMICLIGHTMAP_ON',
  'LIGHTMAP_ON',
  'LIGHTMAP_SHADOW_MIXING',
  'DIRLIGHTMAP_COMBINED',
  'SHADOWS_SHADOWMASK',
  'SHADOWS_SCREEN',
  'SHADOWS_DEPTH',
  'SHADOWS_CUBE',
  'INSTANCING_ON',
  'STEREO_INSTANCING_ON',
  'UNITY_SINGLE_PASS_STEREO',
  'STEREO_MULTIVIEW_ON',
  'STEREO_CUBEMAP_RENDER_ON',
  'shadowcaster',
  'FOG_LINEAR',
  'FOG_EXP',
  'FOG_EXP2',
])

export const SKIP_PASSES = new Set([
  'SHADOWCASTER',
  'FORWARDADD',
  'META',
  'DEFERRED',
  'PREPASSBASE',
  'PREPASSFINAL',
  'MOTIONVECTORS',
  'DEPTHONLY',
])

const QUEUE_BASE: Readonly<Record<string, number>> = {
  background: 1000,
  geometry: 2000,
  alphatest: 2450,
  transparent: 3000,
  overlay: 4000,
}

export function parseQueueTag(tag: string | undefined): number {
  if (!tag) return -1
  const m = String(tag)
    .trim()
    .match(/^([A-Za-z]+)?\s*([+-]\s*\d+)?$|^(\d+)$/)
  if (!m) return -1
  if (m[3]) return +m[3]
  const base = QUEUE_BASE[(m[1] || '').toLowerCase()]
  return base === undefined ? -1 : base + (m[2] ? +m[2].replace(/\s/g, '') : 0)
}

export interface UnityShaderFloatProp {
  val: number
  name: string
}

export interface UnityShaderSubProgram {
  m_BlobIndex: number
  m_KeywordIndices: ArrayLike<number>
}

export interface UnityShaderPass {
  m_State: {
    m_Tags?: { tags?: [string, string][] }
    culling: UnityShaderFloatProp
    zWrite: UnityShaderFloatProp
    zTest: UnityShaderFloatProp
    offsetFactor?: UnityShaderFloatProp
    offsetUnits?: UnityShaderFloatProp
    rtBlend0: {
      srcBlend: UnityShaderFloatProp
      destBlend: UnityShaderFloatProp
      srcBlendAlpha: UnityShaderFloatProp
      destBlendAlpha: UnityShaderFloatProp
      blendOp: UnityShaderFloatProp
      colMask: UnityShaderFloatProp
    }
    stencilOp?: {
      comp: UnityShaderFloatProp
      pass: UnityShaderFloatProp
      fail: UnityShaderFloatProp
      zFail: UnityShaderFloatProp
    }
    stencilRef?: UnityShaderFloatProp
    stencilReadMask?: UnityShaderFloatProp
    stencilWriteMask?: UnityShaderFloatProp
  }
  progVertex: {
    m_PlayerSubPrograms?: UnityShaderSubProgram[][]
  }
}

export interface UnityParsedShaderForm {
  m_Name: string
  m_KeywordNames: string[]
  m_PropInfo: {
    m_Props: Array<{
      m_Name: string
      m_Type: number
      'm_DefValue[0]'?: number
      'm_DefValue[1]'?: number
      'm_DefValue[2]'?: number
      'm_DefValue[3]'?: number
      m_DefTexture?: { m_DefaultName: string }
    }>
  }
  m_SubShaders: Array<{
    m_Tags?: { tags?: [string, string][] }
    m_Passes: UnityShaderPass[]
  }>
}

interface RawUnityShaderAsset {
  platforms: ArrayLike<number>
  m_ParsedForm: UnityParsedShaderForm
  compressedBlob: Uint8Array
  offsets: Array<ArrayLike<number> | number>
  compressedLengths: Array<ArrayLike<number> | number>
  decompressedLengths: Array<ArrayLike<number> | number>
}

export interface ShaderRecord {
  name: string
  pf: UnityParsedShaderForm
  blob: Uint8Array
  offs: ArrayLike<number> | number
  cl: ArrayLike<number> | number
  dl: ArrayLike<number> | number
  segs: Uint8Array[] | null
}

function toNumArray(v: ArrayLike<number> | number): number[] {
  return typeof v === 'number' ? [v] : Array.from(v)
}

function splitAndPatchGlsl(src: string): [string, string] | null {
  const m = src.match(
    /#ifdef VERTEX\s*\n([\s\S]*?)\n#endif\s*\n#ifdef FRAGMENT\s*\n([\s\S]*)\n#endif\s*$/,
  )
  if (!m) return null
  const patch = (x: string) =>
    x
      .replace('#define HLSLCC_ENABLE_UNIFORM_BUFFERS 1', '#define HLSLCC_ENABLE_UNIFORM_BUFFERS 0')
      .replace(
        '#define UNITY_SUPPORTS_UNIFORM_LOCATION 1',
        '#define UNITY_SUPPORTS_UNIFORM_LOCATION 0',
      )
      .trim() + '\n'
  return [patch(m[1]), patch(m[2])]
}

export function pickShaderVariant(
  s: ShaderRecord,
  pass: UnityShaderPass,
  matKeywords: string[],
): UnityShaderSubProgram | null {
  const names = s.pf.m_KeywordNames
  const ps = pass.progVertex.m_PlayerSubPrograms
  const progs = ps && ps[0] && ps[0].length ? ps[0] : []
  const want = new Set([...matKeywords, ...RUNTIME_KW].filter((k) => !IGNORED_KW.has(k)))
  let best: UnityShaderSubProgram | null = null
  let bestScore: [number, number, number] | null = null

  for (const p of progs) {
    let ks = new Set(
      Array.from(p.m_KeywordIndices)
        .filter((k) => k < names.length)
        .map((k) => names[k]),
    )
    const pen = [...ks].some((k) => IGNORED_KW.has(k)) ? 100 : 0
    ks = new Set([...ks].filter((k) => !IGNORED_KW.has(k)))
    let diff = 0
    for (const k of want) if (!ks.has(k)) diff++
    for (const k of ks) if (!want.has(k)) diff++
    const score: [number, number, number] = [pen, diff, ks.size]
    if (
      !bestScore ||
      score[0] < bestScore[0] ||
      (score[0] === bestScore[0] &&
        (score[1] < bestScore[1] || (score[1] === bestScore[1] && score[2] < bestScore[2])))
    ) {
      best = p
      bestScore = score
    }
  }
  return best
}

const VERTEX_NEEDLE = [0x23, 0x69, 0x66, 0x64, 0x65, 0x66, 0x20, 0x56, 0x45, 0x52, 0x54, 0x45, 0x58] // "#ifdef VERTEX"

export class ShaderLib {
  readonly shaders = new Map<string, ShaderRecord>()
  readonly files = new Map<string, ShaderVariantData>()

  /** `transport` 缺省是浏览器的 fetch；脚本、测试可以换成别的来源 */
  static async load(
    url: string,
    options: { transport?: AssetTransport; signal?: AbortSignal } = {},
  ): Promise<ShaderLib> {
    const env = new AssetEnv()
    env.addBundle(await (options.transport ?? defaultTransport).fetchBinary(url, options.signal))
    const lib = new ShaderLib()
    for (const o of env.objects()) {
      if (o.classID !== CID.Shader) continue
      const t = env.read<RawUnityShaderAsset>(o)
      const pi = Array.from(t.platforms).indexOf(GLES3)
      if (pi < 0) continue
      lib.shaders.set(pathIdKey(o.pathID), {
        name: t.m_ParsedForm.m_Name,
        pf: t.m_ParsedForm,
        blob: t.compressedBlob,
        offs: t.offsets[pi],
        cl: t.compressedLengths[pi],
        dl: t.decompressedLengths[pi],
        segs: null,
      })
    }
    return lib
  }

  private segments(s: ShaderRecord): Uint8Array[] {
    if (!s.segs) {
      const offs = toNumArray(s.offs)
      const cl = toNumArray(s.cl)
      const dl = toNumArray(s.dl)
      s.segs = offs.map((o, i) => lz4Decompress(s.blob.subarray(o, o + cl[i]), dl[i]))
    }
    return s.segs
  }

  private extractSource(s: ShaderRecord, blobIndex: number): [string, string] | null {
    const segs = this.segments(s)
    const d = segs[0]
    const dv = new DataView(d.buffer, d.byteOffset, d.byteLength)
    const off = dv.getInt32(4 + 12 * blobIndex, true)
    const len = dv.getInt32(8 + 12 * blobIndex, true)
    const seg = dv.getInt32(12 + 12 * blobIndex, true)
    const entry = (segs[seg] || d).subarray(off, off + len)

    let idx = -1
    outer: for (let k = 0; k + VERTEX_NEEDLE.length <= entry.length; k++) {
      for (let j = 0; j < VERTEX_NEEDLE.length; j++) {
        if (entry[k + j] !== VERTEX_NEEDLE[j]) continue outer
      }
      idx = k
      break
    }
    if (idx < 0) return null

    const edv = new DataView(entry.buffer, entry.byteOffset, entry.byteLength)
    const ln = idx >= 4 ? edv.getInt32(idx - 4, true) : -1
    let src = ln > 0 && ln <= entry.length - idx ? entry.subarray(idx, idx + ln) : entry.subarray(idx)
    const z = src.indexOf(0)
    if (z > 0 && !(ln > 0)) src = src.subarray(0, z)
    return splitAndPatchGlsl(decodeUtf8(src))
  }

  /**
   * Extracts and caches a shader variant JSON descriptor, returning its cache key
   * （键是变体在这份库里的名字，见 `ShaderVariantKey`）
   */
  variant(s: ShaderRecord, blobIndex: number): ShaderVariantKey | null {
    const key = `${s.name.replace(/\//g, '_')}_${blobIndex}.json` as ShaderVariantKey
    if (this.files.has(key)) return key
    const r = this.extractSource(s, blobIndex)
    if (!r) return null
    const [vs, fs] = r
    const uniforms = [
      ...new Set(
        [...(vs + '\n' + fs).matchAll(/uniform\s+(?:(?:lowp|mediump|highp)\s+)?\w+\s+(\w+)/g)].map(
          (m) => m[1],
        ),
      ),
    ].sort()
    const props: Record<string, ShaderPropDef> = {}
    for (const p of s.pf.m_PropInfo.m_Props) {
      props[p.m_Name] = {
        type: p.m_Type,
        value: [
          p['m_DefValue[0]'] ?? 0,
          p['m_DefValue[1]'] ?? 0,
          p['m_DefValue[2]'] ?? 0,
          p['m_DefValue[3]'] ?? 0,
        ],
        tex: p.m_DefTexture ? p.m_DefTexture.m_DefaultName : null,
      }
    }
    this.files.set(key, { shader: s.name, blob: blobIndex, vs, fs, uniforms, props })
    return key
  }
}
