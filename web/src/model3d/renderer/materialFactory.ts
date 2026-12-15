import * as THREE from 'three'
import type {
  DecodedTextureBuffer,
  MaterialData,
  MaterialPassData,
  PreparedShader,
  ShaderPropDef,
  TextureInfo,
  UniformTypeInfo,
} from '../types/model'

function makeSolidTexture(
  r: number,
  g: number,
  b: number,
  a: number,
  srgb = false,
): THREE.DataTexture {
  const t = new THREE.DataTexture(new Uint8Array([r, g, b, a]), 1, 1)
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace
  t.needsUpdate = true
  return t
}

export interface DefaultTextures {
  white: THREE.DataTexture
  black: THREE.DataTexture
  gray: THREE.DataTexture
  bump: THREE.DataTexture
  red: THREE.DataTexture
}

/**
 * Creates Unity's built-in fallback textures (note: black has alpha = 0).
 * `gamma` builds the set for the game's Gamma-space original materials: grey stays the raw 128 sentinel instead of
 * being decoded from sRGB.
 */
export function createDefaultTextures(gamma = false): DefaultTextures {
  return {
    white: makeSolidTexture(255, 255, 255, 255),
    black: makeSolidTexture(0, 0, 0, 0),
    gray: makeSolidTexture(128, 128, 128, 128, !gamma),
    bump: makeSolidTexture(128, 128, 255, 255),
    red: makeSolidTexture(255, 0, 0, 255),
  }
}

export function getDefaultTexture(
  defaults: DefaultTextures,
  name: string | null | undefined,
): THREE.DataTexture {
  const key = String(name || '').toLowerCase()
  switch (key) {
    case 'white':
      return defaults.white
    case 'black':
      return defaults.black
    case 'bump':
      return defaults.bump
    case 'red':
      return defaults.red
    default:
      return defaults.gray
  }
}

const WRAP_MODES: readonly THREE.Wrapping[] = [
  THREE.RepeatWrapping,
  THREE.ClampToEdgeWrapping,
  THREE.MirroredRepeatWrapping,
  THREE.ClampToEdgeWrapping,
]

export function createDataTextureFromBuffer(
  info: TextureInfo,
  mem: DecodedTextureBuffer,
  gamma = false,
): THREE.DataTexture {
  const t = new THREE.DataTexture(mem.rgba, mem.w, mem.h, THREE.RGBAFormat)
  t.flipY = false // ASTC rows are already in GL storage order
  // gamma：游戏 Gamma 色彩空间下原版材质直接采样贴图的存储值（不把 sRGB 贴图解码成线性）
  t.colorSpace = !gamma && info.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace
  t.wrapS = WRAP_MODES[info.wrapU] ?? THREE.RepeatWrapping
  t.wrapT = WRAP_MODES[info.wrapV] ?? THREE.RepeatWrapping
  if (info.filter === 0) {
    t.magFilter = THREE.NearestFilter
    t.minFilter = THREE.NearestMipmapNearestFilter
  } else {
    t.magFilter = THREE.LinearFilter
    t.minFilter = THREE.LinearMipmapLinearFilter
  }
  t.generateMipmaps = true
  t.anisotropy = 4
  t.needsUpdate = true
  return t
}

// Unity render state enums -> Three.js constants
const BLEND_FACTORS: readonly THREE.BlendingSrcFactor[] = [
  THREE.ZeroFactor,
  THREE.OneFactor,
  THREE.DstColorFactor,
  THREE.SrcColorFactor,
  THREE.OneMinusDstColorFactor,
  THREE.SrcAlphaFactor,
  THREE.OneMinusSrcColorFactor,
  THREE.DstAlphaFactor,
  THREE.OneMinusDstAlphaFactor,
  THREE.SrcAlphaSaturateFactor,
  THREE.OneMinusSrcAlphaFactor,
]

