// ─── 增强渲染：着色器补丁 ──────────────────────────────────────────────────────
//
// Rewrites the Unity shader sources the viewer has prepared (shaderPatcher.prepareShader's output) into their
// enhanced form. The original sources are not touched: an enhanced material is a clone of the original that swaps
// in this output from onBeforeCompile.
//
// Every injected name starts with `uEnh` / `vEnh` / `_enh`, away from the names HLSLcc generates (u_xlat*,
// vs_TEXCOORD*, ...).
//
// Only four structures are hooked, each a fixed shape of this shader family (checked on 2026-12-09 against the
// 31 variants the catalog's 3129 models draw with — enhancedRender.ts says which families are covered):
//   1. the end of the vertex stage's main: by then `vs_TEXCOORD3` holds the world position the fragment stage
//      shades with (the displaced vertex for MT/Displacement) and `in_NORMAL0` the skinned normal
//   2. the toon light of the fragment stage: `L = max(1 - coef * (1 - saturate(N.L)), 0)`, its Gen9 form
//      `saturate(1 - coef * N.L)`, or plain `saturate(N.L)` (MT/Standard2nd)
//   3. the fragment stage's sample of the emission mask
//   4. the sRGB encoding in front of the fragment stage's output (the line shaderPatcher.encodeSrgbOutput adds)
//
// The soft shadow filter is passShaders.ts's `SOFT_SHADOW`, included in front of the fragment stage's main; the
// other programs of the enhanced render that are not a patched Unity stage (the ground that takes the model's
// shadow, ambient occlusion) are there too.

import { SOFT_SHADOW } from './passShaders'

export interface EnhancedShaders {
  /**
   * the surface: the game's shading plus the shadow term, the physically based highlight, the environment
   * reflection and the ambient occlusion; the same stage draws the depth and the normal of the occlusion's
   * pre-pass
   */
  vs: string
  fs: string
  /** stands in for the game's ShadowCaster pass: the same vertex transform, inset along the normal, depth only */
  casterVs: string
}

/** Names of the uniforms the patch adds; the ones under `shared` are the same objects in every enhanced material */
export const ENH_UNIFORMS = {
  shadowMap: 'uEnhShadowMap',
  /**
   * x: the share of light a shadowed point keeps (`_LightShadowData.x`), y: depth bias, z: the narrowest penumbra,
   * in canvas pixels; what the soft shadow filter reads (`SOFT_SHADOW`)
   */
  shadowParams: 'uEnhShadowParams',
  /** the shadow map's depth as a number: the shadow target's colour */
  shadowDepth: 'uEnhShadowDepth',
  /** the penumbra of the soft shadow filter (`SOFT_SHADOW` says the fields) */
  penumbra: 'uEnhPenumbra',
  /** world → shadow-map coordinates */
  shadowMatrix: 'uEnhShadowMatrix',
  /** world → clip, for the caster */
  lightMatrix: 'uEnhLightMatrix',
  lightDir: 'uEnhLightDir',
  normalBias: 'uEnhNormalBias',
  specular: 'uEnhSpecular',
  specularScale: 'uEnhSpecScale',
  /** strength of the environment's reflection on the surface, the viewer's 0–1 slider */
  envReflection: 'uEnhEnvReflection',
  /** strength of the environment's diffuse light on the surface, the viewer's 0–1 slider */
  envDiffuse: 'uEnhEnvDiffuse',
  /** 1 when the material binds a real sphere map (`_SphereMapTex`), 0 for the slot's 1×1 default */
  hasSphereMap: 'uEnhHasSphereMap',
  /** world → view: the frame the sphere map's matcap lookup is made in */
  view: 'uEnhView',
  /** the environment, which has no map: what a direction above the horizon reflects, and what one below it */
  envSky: 'uEnhEnvSky',
  envGround: 'uEnhEnvGround',
  /** how much of the occlusion texture's darkening is applied */
  occlusion: 'uEnhOcclusion',
  /** the screen-space occlusion, averaged over the frames before, at the canvas's resolution */
  aoMap: 'uEnhAoMap',
  /** what a canvas pixel's place in `gl_FragCoord` is multiplied by to address the occlusion texture */
  aoScale: 'uEnhAoScale',
} as const

