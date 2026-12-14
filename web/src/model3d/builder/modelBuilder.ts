import { defaultTransport, type AssetTransport } from '../config'
import { ASTC_FORMATS, decodeASTC } from '../texture/astc'
import type { AnimationData, AnimationTrackData, AnimatorLayerData, AttributeRef, BuildProblem, BuiltModel, CatalogModelEntry, DecodedTextureBuffer, MaterialData, MaterialPassData, MaterialTexSlot, MeshData, ModelData, ModelNodeData, SkinData, SubmeshData, TextureInfo, TransparentClusterData, ShaderPropertyDriver, ShaderVariantData, ShaderVariantKey, VisDriverData } from '../types/model'
import type { UnityPPtr } from '../types/unity'
import { AssetEnv, CID, type SerializedObjectRef } from '../unity/serializedFile'
import { decodeClip, type UnityAnimationClipAsset } from './clipDecoder'
import {
  BufferBuilder,
  crc32,
  mat44FromUnity,
  pathIdKey,
} from './math'
import { mirrorMatrix, mirrorPoint, mirrorPositions, mirrorQuat, mirrorTangents } from './space'
import { ATTRIBUTE } from '../vertexAttributes'
import { decodeMesh, type UnityMeshAsset } from './meshDecoder'
import {
  parseQueueTag,
  pickShaderVariant,
  SKIP_PASSES,
  type ShaderLib,
  type UnityShaderFloatProp,
} from './shaderLib'

interface UnityVec3 {
  x: number
  y: number
  z: number
}
interface UnityQuat {
  x: number
  y: number
  z: number
  w: number
}
interface UnityColor {
  r: number
  g: number
  b: number
  a: number
}

interface UnityTransformAsset {
  m_Father: UnityPPtr
  m_GameObject: UnityPPtr
  m_LocalPosition: UnityVec3
  m_LocalRotation: UnityQuat
  m_LocalScale: UnityVec3
  m_Children: UnityPPtr[]
}

interface UnityGameObjectAsset {
  m_Name: string
  m_IsActive: boolean | number
}

interface UnityAnimatorAsset {
  m_GameObject: UnityPPtr
}

interface UnityTexture2DAsset {
  m_Name: string
  m_Width: number
  m_Height: number
  m_TextureFormat: number
  m_ColorSpace: number
  'image data'?: Uint8Array
  m_StreamData?: { path?: string; offset: bigint | number; size: number }
  m_TextureSettings?: {
    m_WrapMode?: number
    m_WrapU?: number
    m_WrapV?: number
    m_FilterMode?: number
  }
}

interface UnityMaterialAsset {
  m_Name: string
  m_Shader: UnityPPtr
  m_CustomRenderQueue?: number
  m_ValidKeywords?: string[]
  m_ShaderKeywords?: string
  m_SavedProperties: {
    m_Floats: [string, number][]
    m_Ints?: [string, number][]
    m_Colors: [string, UnityColor][]
    m_TexEnvs: [
      string,
      {
        m_Texture: UnityPPtr
        m_Scale: { x: number; y: number }
        m_Offset: { x: number; y: number }
      },
    ][]
    /**
     * `Material.SetMatrix` 的值。这批资源的 Unity 里根本没有这个字段（`m_SavedProperties` 只有
     * TexEnvs / Ints / Floats / Colors），所以实际解出来基本总是空的；留着是为了将来别的包带上它时不被静默丢掉。
     */
    m_Matrices?: [string, Record<string, unknown>][]
  }
}

interface UnityMeshFilterAsset {
  m_GameObject: UnityPPtr
  m_Mesh: UnityPPtr
}

interface UnityRendererAsset {
  m_GameObject: UnityPPtr
  m_Enabled?: boolean | number
  m_Mesh?: UnityPPtr
  m_Materials?: UnityPPtr[]
  m_Bones?: UnityPPtr[]
  m_RootBone?: UnityPPtr
  m_AABB?: { m_Center?: UnityVec3 }
}