const DEPTH_FUNCS: Readonly<Record<number, THREE.DepthModes>> = {
  1: THREE.NeverDepth,
  2: THREE.LessDepth,
  3: THREE.EqualDepth,
  4: THREE.LessEqualDepth,
  5: THREE.GreaterDepth,
  6: THREE.NotEqualDepth,
  7: THREE.GreaterEqualDepth,
  8: THREE.AlwaysDepth,
}

const STENCIL_FUNCS: Readonly<Record<number, THREE.StencilFunc>> = {
  1: THREE.NeverStencilFunc,
  2: THREE.LessStencilFunc,
  3: THREE.EqualStencilFunc,
  4: THREE.LessEqualStencilFunc,
  5: THREE.GreaterStencilFunc,
  6: THREE.NotEqualStencilFunc,
  7: THREE.GreaterEqualStencilFunc,
  8: THREE.AlwaysStencilFunc,
}

const STENCIL_OPS: readonly THREE.StencilOp[] = [
  THREE.KeepStencilOp,
  THREE.ZeroStencilOp,
  THREE.ReplaceStencilOp,
  THREE.IncrementStencilOp,
  THREE.DecrementStencilOp,
  THREE.InvertStencilOp,
  THREE.IncrementWrapStencilOp,
  THREE.DecrementWrapStencilOp,
]

const BLEND_OPS: readonly THREE.BlendingEquation[] = [
  THREE.AddEquation,
  THREE.SubtractEquation,
  THREE.ReverseSubtractEquation,
  THREE.MinEquation,
  THREE.MaxEquation,
]

function srgbToLinear(x: number): number {
  if (x <= 0) return x
  if (x <= 0.04045) return x / 12.92
  return Math.pow((x + 0.055) / 1.055, 2.4)
}

function sizeVec(type: string, a: readonly number[]): THREE.Vector4 | THREE.Vector3 | THREE.Vector2 | number {
  if (type === 'vec4') return new THREE.Vector4(a[0], a[1], a[2], a[3])
  if (type === 'vec3') return new THREE.Vector3(a[0], a[1], a[2])
  if (type === 'vec2') return new THREE.Vector2(a[0], a[1])
  return a[0]
}

/** 材质给的矩阵属性是不是这个 uniform 要的那一种：`mat4` 要 16 个数，`mat3` 要 9 个 */
function isMatrixValue(type: string, values: readonly number[]): boolean {
  return (type === 'mat4' && values.length === 16) || (type === 'mat3' && values.length === 9)
}

/**
 * 一个矩阵属性绑成 three 的矩阵。Unity 的 `Material.SetMatrix` 按行主序存 16（或 9）个数，
 * three 的 `set()` 也按行主序收，所以直接铺进去，不用转置。
 */
function matrixFromRowMajor(type: string, a: readonly number[]): THREE.Matrix4 | THREE.Matrix3 {
  if (type === 'mat4') {
    return new THREE.Matrix4().set(
      a[0], a[1], a[2], a[3],
      a[4], a[5], a[6], a[7],
      a[8], a[9], a[10], a[11],
      a[12], a[13], a[14], a[15],
    )
  }
  return new THREE.Matrix3().set(a[0], a[1], a[2], a[3], a[4], a[5], a[6], a[7], a[8])
}

function defaultBuiltinValue(info: UniformTypeInfo): unknown {
  if (info.array) return new Float32Array(16)
  switch (info.type) {
    case 'vec4':
      return new THREE.Vector4()
    case 'vec3':
      return new THREE.Vector3()
    case 'vec2':
      return new THREE.Vector2()
    case 'mat4':
      return new THREE.Matrix4()
    case 'mat3':
      return new THREE.Matrix3()
    default:
      return 0
  }
}

/**
 * 一个 uniform 的绑定现场：名字、shader 声明的类型、材质数据、shader 里的默认属性、贴图表与内置兜底贴图。
 * resolver 只读它，不碰别的。
 */
interface UniformContext {
  u: string
  info: UniformTypeInfo
  m: MaterialData
  defs: Record<string, ShaderPropDef>
  texMap: Map<string, THREE.Texture>
  defaults: DefaultTextures
  /** 游戏 Gamma 色彩空间的原版材质：材质颜色按存储值原样进着色器，不做 sRGB→linear 解码 */
  gamma: boolean
}