/**
 * Fragment stage of the casters: depth only. The shadow target's colour holds the window depth of the vertex drawn
 * as its red channel, which the soft shadow filter (passShaders.ts) reads back to tell how far above a shaded
 * point its casters are; where nothing is drawn it stays 1.
 */
export const CASTER_FS = String.raw`precision highp float;
precision highp int;
layout(location = 0) out mediump vec4 SV_Target0;
void main() {
    SV_Target0 = vec4(vec3(gl_FragCoord.z), 1.0);
}
`

/** The stage's world position of the vertex it draws; every lit variant fills it in front of main's last return */
const WORLD_POSITION = /\bcentroid out highp vec3 vs_TEXCOORD3;/
const WORLD_TO_OBJECT = /uniform\s+vec4 hlslcc_mtx4x4unity_WorldToObject\[4\];/
// injectSkinning renames the inputs to `a_*` and declares the names the Unity code reads as plain variables
const SKINNED_NORMAL = /\bvec3 in_NORMAL0;/

/**
 * The vertex's normal in world space: Unity's `UnityObjectToWorldNormal`, the way its shaders compile it (the
 * rows of the inverse object matrix; right for a uniform scale)
 */
const WORLD_NORMAL = `vec3(
            dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[0].xyz),
            dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[1].xyz),
            dot(in_NORMAL0.xyz, hlslcc_mtx4x4unity_WorldToObject[2].xyz))`

/** An HLSLcc left-hand side: a temporary, with or without a swizzle (`u_xlat16_5` or `u_xlat16_5.x`) */
const VAR = String.raw`[A-Za-z_]\w*(?:\.\w+)?`

/**
 * A whole-vector sample of the colour map, `u_xlat4 = texture(_Col0Tex, uv);`: the albedo the environment's
 * diffuse light is tinted by. Component samples (`... = texture(...).w`, for an alpha test) are skipped, and the
 * albedo stays the neutral 1 where the stage samples the colour map in a form this does not match.
 */
const ALBEDO_SAMPLE = new RegExp(String.raw`^([ \t]*)([A-Za-z_]\w*) = texture\(_Col0Tex, ${VAR}\);\n`, 'gm')

/**
 * What the enhancement adds to the stage's colour, in front of the sRGB encoding: the occlusion darkens the
 * shaded colour, the highlight is scaled by that colour, and the environment reflection is added on top
 */
const OUTPUT_ADD =
  'SV_Target0.rgb *= _enhAO; SV_Target0.rgb += _enhSpec * uEnhSpecular * uEnhSpecScale * SV_Target0.rgb + _enhEnvSpec + _enhAmbient; '

/**
 * Vertex stage: in front of main's last return. The surface passes on the world position the stage shades with,
 * its shadow-map coordinate and its normal (the occlusion's pre-pass reads the normal, passShaders.ts's
 * `SURFACE_FS`; the surface's own fragment stage does not use it). With `caster` the result stands in for the
 * game's ShadowCaster stage: the same vertex, inset along its normal by `normalBias * sqrt(1 - (N.L)^2)` (Unity's
 * `UnityClipSpaceShadowCasterPos`: `wPos.xyz -= wNormal * normalBias`), so a caster pushed away from the light
 * does not shadow the surface it lies on. The game's own ShadowCaster stages work the same way, from this normal
 * and this position.
 */
function patchVertex(vs: string, caster: boolean): string | null {
  if (!WORLD_POSITION.test(vs)) return null
  if (!SKINNED_NORMAL.test(vs) || !WORLD_TO_OBJECT.test(vs)) return null
  const main = vs.lastIndexOf('void main')
  if (main < 0 || vs.lastIndexOf('return;') < main) return null

  const decl = caster
    ? `uniform mat4 ${ENH_UNIFORMS.lightMatrix};
uniform vec3 ${ENH_UNIFORMS.lightDir};
uniform float ${ENH_UNIFORMS.normalBias};
`
    : `uniform mat4 ${ENH_UNIFORMS.shadowMatrix};
centroid out highp vec3 vEnhWorld;
centroid out highp vec4 vEnhShadow;
out highp vec3 vEnhNormal;
`
  const body = caster
    ? `    { // dex enhanced render, ShadowCaster: the vertex is drawn from its world position, inset along its normal
        vec3 _enhN = normalize(${WORLD_NORMAL});
        vec3 _enhPos = vs_TEXCOORD3.xyz;
        float _enhNdL = dot(_enhN, ${ENH_UNIFORMS.lightDir});
        _enhPos -= _enhN * (${ENH_UNIFORMS.normalBias} * sqrt(max(0.0, 1.0 - _enhNdL * _enhNdL)));
        gl_Position = ${ENH_UNIFORMS.lightMatrix} * vec4(_enhPos, 1.0);
    }
`
    : `    { // dex enhanced render: the shadow-map coordinate of the world position the stage shades with, and its normal
        vEnhWorld = vs_TEXCOORD3.xyz;
        vEnhShadow = ${ENH_UNIFORMS.shadowMatrix} * vec4(vs_TEXCOORD3.xyz, 1.0);
        vec3 _enhN = ${WORLD_NORMAL};
        vEnhNormal = _enhN * inversesqrt(max(dot(_enhN, _enhN), 1.0e-12));
    }
`
  const withDecl = vs.slice(0, main) + decl + vs.slice(main)
  const at = withDecl.lastIndexOf('return;')
  return withDecl.slice(0, at) + body + withDecl.slice(at)
}