interface UnityMonoBehaviourAsset {
  _materialModifiers?: Array<{
    properties?: Array<{
      textureTransform: UnityPPtr
      overrideTextureTransform?: UnityPPtr
      propertyName: string
      propertyType: number
      uvScale: { x: number; y: number }
    }>
    binders?: Array<{
      renderer: UnityPPtr
      materialIndex: number
    }>
  }>
  _orginTransform?: UnityPPtr
  _rendererVisibilities?: Array<{
    transform: UnityPPtr
    renderer: UnityPPtr
  }>
  _visibilityGroups?: Array<{
    renderers?: UnityPPtr[]
  }>
  _transparentClusters?: Array<{
    node?: UnityPPtr
    renderers?: UnityPPtr[]
  }>
  _loopLayerIndex?: number
  layers?: Array<{
    layerName: string
    layerIndex: number
    defaultWeight?: number
    defaultState?: { name: string }
    states?: Array<{ name: string; clip: UnityPPtr }>
  }>
}

interface PendingLayer {
  name: string
  index: number
  weight: number
  default: string | null
  states: Array<{ name: string; clipKey: string | null }>
}

/** 一个能塞进 `BuildProblem` 的说明 */
const message = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 构建一个模型要的输入：目录里的一条、包所在目录、共享着色器库，和字节从哪来 */
export interface BuildModelOptions {
  entry: CatalogModelEntry
  /** 模型包所在的目录（`…/bundles/`），后面接 `entry.path` 与 `entry.deps` */
  bundlesBaseUrl: string
  /** 共享着色器库：材质变体从这里取 */
  shaders: ShaderLib
  /** 取字节的方式；缺省是浏览器的 fetch */
  transport?: AssetTransport
  signal?: AbortSignal
}

/**
 * Fetches a model bundle + dependencies and builds a renderer-ready BuiltModel.
 */
