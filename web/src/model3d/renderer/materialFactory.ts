import * as THREE from 'three'
import type { DecodedTextureBuffer, MaterialData, MaterialPassData, PreparedShader, TextureInfo, UniformTypeInfo } from '../types/model'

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

/** Creates Unity's built-in fallback textures (note: black has alpha = 0) */
export function createDefaultTextures(): DefaultTextures {
  return {
    white: makeSolidTexture(255, 255, 255, 255),
    black: makeSolidTexture(0, 0, 0, 0),
    gray: makeSolidTexture(128, 128, 128, 128, true),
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
): THREE.DataTexture {
  const t = new THREE.DataTexture(mem.rgba, mem.w, mem.h, THREE.RGBAFormat)
  t.flipY = false // ASTC rows are already in GL storage order
  t.colorSpace = info.srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace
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

export interface MaterialUserData {
  queue: number
  matIndex: number
  src: MaterialData
}

export function buildUnityMaterial(
  m: MaterialData,
  p: MaterialPassData,
  sh: PreparedShader,
  texMap: Map<string, THREE.Texture>,
  defaults: DefaultTextures,
  matIndex: number,
  passIndex: number,
): THREE.RawShaderMaterial {
  const uniforms: Record<string, THREE.IUniform<unknown>> = {}
  const defs = sh.props || {}

  for (const [u, info] of Object.entries(sh.types)) {
    let v: unknown
    const matrix = m.matrices?.[u]
    if (info.type.startsWith('sampler')) {
      const t = m.textures[u]
      if (t?.tex) {
        v = texMap.get(t.tex.file) ?? defaults.white
      } else {
        v = defs[u] ? getDefaultTexture(defaults, defs[u].tex) : defaults.white
      }
    } else if (matrix && isMatrixValue(info.type, matrix)) {
      v = matrixFromRowMajor(info.type, matrix)
    } else if (u.endsWith('_ST') && m.textures[u.slice(0, -3)]) {
      const st = m.textures[u.slice(0, -3)].st
      v = new THREE.Vector4(st[0], st[1], st[2], st[3])
    } else if (u.endsWith('_ST')) {
      v = new THREE.Vector4(1, 1, 0, 0)
    } else if (u.endsWith('_TexelSize')) {
      const t = m.textures[u.slice(0, -10)]
      const w = t?.tex?.w || 1
      const h = t?.tex?.h || 1
      v = new THREE.Vector4(1 / w, 1 / h, w, h)
    } else if (u in m.colors || (defs[u] && (defs[u].type === 0 || defs[u].type === 1))) {
      const raw = m.colors[u] || defs[u].value
      const isColor = defs[u] ? defs[u].type === 0 : true
      const c = isColor ? [srgbToLinear(raw[0]), srgbToLinear(raw[1]), srgbToLinear(raw[2]), raw[3]] : raw
      v = sizeVec(info.type, c)
    } else if (u in m.floats) {
      v = m.floats[u]
    } else if (defs[u]) {
      v =
        info.type === 'float' || info.type === 'int' || info.type === 'bool'
          ? defs[u].value[0]
          : sizeVec(info.type, defs[u].value)
    } else {
      v = defaultBuiltinValue(info)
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