/** Where a fragment stage's toon light is and which variables hold its normal and its factor */
interface ToonLight {
  /** the shading normal, a swizzled variable such as `u_xlat16_2.xyz` */
  normal: string
  /** the variable that holds the light factor once the hooked lines are done */
  light: string
  /** the factor is `saturate(N.L)` itself (MT/Standard2nd) */
  lambert: boolean
}

/**
 * MT/Standard1st, MT/Bump, MT/Displacement, MT/GroundEffect1st:
 *     A = dot(N.xyz, _WorldSpaceLightPos0.xyz);  A = clamp(A, 0.0, 1.0);
 *     B = A * _GlobalLightCoefficient + (-_GlobalLightCoefficient);  B = B + 1.0;  B = max(B, 0.0);
 * MT/StandardGen9 leaves out the clamp on the dot and ends in `clamp(B, 0.0, 1.0)`. The compiler may switch
 * variables between the lines (`u_xlat1.x` to `u_xlat16_26`), so each one is matched on its own.
 */
const TOON_COEFFICIENT = new RegExp(
  [
    String.raw`(${VAR}) = dot\((${VAR})\.(\w+), _WorldSpaceLightPos0\.xyz\);\n`,
    String.raw`[ \t]*(?:(${VAR}) = clamp\(\1, 0\.0, 1\.0\);\n[ \t]*)?`,
    String.raw`(${VAR}) = (?:\4|\1) \* _GlobalLightCoefficient \+ \(-_GlobalLightCoefficient\);\n`,
    String.raw`[ \t]*\5 = \5 \+ 1\.0;\n`,
    String.raw`[ \t]*\5 = (?:max\(\5, 0\.0\)|clamp\(\5, 0\.0, 1\.0\));`,
  ].join(''),
  'g',
)

/** MT/Standard2nd: `A = dot(N.xyz, _WorldSpaceLightPos0.xyz); A = clamp(A, 0.0, 1.0);` and A is the light */
const TOON_LAMBERT = new RegExp(
  String.raw`(${VAR}) = dot\((${VAR})\.(\w+), _WorldSpaceLightPos0\.xyz\);\n[ \t]*\1 = clamp\(\1, 0\.0, 1\.0\);`,
  'g',
)

/** The toon light of `fs`: where it is and which variables hold its normal and its factor; null without one */
function findToonLight(fs: string): { toon: ToonLight; match: RegExpExecArray } | null {
  TOON_COEFFICIENT.lastIndex = 0
  const coefficient = TOON_COEFFICIENT.exec(fs)
  if (coefficient) {
    return {
      toon: { normal: `${coefficient[2]}.${coefficient[3]}`, light: coefficient[5], lambert: false },
      match: coefficient,
    }
  }
  // the Lambert form is how the coefficient form begins, so it only counts when that one is absent
  TOON_LAMBERT.lastIndex = 0
  const lambert = TOON_LAMBERT.exec(fs)
  if (!lambert) return null
  return { toon: { normal: `${lambert[2]}.${lambert[3]}`, light: lambert[1], lambert: true }, match: lambert }
}

const hasUniform = (fs: string, glslType: 'float' | 'int' | 'vec3' | 'vec4', name: string): boolean =>
  new RegExp(String.raw`uniform\s+(?:(?:lowp|mediump|highp)\s+)?${glslType} ${name};`).test(fs)