/** 给出这个 uniform 的值；返回 undefined 表示"这一档管不了"，交给下一个 resolver */
type UniformResolver = (c: UniformContext) => unknown

/**
 * uniform 的取值顺序：从上往下问，第一个给出值的算数。顺序就是 Unity 的观感——材质里设过的压过 shader
 * 声明的默认值，声明的默认值压过内置零值。以前是一串 else-if，现在排成表：多一档只是在表里插一行，
 * 不用再动缩进和分支顺序。
 */
const UNIFORM_RESOLVERS: readonly UniformResolver[] = [
  // 采样器：材质里绑了贴图就用那张，否则用 shader 声明的默认贴图（white / black / gray / bump / red）
  ({ u, info, m, defs, texMap, defaults }) => {
    if (!info.type.startsWith('sampler')) return undefined
    const slot = m.textures[u]
    if (slot?.tex) return texMap.get(slot.tex.file) ?? defaults.white
    return defs[u] ? getDefaultTexture(defaults, defs[u].tex) : defaults.white
  },

  // 材质里的矩阵属性：个数对得上才算（mat4 要 16 个、mat3 要 9 个），对不上当没有
  ({ u, info, m }) => {
    const matrix = m.matrices?.[u]
    return matrix && isMatrixValue(info.type, matrix) ? matrixFromRowMajor(info.type, matrix) : undefined
  },

  // 贴图的 _ST（缩放 + 平移）：材质里的同名贴图属性给出 tiling/offset，没有就用 Unity 的默认 (1,1,0,0)
  ({ u, m }) => {
    if (!u.endsWith('_ST')) return undefined
    const slot = m.textures[u.slice(0, -3)]
    return slot ? new THREE.Vector4(slot.st[0], slot.st[1], slot.st[2], slot.st[3]) : new THREE.Vector4(1, 1, 0, 0)
  },

  // 贴图的 _TexelSize：一张纹素在 UV 里的大小，后两位是贴图原尺寸；没有贴图按 1×1 算
  ({ u, m }) => {
    if (!u.endsWith('_TexelSize')) return undefined
    const tex = m.textures[u.slice(0, -10)]?.tex
    const w = tex?.w || 1
    const h = tex?.h || 1
    return new THREE.Vector4(1 / w, 1 / h, w, h)
  },

  // 颜色：材质里设过的，或 shader 声明成颜色（type 0 / 1）的属性。线性流水线里 type 0 是 sRGB，要转成线性再进着色器；
  // Gamma 原版材质不做这一步
  ({ u, info, m, defs, gamma }) => {
    const def = defs[u]
    if (!(u in m.colors) && !(def && (def.type === 0 || def.type === 1))) return undefined
    // 材质里设过就用材质的值，否则用 shader 声明的默认值（类型上两者必有一个）
    const raw = m.colors[u] ?? def?.value
    if (!raw) return undefined
    const c = !gamma && (def ? def.type === 0 : true)
      ? [srgbToLinear(raw[0]), srgbToLinear(raw[1]), srgbToLinear(raw[2]), raw[3]]
      : raw
    return sizeVec(info.type, c)
  },

  // 浮点：材质里设过的标量。这一档不看声明类型——Unity 会把标量属性绑到任何 uniform 上
  ({ u, m }) => (u in m.floats ? m.floats[u] : undefined),

  // shader 声明的默认属性：标量类型取第一个数，其余的按声明类型铺成向量
  ({ u, info, defs }) => {
    const def = defs[u]
    if (!def) return undefined
    return info.type === 'float' || info.type === 'int' || info.type === 'bool'
      ? def.value[0]
      : sizeVec(info.type, def.value)
  },

  // 兜底：声明了却哪都没给的 uniform 也要有值，否则 three 会把 undefined 塞进着色器
  ({ info }) => defaultBuiltinValue(info),
]

