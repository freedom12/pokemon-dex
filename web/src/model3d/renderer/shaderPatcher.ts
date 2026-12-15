import type { PreparedShader, ShaderVariantData, UniformTypeInfo } from '../types/model'
import { ATTRIBUTE, UNITY_INPUT, UNITY_INPUT_NAMES, attributeNameOf } from '../vertexAttributes'

function parseUniformTypes(src: string, out: Record<string, UniformTypeInfo>): void {
  const re = /uniform\s+(?:(?:lowp|mediump|highp)\s+)?(\w+)\s+(\w+)\s*(\[\s*\d+\s*\])?\s*;/g
  let m: RegExpExecArray | null
  while ((m = re.exec(src))) {
    out[m[2]] = { type: m[1], array: !!m[3] }
  }
}

/** Injects GPU bone-texture skinning in front of the original Unity vertex shader */
function injectSkinning(vs: string): string {
  const present: Record<string, string> = {}
  // 输入名与几何体属性名都来自 vertexAttributes：Unity 声明 `in vec3 in_POSITION0;`，
  // 这里把它拆成几何体的 `a_POSITION0` 加一个同名变量，着色器其余部分照旧读原来的名字
  const inputDeclaration = new RegExp(
    `\\bin\\s+((?:lowp|mediump|highp)\\s+)?(vec[234])\\s+(${UNITY_INPUT_NAMES.join('|')})\\s*;`,
    'g',
  )
  const patched = vs.replace(inputDeclaration, (_m, p: string | undefined, t: string, n: string) => {
    present[n] = t
    return `in ${p || ''}${t} ${attributeNameOf(n)};\n${t} ${n};`
  })

  const decl = `
uniform highp sampler2D u_boneTex;
uniform int u_skinned;
in vec4 ${ATTRIBUTE.skinIndex};
in vec4 ${ATTRIBUTE.skinWeight};
mat4 _bone(float i) {
  int r = int(i + 0.5);
  return mat4(texelFetch(u_boneTex, ivec2(0, r), 0), texelFetch(u_boneTex, ivec2(1, r), 0),
              texelFetch(u_boneTex, ivec2(2, r), 0), texelFetch(u_boneTex, ivec2(3, r), 0));
}
`
  let pro = `
    mat4 _sk = mat4(1.0);
    if (u_skinned == 1) {
      _sk = ${ATTRIBUTE.skinWeight}.x * _bone(${ATTRIBUTE.skinIndex}.x) + ${ATTRIBUTE.skinWeight}.y * _bone(${ATTRIBUTE.skinIndex}.y)
          + ${ATTRIBUTE.skinWeight}.z * _bone(${ATTRIBUTE.skinIndex}.z) + ${ATTRIBUTE.skinWeight}.w * _bone(${ATTRIBUTE.skinIndex}.w);
    }
`
  const positionIn = UNITY_INPUT.position
  const normalIn = UNITY_INPUT.normal
  const tangentIn = UNITY_INPUT.tangent
  if (present[positionIn]) {
    const a = attributeNameOf(positionIn)
    const expr =
      present[positionIn] === 'vec4'
        ? `_sk * vec4(${a}.xyz, 1.0)`
        : `(_sk * vec4(${a}.xyz, 1.0)).${present[positionIn] === 'vec3' ? 'xyz' : 'xy'}`
    pro += `    ${positionIn} = ${expr};\n`
  }
  if (present[normalIn]) {
    const a = attributeNameOf(normalIn)
    const expr =
      present[normalIn] === 'vec4'
        ? `vec4(mat3(_sk) * ${a}.xyz, 0.0)`
        : `mat3(_sk) * ${a}.xyz`
    pro += `    ${normalIn} = ${expr};\n`
  }
  if (present[tangentIn]) {
    const a = attributeNameOf(tangentIn)
    pro += `    ${tangentIn} = vec4(mat3(_sk) * ${a}.xyz, ${a}.w);\n`
  }

  const mi = patched.search(/void\s+main\s*\(\s*\)\s*\{/)
  if (mi < 0) return patched
  const bi = patched.indexOf('{', mi) + 1
  return patched.slice(0, mi) + decl + patched.slice(mi, bi) + pro + patched.slice(bi)
}

const SRGB_ENC =
  'vec3 _lin2srgb(vec3 c){ c = clamp(c, vec3(0.0), vec3(1.0)); return mix(c * 12.92, 1.055 * pow(c, vec3(0.4166667)) - 0.055, step(vec3(0.0031308), c)); }\n'

/** Unity renders into an sRGB framebuffer; encode linear shader output before returning */
function encodeSrgbOutput(src: string): string {
  if (!src.includes('SV_Target0')) return src
  const i = src.lastIndexOf('return;')
  if (i < 0) return src
  const j = src.lastIndexOf('void main', i)
  if (j < 0) return src
  return (
    src.slice(0, j) +
    SRGB_ENC +
    src.slice(j, i) +
    'SV_Target0.rgb = _lin2srgb(SV_Target0.rgb); ' +
    src.slice(i)
  )
}

/** Reduce Mask UV translate modulo 1 so integer offsets do not flip Mirror-wrapped masks */
function fixMaskScroll(src: string): string {
  return src.replace(
    /vec2\(_Mask(\d)UVTranslateU, _Mask\1UVTranslateV\)/g,
    'fract(vec2(_Mask$1UVTranslateU, _Mask$1UVTranslateV))',
  )
}

/** Add centroid qualifier to varyings to prevent MSAA edge extrapolation artifacts */
function addCentroidVaryings(src: string, kw: 'in' | 'out'): string {
  return src.replace(new RegExp(`^${kw}\\s+`, 'gm'), `centroid ${kw} `)
}

function stripVersionDirective(src: string): string {
  return src.replace(/^\s*#version[^\n]*\n/, '')
}

/**
 * `gamma`: 游戏在 Gamma 色彩空间下运行（PlayerSettings.m_ActiveColorSpace = 0）时原版着色器的编译结果 ——
 * 贴图采样不做 sRGB→linear 解码、片元输出也不做 linear→sRGB 编码。缺省（不带 gamma）保持增强渲染使用的
 * 线性输出流程：片元末尾补 `_lin2srgb`。见 docs/renderer.md#game-color-space。
 */
export function prepareShader(variant: ShaderVariantData, gamma = false): PreparedShader {
  const types: Record<string, UniformTypeInfo> = {}
  parseUniformTypes(variant.vs, types)
  parseUniformTypes(variant.fs, types)
  const fragment = stripVersionDirective(variant.fs)
  return {
    ...variant,
    vs: fixMaskScroll(addCentroidVaryings(stripVersionDirective(injectSkinning(variant.vs)), 'out')),
    fs: addCentroidVaryings(gamma ? fragment : encodeSrgbOutput(fragment), 'in'),
    types,
  }
}