const hasSampler = (fs: string, name: string): boolean =>
  new RegExp(String.raw`uniform\s+(?:(?:lowp|mediump|highp)\s+)?sampler2D\s+${name}\s*;`).test(fs)

/**
 * The shadow term of the game's own shader. Its `DIRECTIONAL SHADOWS_SCREEN` variants scale the toon factor by
 * `max((atten - 1) * saturate(N.L) + 1, 0)` with `atten = raw * (1 - _LightShadowData.x) + _LightShadowData.x`
 * (MT/Bump: `u_xlat1.x = textureLod(hlslcc_zcmp_ShadowMapTexture, txVec0, 0.0); u_xlat9 = (-_LightShadowData.x) + 1.0;
 * u_xlat1.x = u_xlat1.x * u_xlat9 + _LightShadowData.x; u_xlat16_27 = u_xlat1.x + -1.0; u_xlat16_4.x = dot(N, L);
 * u_xlat16_4.x = clamp(u_xlat16_4.x, 0.0, 1.0); u_xlat16_27 = u_xlat16_4.x * u_xlat16_27 + 1.0; ... L = u_xlat16_27 * L`),
 * so `uEnhShadowParams.x` is `_LightShadowData.x`: the share of light a shadowed point keeps. The game samples
 * once (hard shadows); here `raw` is the soft shadow filter the ground shares (passShaders.ts's `SOFT_SHADOW`).
 * The slope and the pixel's footprint are read in front of the branch: derivatives are not defined in one.
 */
function shadowLines(light: string): string[] {
  return [
    '        vec3 _enhSC = vEnhShadow.xyz;',
    '        vec2 _enhFall = _enhSlope(_enhSC);',
    '        float _enhFoot = _enhFootprint(_enhSC);',
    '        float _enhRaw = 1.0;',
    '        // with nothing shadowed the map is not read',
    '        if (uEnhShadowParams.x < 1.0) {',
    '            _enhRaw = _enhSoftShadow(_enhSC, _enhFall, _enhTurn(gl_FragCoord.xy), _enhFoot);',
    '        }',
    '        float _enhAtten = _enhRaw * (1.0 - uEnhShadowParams.x) + uEnhShadowParams.x;',
    `        ${light} = max((_enhAtten - 1.0) * _enhNdL + 1.0, 0.0) * ${light};`,
  ]
}

/**
 * A Cook-Torrance highlight from the light the stage shades with, added on top of the game's own highlight, which
 * stays as it is. The assets have no roughness or metal maps, so the roughness is the one whose lobe is as wide
 * as the game's: that highlight is Phong's `pow(dot(L, reflect(V, N)), _SpecularPower)`, which is the Blinn-Phong
 * exponent `4 * power` (the reflection turns twice the half vector's angle), and Beckmann / GGX take
 * `alpha² = 2 / (n + 2)` for it. The strength is the material's highlight scale (`uEnhSpecScale`), so the
 * artists' per-material weighting carries over. F0 is a dielectric's 0.04. The factor 3.14159265 puts the light
 * on the scale of the game's shading, where a white surface facing the light is 1. The visibility term is
 * Filament's `0.5 / mix(2 NoL NoV, NoL + NoV, roughness)`.
 *
 * Like the game's highlight, which is scaled by the shaded base colour where `_BaseColorAddEnable` is set, it is
 * multiplied by the colour the stage has shaded (see patchFragment): it brightens the material's own colour. A
 * white sheen over a coloured surface is what made the models look oily.
 */