export interface MaterialUserData {
  queue: number
  matIndex: number
  src: MaterialData
  /**
   * 按需构建线性输出版同款材质（贴图按 sRGB 解码、片元末尾补 `_lin2srgb`）——只给增强渲染克隆。
   * 默认网格材质是游戏原版的 Gamma 版本；第一次真正启用增强时才调用，从不启用时不建、不上传第二套贴图。
   */
  linearSource?: () => THREE.RawShaderMaterial | null
}

export function buildUnityMaterial(
  m: MaterialData,
  p: MaterialPassData,
  sh: PreparedShader,
  texMap: Map<string, THREE.Texture>,
  defaults: DefaultTextures,
  matIndex: number,
  passIndex: number,
  gamma = false,
): THREE.RawShaderMaterial {
  const uniforms: Record<string, THREE.IUniform<unknown>> = {}
  const defs = sh.props || {}

  for (const [u, info] of Object.entries(sh.types)) {
    // 从左到右问一遍 resolver：第一个给出值的就是它
    const ctx: UniformContext = { u, info, m, defs, texMap, defaults, gamma }
    let v: unknown = undefined
    for (const resolve of UNIFORM_RESOLVERS) {
      v = resolve(ctx)
      if (v !== undefined) break
    }
    uniforms[u] = { value: v }
  }

  uniforms.u_boneTex = { value: defaults.black }
  uniforms.u_skinned = { value: 0 }

  const mat = new THREE.RawShaderMaterial({
    vertexShader: sh.vs,
    fragmentShader: sh.fs,
    uniforms,
    glslVersion: THREE.GLSL3,
  })
  mat.name = m.name + (passIndex ? ` (pass ${passIndex})` : '')
  mat.side = p.cull === 0 ? THREE.DoubleSide : p.cull === 1 ? THREE.BackSide : THREE.FrontSide
  mat.depthWrite = !!p.zWrite
  mat.depthTest = p.zTest !== 0
  mat.depthFunc = DEPTH_FUNCS[p.zTest] ?? THREE.LessEqualDepth

  const opaque = p.src === 1 && p.dst === 0
  if (!opaque) {
    mat.blending = THREE.CustomBlending
    mat.blendSrc = BLEND_FACTORS[p.src] ?? THREE.OneFactor
    mat.blendDst = (BLEND_FACTORS[p.dst] ?? THREE.ZeroFactor) as THREE.BlendingDstFactor
    mat.blendSrcAlpha = BLEND_FACTORS[p.srcA] ?? mat.blendSrc
    mat.blendDstAlpha = (BLEND_FACTORS[p.dstA] ?? mat.blendDst) as THREE.BlendingDstFactor
    mat.blendEquation = BLEND_OPS[p.blendOp] ?? THREE.AddEquation
  } else {
    mat.blending = THREE.NoBlending
  }

  mat.colorWrite = p.colMask !== 0
  if (p.offsetFactor || p.offsetUnits) {
    mat.polygonOffset = true
    mat.polygonOffsetFactor = p.offsetFactor
    mat.polygonOffsetUnits = p.offsetUnits
  }

  const st = p.stencil
  if (st && st.comp > 0) {
    mat.stencilWrite = true
    mat.stencilFunc = STENCIL_FUNCS[st.comp] ?? THREE.AlwaysStencilFunc
    mat.stencilRef = st.ref | 0
    mat.stencilFuncMask = st.readMask & 255
    mat.stencilWriteMask = st.writeMask & 255
    mat.stencilZPass = STENCIL_OPS[st.pass] ?? THREE.KeepStencilOp
    mat.stencilFail = STENCIL_OPS[st.fail] ?? THREE.KeepStencilOp
    mat.stencilZFail = STENCIL_OPS[st.zFail] ?? THREE.KeepStencilOp
  }

  const queue = m.queue > 0 ? m.queue : p.queue > 0 ? p.queue : opaque ? 2000 : 3000
  mat.transparent = queue >= 2450 || !opaque

  const userData: MaterialUserData = { queue, matIndex, src: m }
  mat.userData = userData
  return mat
}
