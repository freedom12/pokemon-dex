// 大岩蛇口腔发白的根因是色彩空间：游戏原版跑 Gamma（不做 sRGB 解码/编码），查看器原来整条流水线按 Linear。
// 单测守住：原版 Gamma 程序的片元不补编码、颜色贴图用原始值、材质颜色不做 sRGB→linear；线性输出版（增强克隆用）保持原样。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { buildUnityMaterial, createDataTextureFromBuffer, createDefaultTextures } from '../renderer/materialFactory'
import { prepareShader } from '../renderer/shaderPatcher'
import type { MaterialData, MaterialPassData, ShaderVariantData, TextureInfo } from '../types/model'

const variant: ShaderVariantData = {
  shader: 'MT/Bump',
  blob: 6,
  vs: '#version 300 es\nvoid main() {\n    gl_Position = vec4(0.0);\n    return;\n}\n',
  fs: '#version 300 es\nvoid main() {\n    SV_Target0.rgb = vec3(0.5);\n    return;\n}\n',
  uniforms: [],
  props: {},
}

test('Gamma 原版程序不补 linear→sRGB 编码，增强克隆的线性输出版仍补', () => {
  const linear = prepareShader(variant)
  const gamma = prepareShader(variant, true)
  assert.ok(linear.fs.includes('SV_Target0.rgb = _lin2srgb(SV_Target0.rgb);'), '线性输出保留编码')
  assert.ok(!gamma.fs.includes('SV_Target0.rgb = _lin2srgb'), 'Gamma 原版不编码')
  assert.ok(gamma.fs.includes('SV_Target0.rgb = vec3(0.5);'), '片元主体原样保留')
  assert.equal(gamma.vs, linear.vs, '顶点阶段两种流水线相同')
})

test('颜色贴图：原版 Gamma 用存储值（NoColorSpace），线性克隆按 sRGB 解码', () => {
  const info: TextureInfo = { file: 'body_col', name: 'body_col', w: 1, h: 1, wrapU: 0, wrapV: 0, filter: 1, srgb: true }
  const mem = { rgba: new Uint8Array([15, 15, 15, 255]), w: 1, h: 1 }
  assert.equal(createDataTextureFromBuffer(info, mem, true).colorSpace, THREE.NoColorSpace)
  assert.equal(createDataTextureFromBuffer(info, mem).colorSpace, THREE.SRGBColorSpace)
})

test('Gamma 原版材质颜色原样进 uniform，线性材质仍做 sRGB→linear', () => {
  const pass: MaterialPassData = {
    shader: 'MT_Bump_6.json' as MaterialPassData['shader'],
    lightMode: 'FORWARDBASE', cull: 2, zWrite: 1, zTest: 4, src: 1, dst: 0, srcA: 1, dstA: 0,
    blendOp: 0, colMask: 15, stencil: null, queue: 2000, offsetFactor: 0, offsetUnits: 0,
  }
  const m: MaterialData = {
    name: 'body', shaderName: 'MT/Bump', keywords: [], queue: -1, floats: {}, textures: {},
    colors: { _Tint: [0.5, 0.5, 0.5, 1] },
    passes: [pass],
  }
  const prepared = { ...prepareShader(variant), types: { _Tint: { type: 'vec4', array: false } } }
  const gamma = buildUnityMaterial(m, pass, prepared, new Map(), createDefaultTextures(true), 0, 0, true)
  const linear = buildUnityMaterial(m, pass, prepared, new Map(), createDefaultTextures(), 0, 0)
  assert.equal((gamma.uniforms._Tint.value as THREE.Vector4).x, 0.5)
  assert.ok(Math.abs((linear.uniforms._Tint.value as THREE.Vector4).x - Math.pow((0.5 + 0.055) / 1.055, 2.4)) < 1e-6)
  assert.equal(createDefaultTextures(true).gray.colorSpace, THREE.NoColorSpace)
  assert.equal(createDefaultTextures().gray.colorSpace, THREE.SRGBColorSpace)
})