const SPECULAR_LINES = [
  '        vec3 _enhV = normalize(_WorldSpaceCameraPos.xyz - vEnhWorld);',
  '        vec3 _enhH = normalize(_enhL + _enhV);',
  '        float _enhNdV = clamp(dot(_enhN, _enhV), 1.0e-4, 1.0);',
  '        float _enhNdH = clamp(dot(_enhN, _enhH), 0.0, 1.0);',
  '        float _enhRough = sqrt(2.0 / (max(_SpecularPower, 1.0e-4) * 4.0 + 2.0));',
  '        float _enhA2 = _enhRough * _enhRough * _enhRough * _enhRough;',
  '        float _enhD = _enhA2 / (3.14159265 * pow(_enhNdH * _enhNdH * (_enhA2 - 1.0) + 1.0, 2.0) + 1.0e-7);',
  '        float _enhVis = 0.5 / mix(2.0 * _enhNdL * _enhNdV, _enhNdL + _enhNdV, _enhRough);',
  '        float _enhF = 0.04 + 0.96 * pow(1.0 - clamp(dot(_enhV, _enhH), 0.0, 1.0), 5.0);',
  "        // the game masks its highlight with the emission mask's green channel where the material has one",
  '        float _enhMask = clamp(_enhEmiG + float(1 - _SpecularMaskEnable), 0.0, 1.0);',
  '        _enhSpec = (_enhD * _enhVis * _enhF * _enhNdL * 3.14159265 * _enhAtten * _enhMask) * _LightColor0.xyz;',
]

/**
 * 镜面环境反射：材质自带球面环境图时按原版的方式取——视空间法线的 matcap 查找 `N_view * 0.5 + 0.5`
 * （`_SphereMapTex`，原版 GLSL 里是 `normal * unity_MatrixV 的几行 * 0.5 + 0.5`）；材质没有就退回查看器
 * 自己的天空/地面。按 `(1 - N·V)^5` 加权（掠射角才亮），用 emi 的 G 通道遮罩（`_SphereMaskEnable` 打开时
 * 才是原版球面反射的遮罩），模糊程度取材质高光换算出的粗糙度，选球面图的 mip；强度就是查看器的那根
 * 滑块（0–1），不加额外的增益常数。
 */
function envSpecularLines(fs: string): string[] {
  const lines = [
    "        // dex enhanced render: the environment's reflection, from the material's own sphere map where it has one",
    '        vec3 _enhEnvColor = mix(uEnhEnvGround, uEnhEnvSky, smoothstep(-0.1, 0.4, reflect(-_enhV, _enhN).y));',
  ]
  if (hasSampler(fs, '_SphereMapTex')) {
    lines.push(
      '        if (uEnhHasSphereMap > 0.5) {',
      '            vec2 _enhCap = (mat3(uEnhView) * _enhN).xy * 0.5 + 0.5;',
      '            // the raw sphere map, not the game\'s tinted layer: its colour and value switch that layer off on',
      '            // most materials',
      '            _enhEnvColor = textureLod(_SphereMapTex, _enhCap, clamp(_enhRough * 5.0, 0.0, 6.0)).rgb;',
      '        }',
    )
  }
  lines.push(
    hasUniform(fs, 'int', '_SphereMaskEnable')
      ? '        float _enhEnvMask = clamp(_enhEmiG + float(1 - _SphereMaskEnable), 0.0, 1.0);'
      : '        float _enhEnvMask = _enhMask;',
    '        _enhEnvSpec = _enhEnvColor * pow(1.0 - _enhNdV, 5.0) * _enhEnvMask * uEnhEnvReflection;',
  )
  return lines
}

/** The point's occlusion among the model's parts around it, which passShaders.ts draws into the texture */
const OCCLUSION_LINE = `        _enhAO = mix(1.0, texture(${ENH_UNIFORMS.aoMap}, gl_FragCoord.xy * ${ENH_UNIFORMS.aoScale}).r, ${ENH_UNIFORMS.occlusion});`

