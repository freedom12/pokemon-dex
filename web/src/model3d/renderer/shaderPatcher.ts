import type { PreparedShader, ShaderVariantData, UniformTypeInfo } from '../types/model'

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
  const patched = vs.replace(
    /\bin\s+((?:lowp|mediump|highp)\s+)?(vec[234])\s+in_(POSITION0|NORMAL0|TANGENT0)\s*;/g,
    (_m, p: string | undefined, t: string, n: string) => {
      present[n] = t
      return `in ${p || ''}${t} a_${n};\n${t} in_${n};`
    },
  )

  const decl = `
uniform highp sampler2D u_boneTex;
uniform int u_skinned;
in vec4 a_skinIndex;
in vec4 a_skinWeight;
mat4 _bone(float i) {
  int r = int(i + 0.5);
  return mat4(texelFetch(u_boneTex, ivec2(0, r), 0), texelFetch(u_boneTex, ivec2(1, r), 0),
              texelFetch(u_boneTex, ivec2(2, r), 0), texelFetch(u_boneTex, ivec2(3, r), 0));
}
`
  let pro = `
    mat4 _sk = mat4(1.0);
    if (u_skinned == 1) {
      _sk = a_skinWeight.x * _bone(a_skinIndex.x) + a_skinWeight.y * _bone(a_skinIndex.y)
          + a_skinWeight.z * _bone(a_skinIndex.z) + a_skinWeight.w * _bone(a_skinIndex.w);
    }
`
  if (present.POSITION0) {
    const expr =
      present.POSITION0 === 'vec4'
        ? '_sk * vec4(a_POSITION0.xyz, 1.0)'
        : `(_sk * vec4(a_POSITION0.xyz, 1.0)).${present.POSITION0 === 'vec3' ? 'xyz' : 'xy'}`
    pro += `    in_POSITION0 = ${expr};\n`
  }
  if (present.NORMAL0) {
    const expr =
      present.NORMAL0 === 'vec4'
        ? 'vec4(mat3(_sk) * a_NORMAL0.xyz, 0.0)'
        : 'mat3(_sk) * a_NORMAL0.xyz'
    pro += `    in_NORMAL0 = ${expr};\n`
  }
  if (present.TANGENT0) {
    pro += `    in_TANGENT0 = vec4(mat3(_sk) * a_TANGENT0.xyz, a_TANGENT0.w);\n`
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

export function prepareShader(variant: ShaderVariantData): PreparedShader {
  const types: Record<string, UniformTypeInfo> = {}
  parseUniformTypes(variant.vs, types)
  parseUniformTypes(variant.fs, types)
  return {
    ...variant,
    vs: fixMaskScroll(addCentroidVaryings(stripVersionDirective(injectSkinning(variant.vs)), 'out')),
    fs: addCentroidVaryings(encodeSrgbOutput(stripVersionDirective(variant.fs)), 'in'),
    types,
  }
}