export async function buildModel(options: BuildModelOptions): Promise<BuiltModel> {
  const { entry, bundlesBaseUrl, shaders: lib, transport = defaultTransport, signal } = options
  const env = new AssetEnv()
  /** 能跳过、但值得让人知道的问题：贴图解不开、动作读不出来、pass 找不到变体 */
  const problems: BuildProblem[] = []
  const bufs = await Promise.all(
    [entry.path, ...entry.deps].map((p) => transport.fetchBinary(bundlesBaseUrl + p, signal)),
  )
  for (const b of bufs) env.addBundle(b)

  const objs = [...env.objects()]
  const rd = <T>(o: SerializedObjectRef) => env.read<T>(o)
  const resolve = (o: SerializedObjectRef, pptr: UnityPPtr | null | undefined) =>
    o.file.resolve(pptr)
  const keyOf = (o: SerializedObjectRef) => `${o.file.name}:${pathIdKey(o.pathID)}`

  // ---------------- skeleton
  const trs = objs.filter((o) => o.classID === CID.Transform)
  const roots = trs.filter((o) => {
    const t = rd<UnityTransformAsset>(o)
    return !resolve(o, t.m_Father)
  })

  const nodes: ModelNodeData[] = []
  const nodeGoKeys: Array<string | null> = []
  const nodeOf = new Map<string, number>()

  const addNode = (o: SerializedObjectRef, parent: number) => {
    const t = rd<UnityTransformAsset>(o)
    const goO = resolve(o, t.m_GameObject)
    const go = goO ? rd<UnityGameObjectAsset>(goO) : null
    const p = t.m_LocalPosition
    const r = t.m_LocalRotation
    const s = t.m_LocalScale
    const me = nodes.length
    nodeOf.set(keyOf(o), me)
    nodes.push({
      name: go ? go.m_Name : 'node',
      parent,
      pos: mirrorPoint([p.x, p.y, p.z]),
      rot: mirrorQuat([r.x, r.y, r.z, r.w]),
      scl: [s.x, s.y, s.z],
      active: go ? !!go.m_IsActive : true,
    })
    nodeGoKeys.push(goO ? keyOf(goO) : null)
    for (const c of t.m_Children) {
      const co = resolve(o, c)
      if (co && co.classID === CID.Transform) addNode(co, me)
    }
  }
  for (const r of roots) addNode(r, -1)

  const nodeForTransform = (
    o: SerializedObjectRef,
    pptr: UnityPPtr | null | undefined,
  ): number | undefined => {
    const t = resolve(o, pptr)
    return t ? nodeOf.get(keyOf(t)) : undefined
  }
  const goNode = new Map<string, number>()
  nodeGoKeys.forEach((k, i) => {
    if (k) goNode.set(k, i)
  })

  let animRoot = 0
  for (const o of objs) {
    if (o.classID !== CID.Animator) continue
    const a = rd<UnityAnimatorAsset>(o)
    const g = resolve(o, a.m_GameObject)
    if (g) {
      const idx = goNode.get(keyOf(g))
      if (idx !== undefined) animRoot = idx
    }
  }

  const pathOfHash = new Map<number, number>()
  const walk = (i: number, path: string) => {
    pathOfHash.set(crc32(path), i)
    nodes.forEach((n, j) => {
      if (n.parent === i) walk(j, path ? `${path}/${n.name}` : n.name)
    })
  }
  walk(animRoot, '')

  const bb = new BufferBuilder()
  const textures = new Map<string, DecodedTextureBuffer>()

  // ---------------- textures
  const texDone = new Map<string, TextureInfo | null>()
  const exportTex = (to: SerializedObjectRef): TextureInfo | null => {
    const k = keyOf(to)
    if (texDone.has(k)) return texDone.get(k) ?? null
    const t = rd<UnityTexture2DAsset>(to)
    let info: TextureInfo | null = null
    try {
      let data = t['image data']
      const sd = t.m_StreamData
      if ((!data || !data.length) && sd?.path) {
        const res = env.resource(sd.path)
        if (res) {
          const off = Number(sd.offset)
          data = res.subarray(off, off + sd.size)
        }
      }
      const fmt = ASTC_FORMATS[t.m_TextureFormat]
      if (!fmt || !data) throw new Error(`Unsupported texture format ${t.m_TextureFormat}`)
      const rgba = decodeASTC(data, t.m_Width, t.m_Height, fmt[0], fmt[1])
      const ts = t.m_TextureSettings || {}
      const wm = ts.m_WrapMode || 0
      info = {
        file: `tex:${k}`,
        name: t.m_Name,
        w: t.m_Width,
        h: t.m_Height,
        wrapU: ts.m_WrapU ?? wm,
        wrapV: ts.m_WrapV ?? wm,
        filter: ts.m_FilterMode ?? 1,
        srgb: t.m_ColorSpace === 1,
      }
      textures.set(info.file, { rgba, w: t.m_Width, h: t.m_Height })
    } catch (e) {
      problems.push({ kind: 'texture', subject: t.m_Name, message: message(e) })
    }
    texDone.set(k, info)
    return info
  }

  // ---------------- materials
  const materials: MaterialData[] = []
  const matIndex = new Map<string, number>()
  const exportMat = (owner: SerializedObjectRef, pptr: UnityPPtr): number => {
    const mo = resolve(owner, pptr)
    if (!mo) return -1
    const k = keyOf(mo)
    const existing = matIndex.get(k)
    if (existing !== undefined) return existing

    const t = rd<UnityMaterialAsset>(mo)
    const sp = t.m_SavedProperties
    const floats: Record<string, number> = Object.fromEntries(sp.m_Floats)
    const ints: Record<string, number> = Object.fromEntries(sp.m_Ints || [])
    const colors: Record<string, [number, number, number, number]> = Object.fromEntries(
      sp.m_Colors.map(([n, c]) => [n, [c.r, c.g, c.b, c.a]]),
    )
    const texs: Record<string, MaterialTexSlot> = {}
    for (const [n, v] of sp.m_TexEnvs) {
      const to = resolve(mo, v.m_Texture)
      texs[n] = {
        tex: to && to.classID === CID.Texture2D ? exportTex(to) : null,
        st: [v.m_Scale.x, v.m_Scale.y, v.m_Offset.x, v.m_Offset.y],
      }
    }
    // 矩阵属性（`Material.SetMatrix`）：按字号数的叶子节点顺序取，9 或 16 个数才算数（行主序，Unity 的写法）
    const matrices: Record<string, number[]> = {}
    for (const [n, v] of sp.m_Matrices || []) {
      const values = Object.values(v ?? {}).filter((x): x is number => typeof x === 'number')
      if (values.length === 9 || values.length === 16) matrices[n] = values
    }

    let kws = Array.from(t.m_ValidKeywords || [])
    if (!kws.length && t.m_ShaderKeywords) {
      kws = t.m_ShaderKeywords.split(/\s+/).filter(Boolean)
    }

    const s = lib.shaders.get(pathIdKey(t.m_Shader.m_PathID))
    const stateProps = new Set<string>()
    const passes: MaterialPassData[] = []
    if (!s) {
      // 共享着色器库里没有这个材质用的着色器：整个材质不画
      problems.push({ kind: 'shader', subject: t.m_Name, message: '着色器库里没有这个着色器' })
    } else {
      const ss = s.pf.m_SubShaders[0]
      const subTags: Record<string, string> = Object.fromEntries(ss.m_Tags?.tags || [])
      for (const p of ss.m_Passes) {
        const st = p.m_State
        const tags: Record<string, string> = Object.fromEntries(st.m_Tags?.tags || [])
        const lm = (tags.LIGHTMODE || '').toUpperCase()
        if (SKIP_PASSES.has(lm)) continue
        // 这个 pass 在这份数据里没有程序（编辑器里留下的空 pass，例如 MT/GroundEffect1st 的第二个）：
        // 它不是"找不到变体"，而是本来就不画，静默跳过
        const progs = p.progVertex.m_PlayerSubPrograms
        if (!progs?.[0]?.length) continue
        const v = pickShaderVariant(s, p, kws)
        if (!v) {
          // 有程序，但着色器包里没有关键字对得上的变体：这个 pass 不画（和"空 pass"不是一回事，值得报出来）
          problems.push({
            kind: 'shader',
            subject: t.m_Name,
            message: `找不到匹配的着色器变体（pass ${lm || '默认'}）`,
          })
          continue
        }
        const f = lib.variant(s, v.m_BlobIndex)
        if (!f) {
          // 有变体却抽不出源码：这个 pass 不画（值得报出来）
          problems.push({
            kind: 'shader',
            subject: t.m_Name,
            message: `抽不出着色器源码（pass ${lm || '默认'}，blob ${v.m_BlobIndex}）`,
          })
          continue
        }

        const sv = (x: UnityShaderFloatProp): number => {
          const n = x.name
          if (n && n !== '<noninit>') {
            stateProps.add(n)
            if (n in floats) return floats[n]
            if (n in ints) return ints[n]
          }
          return x.val
        }
        const rb = st.rtBlend0
        const so = st.stencilOp
        const stencil = so
          ? {
              comp: sv(so.comp),
              pass: sv(so.pass),
              fail: sv(so.fail),
              zFail: sv(so.zFail),
              ref: st.stencilRef ? sv(st.stencilRef) : 0,
              readMask: st.stencilReadMask ? sv(st.stencilReadMask) : 255,
              writeMask: st.stencilWriteMask ? sv(st.stencilWriteMask) : 255,
            }
          : null
        passes.push({
          shader: f,
          lightMode: lm,
          cull: sv(st.culling),
          zWrite: sv(st.zWrite),
          zTest: sv(st.zTest),
          src: sv(rb.srcBlend),
          dst: sv(rb.destBlend),
          srcA: sv(rb.srcBlendAlpha),
          dstA: sv(rb.destBlendAlpha),
          blendOp: sv(rb.blendOp),
          colMask: sv(rb.colMask),
          stencil,
          queue: parseQueueTag(tags.QUEUE || subTags.QUEUE),
          offsetFactor: st.offsetFactor ? sv(st.offsetFactor) : 0,
          offsetUnits: st.offsetUnits ? sv(st.offsetUnits) : 0,
        })
      }
    }

    // 有着色器却一个 pass 都没画成：这个材质画不出来，值得报出来（模型会缺一块）
    if (s && !passes.length) {
      problems.push({ kind: 'shader', subject: t.m_Name, message: '这个材质一个 pass 都没能画（模型会缺部件）' })
    }

    for (const [n, v] of Object.entries(ints)) floats[n] = Number(v)
    materials.push({
      name: t.m_Name,
      shaderName: s ? s.name : null,
      keywords: kws,
      queue: t.m_CustomRenderQueue ?? -1,
      floats,
      colors,
      textures: texs,
      ...(stateProps.size ? { stateProps: [...stateProps] } : {}),
      ...(Object.keys(matrices).length ? { matrices } : {}),
      passes,
    })
    const idx = materials.length - 1
    matIndex.set(k, idx)
    return idx
  }

  // ---------------- meshes
  const meshFilters = new Map<string, [SerializedObjectRef, UnityMeshFilterAsset]>()
  for (const o of objs) {
    if (o.classID !== CID.MeshFilter) continue
    const mf = rd<UnityMeshFilterAsset>(o)
    const g = resolve(o, mf.m_GameObject)
    if (g) meshFilters.set(keyOf(g), [o, mf])
  }

  const meshesOut: MeshData[] = []
  const rendererIndex = new Map<string, number>()
  let totalTris = 0

  for (const ro of objs.filter(
    (o) => o.classID === CID.SkinnedMeshRenderer || o.classID === CID.MeshRenderer,
  )) {
    const r = rd<UnityRendererAsset>(ro)
    const g = resolve(ro, r.m_GameObject)
    let meshO: SerializedObjectRef | null = null
    if (ro.classID === CID.SkinnedMeshRenderer) {
      meshO = resolve(ro, r.m_Mesh)
    } else if (g) {
      const mf = meshFilters.get(keyOf(g))
      if (mf) meshO = resolve(mf[0], mf[1].m_Mesh)
    }
    if (!meshO) continue
    const mesh = rd<UnityMeshAsset>(meshO)
    const h = decodeMesh(mesh, env)
    if (!h.pos) continue

    const nv = h.nv
    const attrs: Record<string, AttributeRef> = {}
    attrs[ATTRIBUTE.position] = [3, ...bb.add(mirrorPositions(h.pos.data, nv, h.pos.dim))]
    if (h.nrm) attrs[ATTRIBUTE.normal] = [3, ...bb.add(mirrorPositions(h.nrm.data, nv, h.nrm.dim))]
    if (h.tan) attrs[ATTRIBUTE.tangent] = [4, ...bb.add(mirrorTangents(h.tan.data, nv))]
    if (h.col) attrs[ATTRIBUTE.color] = [h.col.dim, ...bb.add(h.col.data)]
    h.uv.forEach((u, i) => {
      if (u) attrs[ATTRIBUTE.texcoord(i)] = [u.dim, ...bb.add(u.data)]
    })

    let skin: SkinData | null = null
    const bonesP = r.m_Bones || []
    if (
      ro.classID === CID.SkinnedMeshRenderer &&
      (h.bw || h.bi) &&
      bonesP.length &&
      mesh.m_BindPose.length
    ) {
      const bones = bonesP.map((b) => {
        const n = nodeForTransform(ro, b)
        return n === undefined ? -1 : n
      })
      const binds = mesh.m_BindPose.slice(0, bones.length).map((bp) => mirrorMatrix(mat44FromUnity(bp)))
      const bi = new Float32Array(nv * 4)
      const bw = new Float32Array(nv * 4)
      for (let v = 0; v < nv; v++) {
        let sum = 0
        for (let k = 0; k < 4; k++) {
          const idx = h.bi && k < h.bi.dim ? h.bi.data[v * h.bi.dim + k] : 0
          bi[v * 4 + k] = Math.min(Math.max(idx, 0), bones.length - 1)
          const w = h.bw ? (k < h.bw.dim ? h.bw.data[v * h.bw.dim + k] : 0) : k === 0 ? 1 : 0
          bw[v * 4 + k] = w
          sum += w
        }
        if (sum === 0) {
          bw[v * 4] = 1
          sum = 1
        }
        for (let k = 0; k < 4; k++) bw[v * 4 + k] /= sum
      }
      attrs[ATTRIBUTE.skinIndex] = [4, ...bb.add(bi)]
      attrs[ATTRIBUTE.skinWeight] = [4, ...bb.add(bw)]
      skin = {
        bones: bones.map((b) => Math.max(b, 0)),
        boneInverses: binds.map((M) => {
          const a: number[] = []
          for (let c = 0; c < 4; c++) {
            for (let rr = 0; rr < 4; rr++) a.push(M[rr][c])
          }
          return a
        }),
      }
    }

    const subs: SubmeshData[] = []
    const mats = r.m_Materials || []
    h.subs.forEach((tri, si) => {
      if (!tri || !tri.length) return
      const flipped = new Uint32Array(tri.length)
      for (let i = 0; i < tri.length; i += 3) {
        flipped[i] = tri[i]
        flipped[i + 1] = tri[i + 2]
        flipped[i + 2] = tri[i + 1]
      }
      totalTris += tri.length / 3
      const mi = mats.length ? exportMat(ro, mats[Math.min(si, mats.length - 1)]) : -1
      if (nv <= 65535) {
        subs.push({
          index: bb.add(Uint16Array.from(flipped)),
          indexType: 'u16',
          count: tri.length,
          material: mi,
          slot: si,
        })
      } else {
        subs.push({
          index: bb.add(flipped),
          indexType: 'u32',
          count: tri.length,
          material: mi,
          slot: si,
        })
      }
    })
    if (mats.length > h.subs.length && subs.length) {
      mats.slice(h.subs.length).forEach((m, k) => {
        const last = subs[subs.length - 1]
        subs.push({
          ...last,
          material: exportMat(ro, m),
          slot: h.subs.length + k,
        })
      })
    }

    const ab = skin && r.m_AABB ? r.m_AABB : mesh.m_LocalAABB
    // 排序用的中心也在 three 空间：它是 Unity 的本地包围盒中心镜像过来的
    const sortCenter: [number, number, number] = ab?.m_Center
      ? mirrorPoint([ab.m_Center.x, ab.m_Center.y, ab.m_Center.z])
      : [0, 0, 0]

    rendererIndex.set(keyOf(ro), meshesOut.length)
    meshesOut.push({
      name: mesh.m_Name,
      node: g ? (goNode.get(keyOf(g)) ?? 0) : 0,
      enabled: r.m_Enabled !== 0 && r.m_Enabled !== false,
      vertexCount: nv,
      attributes: attrs,
      submeshes: subs,
      skin,
      rootBone: skin ? (nodeForTransform(ro, r.m_RootBone) ?? -1) : -1,
      sortCenter,
    })
  }
  if (!meshesOut.length) throw new Error('No meshes found in model bundle')

  // ---------------- game scripts (shader properties / visibility / cluster / animator layers)
  const shaderDrivers: ShaderPropertyDriver[] = []
  const visDrivers: VisDriverData[] = []
  const visibilityGroups: number[][] = []
  const pendingLayers: PendingLayer[] = []
  const clusters: TransparentClusterData[] = []
  const clipStateName = new Map<string, string>()
  let originNode = -1
  let loopLayerIndex = -1

  for (const o of objs) {
    if (o.classID !== CID.MonoBehaviour) continue
    let t: UnityMonoBehaviourAsset
    try {
      t = rd<UnityMonoBehaviourAsset>(o)
    } catch (e) {
      // 读不出来的游戏脚本对象：材质驱动、可见性、透明簇都跟着少一份
      problems.push({ kind: 'monoBehaviour', subject: pathIdKey(o.pathID), message: message(e) })
      continue
    }
    for (const mm of t._materialModifiers || []) {
      for (const prop of mm.properties || []) {
        const n = nodeForTransform(o, prop.textureTransform)
        if (n === undefined) continue
        const on = prop.overrideTextureTransform ? nodeForTransform(o, prop.overrideTextureTransform) : undefined
        for (const b of mm.binders || []) {
          const rO = resolve(o, b.renderer)
          const mi = rO ? rendererIndex.get(keyOf(rO)) : undefined
          if (mi === undefined) continue
          shaderDrivers.push({
            mesh: mi,
            slot: b.materialIndex,
            property: prop.propertyName,
            propertyType: prop.propertyType,
            node: n,
            overrideNode: on ?? -1,
            uvScale: [prop.uvScale.x, prop.uvScale.y],
          })
        }
      }
    }
    if (originNode < 0 && t._orginTransform) {
      const on = nodeForTransform(o, t._orginTransform)
      if (on !== undefined) originNode = on
    }
    if (typeof t._loopLayerIndex === 'number') loopLayerIndex = t._loopLayerIndex
    for (const rv of t._rendererVisibilities || []) {
      const n = nodeForTransform(o, rv.transform)
      const rO = resolve(o, rv.renderer)
      const mi = rO ? rendererIndex.get(keyOf(rO)) : undefined
      if (n !== undefined && mi !== undefined) visDrivers.push({ mesh: mi, node: n })
    }
    // the game keeps exactly one of these renderer groups on display; a group without renderers keeps its slot
    for (const vg of t._visibilityGroups || []) {
      const list: number[] = []
      for (const rr of vg.renderers || []) {
        const rO = resolve(o, rr)
        const mi = rO ? rendererIndex.get(keyOf(rO)) : undefined
        if (mi !== undefined) list.push(mi)
      }
      visibilityGroups.push(list)
    }
    // the game registers a cluster when its renderer list is not empty; one renderer is enough
    for (const c of t._transparentClusters || []) {
      const list: number[] = []
      for (const rp of c.renderers || []) {
        const rO = resolve(o, rp)
        const mi = rO ? rendererIndex.get(keyOf(rO)) : undefined
        if (mi !== undefined) list.push(mi)
      }
      if (list.length) clusters.push({ node: nodeForTransform(o, c.node) ?? -1, renderers: list })
    }
    for (const L of t.layers || []) {
      const states = (L.states || []).map((st) => {
        const c = resolve(o, st.clip)
        const ck = c ? keyOf(c) : null
        if (ck && !clipStateName.has(ck)) clipStateName.set(ck, st.name)
        return { name: st.name, clipKey: ck }
      })
      pendingLayers.push({
        name: L.layerName,
        index: L.layerIndex,
        weight: L.defaultWeight ?? 1,
        states,
        default: L.defaultState ? L.defaultState.name : null,
      })
    }
  }

  // ---------------- animations
  const animations: AnimationData[] = []
  const clipId = new Map<string, number>()

  for (const o of objs) {
    if (o.classID !== CID.AnimationClip) continue
    const t = rd<UnityAnimationClipAsset>(o)
    let c
    try {
      c = decodeClip(t, pathOfHash)
    } catch (e) {
      problems.push({ kind: 'clip', subject: t.m_Name, message: message(e) })
      continue
    }
    const tracks: AnimationTrackData[] = []
    for (const [ni, tr] of c.tracks) {
      const e: AnimationTrackData = { node: ni }
      const keys: Array<['pos' | 'rot' | 'scl', number]> = [
        ['pos', 3],
        ['rot', 4],
        ['scl', 3],
      ]
      for (const [k, n] of keys) {
        const arr = tr[k]
        if (!arr) continue
        let v = arr
        let constant = true
        for (let i = n; i < v.length && constant; i++) {
          if (Math.abs(v[i] - v[i % n]) > 1e-6) constant = false
        }
        if (constant) v = v.slice(0, n)
        e[k] = bb.add(v)
      }
      tracks.push(e)
    }
    clipId.set(keyOf(o), animations.length)
    animations.push({
      name: t.m_Name,
      state: clipStateName.get(keyOf(o)) || t.m_Name.replace(`${entry.name}_`, ''),
      duration: c.duration,
      frames: c.frames,
      loop: c.loop,
      tracks,
      events: c.events,
    })
  }

  const layers: AnimatorLayerData[] = pendingLayers.map((L) => ({
    name: L.name,
    index: L.index,
    weight: L.weight,
    default: L.default,
    states: L.states.map((st) => ({
      name: st.name,
      clip: st.clipKey && clipId.has(st.clipKey) ? (clipId.get(st.clipKey) ?? -1) : -1,
    })),
  }))

  const model: ModelData = {
    version: 7,
    name: entry.name,
    group: entry.group,
    nodes,
    meshes: meshesOut,
    materials,
    animations,
    layers,
    loopLayerIndex,
    shaderDrivers,
    visDrivers,
    visibilityGroups,
    originNode,
    clusters,
    tris: totalTris,
  }

  // 只带上这个模型用到的变体：共享库里别的模型的东西不该跟着它跨线程走
  const usedShaders = new Set<ShaderVariantKey>()
  for (const m of materials) for (const p of m.passes) usedShaders.add(p.shader)
  const shaders = new Map<ShaderVariantKey, ShaderVariantData>()
  for (const key of usedShaders) {
    const variant = lib.files.get(key)
    if (variant) shaders.set(key, variant)
  }

  return { model, bin: bb.build(), textures, shaders, problems }
}