function patchFragment(fs: string): string | null {
  const found = findToonLight(fs)
  if (!found) return null
  const main = fs.lastIndexOf('void main')
  if (main < 0) return null
  const open = 'void main()\n{\n'
  if (!fs.startsWith(open, main)) return null
  const encode = 'SV_Target0.rgb = _lin2srgb(SV_Target0.rgb); '
  const encoded = fs.lastIndexOf(encode)
  if (encoded < main) return null

  const specular =
    hasUniform(fs, 'vec3', '_WorldSpaceCameraPos') &&
    hasUniform(fs, 'vec4', '_LightColor0') &&
    hasUniform(fs, 'float', '_SpecularPower') &&
    hasUniform(fs, 'int', '_SpecularMaskEnable')
  const block = [
    "    { // dex enhanced render: the game's shadow term in its toon light, then a physically based highlight",
    `        vec3 _enhN = normalize(${found.toon.normal});`,
    '        vec3 _enhL = _WorldSpaceLightPos0.xyz;',
    '        float _enhNdL = clamp(dot(_enhN, _enhL), 0.0, 1.0);',
    ...shadowLines(found.toon.light),
    ...(specular ? SPECULAR_LINES : []),
    ...(specular ? envSpecularLines(fs) : []),
    OCCLUSION_LINE,
    "        // the environment's diffuse light: the sky above the horizon, the ground below it, tinted by the colour",
    '        // map and occluded by the ambient occlusion; the stage\'s own shading is not touched',
    '        _enhAmbient = mix(uEnhEnvGround, uEnhEnvSky, clamp(_enhN.y * 0.5 + 0.5, 0.0, 1.0)) * _enhAlbedo * _enhAO * uEnhEnvDiffuse;',
    '    }',
    '',
  ].join('\n')
  // the hooked lines are the stage's first toon light, so the block is spliced in behind them by offset
  const end = found.match.index + found.match[0].length
  const withBlock = fs.slice(0, end) + '\n' + block + fs.slice(end)

  // everything is added in front of the sRGB encoding, i.e. to the linear colour
  const atEncode = withBlock.lastIndexOf(encode)
  const withSpecular = withBlock.slice(0, atEncode) + OUTPUT_ADD + withBlock.slice(atEncode)

  // the emission mask's green channel, read where the stage samples the mask (`.xy`, or Gen9's `.xyw`)
  const withMask = withSpecular.replace(
    new RegExp(String.raw`^([ \t]*)(${VAR}) = texture\(_EmissionMaskTex, ${VAR}\)\.\w+;\n`, 'gm'),
    (whole: string, indent: string, sampled: string) =>
      // the channel is read from the variable itself, which also holds a swizzle on the left of the sample
      `${whole}${indent}_enhEmiG = ${sampled.replace(/\.\w+$/, '')}.y;\n`,
  )

  // the colour map's albedo, read where the stage samples it: the environment's diffuse light is tinted by it
  const withAlbedo = withMask.replace(
    ALBEDO_SAMPLE,
    (whole: string, indent: string, sampled: string) => `${whole}${indent}_enhAlbedo = ${sampled}.rgb;\n`,
  )

  const head = `uniform highp sampler2DShadow ${ENH_UNIFORMS.shadowMap};
uniform sampler2D ${ENH_UNIFORMS.shadowDepth};
uniform vec3 ${ENH_UNIFORMS.shadowParams};
uniform vec4 ${ENH_UNIFORMS.penumbra};
${SOFT_SHADOW}
uniform float ${ENH_UNIFORMS.specular};
uniform float ${ENH_UNIFORMS.specularScale};
uniform float ${ENH_UNIFORMS.envReflection};
uniform float ${ENH_UNIFORMS.envDiffuse};
uniform float ${ENH_UNIFORMS.hasSphereMap};
uniform mat4 ${ENH_UNIFORMS.view};
uniform vec3 ${ENH_UNIFORMS.envSky};
uniform vec3 ${ENH_UNIFORMS.envGround};
uniform float ${ENH_UNIFORMS.occlusion};
uniform sampler2D ${ENH_UNIFORMS.aoMap};
uniform vec2 ${ENH_UNIFORMS.aoScale};
centroid in highp vec3 vEnhWorld;
centroid in highp vec4 vEnhShadow;
`
  return (
    withAlbedo.slice(0, main) +
    head +
    open +
    '    float _enhEmiG = 0.0;\n    vec3 _enhSpec = vec3(0.0);\n    vec3 _enhEnvSpec = vec3(0.0);\n    vec3 _enhAlbedo = vec3(1.0);\n    vec3 _enhAmbient = vec3(0.0);\n    float _enhAO = 1.0;\n' +
    withAlbedo.slice(main + open.length)
  )
}

/**
 * Rewrites a prepared Unity shader pair into its enhanced form. Returns null for a stage pair the enhancement
 * does not hook into: the fire and smoke effects have no toon light, and a pair without the structures above is
 * left alone.
 */
export function patchEnhancedShaders(vs: string, fs: string): EnhancedShaders | null {
  const surfaceVs = patchVertex(vs, false)
  const casterVs = patchVertex(vs, true)
  const surfaceFs = surfaceVs && casterVs ? patchFragment(fs) : null
  if (!surfaceVs || !casterVs || !surfaceFs) return null
  return { vs: surfaceVs, fs: surfaceFs, casterVs }
}
