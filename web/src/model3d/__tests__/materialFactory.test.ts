// 材质绑定的单测：材质里带的东西都要按 uniform 的类型绑上（矩阵属性、颜色、贴图的 _ST）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { buildUnityMaterial, createDefaultTextures } from '../renderer/materialFactory'
import type { MaterialData, MaterialPassData, PreparedShader } from '../types/model'

const pass: MaterialPassData = {
  shader: 'MT_Standard1st_0.json' as MaterialPassData['shader'],
  lightMode: 'FORWARDBASE',
  cull: 2,
  zWrite: 1,
  zTest: 4,
  src: 1,
  dst: 0,
  srcA: 1,
  dstA: 0,
  blendOp: 0,
  colMask: 15,
  stencil: null,
  queue: 2000,
  offsetFactor: 0,
  offsetUnits: 0,
}

/** 一个只声明了这些 uniform 的着色器（类型名和 HLSLcc 输出的一致） */
function shader(types: Record<string, string>): PreparedShader {
  return {
    shader: 'MT/Standard1st',
    blob: 0,
    vs: '',
    fs: '',
    uniforms: Object.keys(types),
    props: {},
    types: Object.fromEntries(Object.entries(types).map(([name, type]) => [name, { type, array: false }])),
  }
}

function material(overrides: Partial<MaterialData> = {}): MaterialData {
  return {
    name: 'body',
    shaderName: 'MT/Standard1st',
    keywords: [],
    queue: -1,
    floats: {},
    colors: {},
    textures: {},
    passes: [pass],
    ...overrides,
  }
}

const defaults = createDefaultTextures()
const build = (m: MaterialData, sh: PreparedShader) =>
  buildUnityMaterial(m, pass, sh, new Map(), defaults, 0, 0)

test('矩阵属性：m_Matrices 里的 16 / 9 个数按行主序铺进 mat4 / mat3；没有时用默认值', () => {
  const rowMajor4 = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16]
  const rowMajor3 = [1, 2, 3, 4, 5, 6, 7, 8, 9]
  const mat = build(
    material({ matrices: { _BoneMatrix: rowMajor4, _NormalMatrix: rowMajor3, _Bad: [1, 2, 3] } }),
    shader({ _BoneMatrix: 'mat4', _NormalMatrix: 'mat3', _Bad: 'mat4' }),
  )

  const m4 = mat.uniforms._BoneMatrix.value as THREE.Matrix4
  assert.ok(m4 instanceof THREE.Matrix4, 'mat4 绑成 Matrix4')
  // 第 0 行第 1 列是 2：行主序直接铺，不转置
  assert.equal(m4.elements[4], 2, '行主序：a[1] 落在 (0,1)')
  assert.equal(m4.elements[1], 5, '行主序：a[4] 落在 (1,0)')

  const m3 = mat.uniforms._NormalMatrix.value as THREE.Matrix3
  assert.ok(m3 instanceof THREE.Matrix3, 'mat3 绑成 Matrix3')

  // 数量对不上（3 个数）时不当矩阵用，退回默认值
  const bad = mat.uniforms._Bad.value as THREE.Matrix4
  assert.ok(bad instanceof THREE.Matrix4, '仍然是 mat4 的默认值')
  assert.equal(bad.elements[0], 1, '默认是单位阵')
  assert.equal(bad.elements[1], 0)
})
