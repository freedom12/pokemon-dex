// ─── 增强渲染：独立通道的着色器 ────────────────────────────────────────────────
//
// 增强渲染里不是“Unity 着色器补丁”的程序（补丁在 enhancedShader.ts）：
//
//   - SOFT_SHADOW：软阴影滤波，模型的受光面（enhancedShader.ts 把它注入游戏着色器的补丁）和地面共用。阴影
//     近实远虚：在被遮的点周围读阴影贴图的深度，得出遮挡物离这点多远，越远滤波越宽（percentage-closer soft
//     shadows）。模型每帧只画一遍投影，深度既写进采样用的阴影贴图（比较采样器，读不出数值），也用 8 位写进
//     它的颜色附件。
//
//   - GROUND_VS / GROUND_FS：地面。查看器没有地面（只有一个可选的网格线），增强渲染在模型的落地点放一块
//     看不见的平面，只在模型的阴影落到的地方压暗背景，别处什么都不画。
//
//   - SCREEN_VS / OCCLUSION_FS / BLUR_FS：环境光遮蔽。先用主相机把模型再画一遍深度（画布的一半分辨率），
//     在模型每一点周围取一个小半球上的若干点，看它们是否落在别的几何体里，落进去的比例用来压暗这一点；
//     结果沿两个方向各模糊一次，模糊不跨过深度边缘。模型着色器补丁（enhancedShader.ts）把它乘进着色结果。
//
// 这些都不是游戏里的东西：游戏的着色器既没有地面，也没有遮蔽项。取值见 enhancedRender.ts。
//
// 注入的名字都以 `uEnh` / `_enh` 开头，变量用 `_` 前缀，避开 HLSLcc 生成的名字。

/** `count` points spread over the unit disc, innermost first: Vogel's spiral, the golden angle from one to the next */
function disc(count: number): [number, number][] {
  const points: [number, number][] = []
  for (let i = 0; i < count; i++) {
    const k = i + 0.5
    const radius = Math.sqrt(k / count)
    const angle = k * 2.39996323
    points.push([radius * Math.cos(angle), radius * Math.sin(angle)])
  }
  return points
}

/** The 16 taps of the soft shadow filter */
const SHADOW_TAPS = disc(16)
const onDisc = ([x, y]: [number, number]): string => `vec2(${x.toFixed(4)}, ${y.toFixed(4)})`

/** The taps that look for the casters of a point: the twelve innermost (see SOFT_SHADOW on why they are written out) */
const BLOCKER_TAPS = SHADOW_TAPS.slice(0, 12)
  .map(
    (point) => `    _tap = _rot * ${onDisc(point)} * uEnhPenumbra.z;
    _above = _s.z + min(dot(_tap, _slope), 0.0) - uEnhShadowParams.y;
    _depth = textureLod(uEnhShadowDepth, _s.xy + _tap / uEnhPenumbra.w, 0.0).r;
    if (_depth < _above) {
        _height += _above - _depth;
        _count += 1.0;
    }`,
  )
  .join('\n')

/** The taps of the filter itself */
const LIGHT_TAPS = SHADOW_TAPS.map(
  (point) => `    _tap = _rot * ${onDisc(point)} * _radius;
    _lit += textureLod(uEnhShadowMap, vec3(_s.xy + _tap / uEnhPenumbra.w, _s.z + min(dot(_tap, _slope), 0.0) - uEnhShadowParams.y), 0.0);`,
).join('\n')

/**
 * `count` directions spread over the unit hemisphere around +Z, at lengths from the centre out to the rim: the
 * same spiral, read as height above the base
 */
function hemisphere(count: number): string {
  const points: string[] = []
  for (let i = 0; i < count; i++) {
    const k = i + 0.5
    const height = 1 - k / count
    const ring = Math.sqrt(Math.max(0, 1 - height * height)) * Math.sqrt(k / count)
    const angle = k * 2.39996323
    points.push(
      `vec3(${(ring * Math.cos(angle)).toFixed(4)}, ${(ring * Math.sin(angle)).toFixed(4)}, ${height.toFixed(4)})`,
    )
  }
  return points.join(', ')
}

const ROTATION = String.raw`
/* a different turn of the sample pattern for every pixel, so the taps do not line up into a pattern */
float _turn(vec2 pixel) {
    return fract(sin(dot(pixel, vec2(12.9898, 78.233))) * 43758.5453) * 6.2831853;
}
`

/**
 * The ground, a quad of ±1 in `position.x` / `position.y`, lying on the XZ plane. The mesh is not transformed
 * by three: the plane is placed by `uEnhGroundOrigin` (x, y, z: a point of the plane, w: half the side length).
 */
export const GROUND_VS = String.raw`precision highp float;
precision highp int;
uniform mat4 uEnhViewProj;
uniform vec4 uEnhGroundOrigin;
layout(location = 0) in vec3 position;
out vec3 vWorld;
void main() {
    vWorld = uEnhGroundOrigin.xyz + vec3(position.x, 0.0, -position.y) * uEnhGroundOrigin.w;
    gl_Position = uEnhViewProj * vec4(vWorld, 1.0);
}
`

/**
 * The model's own shadow and its shadow on the ground come out of one filter: percentage-closer soft shadows,
 * a penumbra that widens with the distance from the shaded point to its casters. A shader that includes this
 * declares `uEnhShadowMap` (a `sampler2DShadow`: the shadow map), `uEnhShadowDepth` (the same depth as a number,
 * in the shadow target's colour), `uEnhShadowParams` (y: the depth bias) and `uEnhPenumbra` (x: the widest
 * penumbra in texels, y: how much wider it gets per unit of depth to the casters, in texels, z: the radius around
 * a point, in texels, in which they are looked for, w: the map's width in texels).
 *
 * A tap counts as shadowed when the map holds a caster there that is nearer to the light than the shaded point is.
 * The depth the point is compared at is taken from where the shaded surface itself stands at the tap's place when
 * that is nearer (to first order, from its slope), so that a surface does not shadow itself where it rises towards
 * the light; it is never taken from farther, since nothing farther from the light than the point can shadow it.
 *
 * The taps are written out one by one and not as loops: ANGLE turns the comparison sample of the shadow map into
 * a gradient instruction, and in a loop whose count it cannot see at compile time the compiler leaves the
 * derivatives undefined (its warning X3595).
 */
export const SOFT_SHADOW = `
/* a different turn of the sample pattern for every pixel, so that the taps do not line up into a pattern */
float _enhTurn(vec2 _pixel) {
    return fract(sin(dot(_pixel, vec2(12.9898, 78.233))) * 43758.5453) * 6.2831853;
}

/* how much deeper in the shadow map the shaded surface lies one texel further along each of the map's axes */
vec2 _enhSlope(vec3 _s) {
    vec2 _uvX = dFdx(_s.xy);
    vec2 _uvY = dFdy(_s.xy);
    vec2 _zX = vec2(dFdx(_s.z), dFdy(_s.z));
    float _det = _uvX.x * _uvY.y - _uvX.y * _uvY.x;
    if (abs(_det) < 1.0e-8) return vec2(0.0);
    // per texel, not per map: a tap is offset in texels
    return vec2(_zX.x * _uvY.y - _zX.y * _uvX.y, _uvX.x * _zX.y - _uvY.x * _zX.x) / _det / uEnhPenumbra.w;
}

/* the share of the light that reaches a point of the shadow map; _s is its place there, its depth included */
float _enhSoftShadow(vec3 _s, vec2 _slope, float _turns) {
    // outside the map nothing is shadowed
    if (_s.x < 0.0 || _s.x > 1.0 || _s.y < 0.0 || _s.y > 1.0 || _s.z > 1.0) return 1.0;
    vec2 _axis = vec2(cos(_turns), sin(_turns));
    mat2 _rot = mat2(_axis.x, _axis.y, -_axis.y, _axis.x);
    // how far above the point the casters around it are, on average
    float _height = 0.0;
    float _count = 0.0;
    vec2 _tap;
    float _above;
    float _depth;
${BLOCKER_TAPS}
    float _radius = 1.0;
    if (_count > 0.5) {
        // the higher they are, the wider the penumbra
        _radius = clamp((_height / _count) * uEnhPenumbra.y, 1.0, uEnhPenumbra.x);
    } else if (textureLod(uEnhShadowMap, vec3(_s.xy, _s.z - uEnhShadowParams.y), 0.0) > 0.999) {
        // nothing above it and lit where it is: lit
        return 1.0;
    }
    float _lit = 0.0;
${LIGHT_TAPS}
    return _lit * 0.0625;
}
`

/**
 * Darkens the ground where the model's shadow falls. `uEnhShadowMap`, `uEnhShadowDepth`, `uEnhShadowMatrix`,
 * `uEnhShadowParams` and `uEnhPenumbra` are the ones the model's enhanced materials share, and `uEnhGroundFactor`
 * is what the darkest shadow multiplies the canvas by (enhancedRender.ts's `groundFactor` says how deep that is).
 *
 * The output multiplies what is already on the canvas (three's MultiplyBlending), so 1 leaves it.
 */
export const GROUND_FS = `precision highp float;
precision highp int;
uniform highp sampler2DShadow uEnhShadowMap;
uniform sampler2D uEnhShadowDepth;
uniform mat4 uEnhShadowMatrix;
uniform vec3 uEnhShadowParams;
uniform vec4 uEnhPenumbra;
uniform float uEnhGroundFactor;
in vec3 vWorld;
layout(location = 0) out mediump vec4 SV_Target0;

${SOFT_SHADOW}
void main() {
    vec4 _clip = uEnhShadowMatrix * vec4(vWorld, 1.0);
    vec3 _s = _clip.xyz / _clip.w;
    float _lit = _enhSoftShadow(_s, _enhSlope(_s), _enhTurn(gl_FragCoord.xy));
    // the map covers a square around the model, and the shadow thins out towards its border
    float _edge = smoothstep(0.0, 0.05, min(min(_s.x, 1.0 - _s.x), min(_s.y, 1.0 - _s.y)));
    SV_Target0 = vec4(vec3(1.0 - (1.0 - _lit) * _edge * (1.0 - uEnhGroundFactor)), 1.0);
}
`

/** A triangle over the whole target; `vUv` is the pixel's place on it */
export const SCREEN_VS = String.raw`precision highp float;
precision highp int;
layout(location = 0) in vec3 position;
out vec2 vUv;
void main() {
    vUv = position.xy * 0.5 + 0.5;
    gl_Position = vec4(position.xy, 0.0, 1.0);
}
`

/**
 * Ambient occlusion of every point of the depth texture `uEnhDepth` (the model, drawn from the camera whose
 * `uEnhProj` / `uEnhInvProj` these are). `uEnhAoParams` is x: the radius of the neighbourhood that occludes a
 * point, y: how far in front of a probe an occluder may lie to still belong to the point, both in view units,
 * z and w: the depth texture's texel in UV.
 *
 * Around the point, probes are placed on a small hemisphere; a probe that projects onto a pixel whose depth is
 * nearer to the camera than the probe lies inside geometry. The share of those is the occlusion.
 */
export const OCCLUSION_FS = `precision highp float;
precision highp int;
uniform sampler2D uEnhDepth;
uniform mat4 uEnhProj;
uniform mat4 uEnhInvProj;
uniform vec4 uEnhAoParams;
in vec2 vUv;
layout(location = 0) out mediump vec4 SV_Target0;

const vec3 PROBES[12] = vec3[12](${hemisphere(12)});
${ROTATION}
/* the view-space position of a pixel of the depth texture */
vec3 _view(vec2 uv, float depth) {
    vec4 _p = uEnhInvProj * vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
    return _p.xyz / _p.w;
}
float _read(vec2 uv) {
    return textureLod(uEnhDepth, uv, 0.0).r;
}
void main() {
    float _depth = _read(vUv);
    // nothing is drawn here, i.e. this is not the model
    if (_depth >= 0.9999) {
        SV_Target0 = vec4(1.0);
        return;
    }
    vec3 _p = _view(vUv, _depth);
    vec2 _texel = uEnhAoParams.zw;
    vec3 _left = _view(vUv - vec2(_texel.x, 0.0), _read(vUv - vec2(_texel.x, 0.0)));
    vec3 _right = _view(vUv + vec2(_texel.x, 0.0), _read(vUv + vec2(_texel.x, 0.0)));
    vec3 _down = _view(vUv - vec2(0.0, _texel.y), _read(vUv - vec2(0.0, _texel.y)));
    vec3 _up = _view(vUv + vec2(0.0, _texel.y), _read(vUv + vec2(0.0, _texel.y)));
    // the normal from the two neighbours whose depth is closer to this pixel's, so that a silhouette does not
    // tilt it
    vec3 _dx = abs(_right.z - _p.z) < abs(_p.z - _left.z) ? _right - _p : _p - _left;
    vec3 _dy = abs(_up.z - _p.z) < abs(_p.z - _down.z) ? _up - _p : _p - _down;
    vec3 _n = normalize(cross(_dx, _dy));

    // a frame on the hemisphere, turned differently for every pixel
    float _turns = _turn(gl_FragCoord.xy);
    vec3 _t = normalize(cross(abs(_n.z) < 0.9 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0), _n));
    vec3 _a = _t * cos(_turns) + cross(_n, _t) * sin(_turns);
    vec3 _b = cross(_n, _a);

    float _occluded = 0.0;
    for (int i = 0; i < 12; i++) {
        // a point on the hemisphere around the surface
        vec3 _probe = _p + (_a * PROBES[i].x + _b * PROBES[i].y + _n * PROBES[i].z) * uEnhAoParams.x;
        vec4 _q = uEnhProj * vec4(_probe, 1.0);
        vec2 _uv = _q.xy / _q.w * 0.5 + 0.5;
        if (_uv.x < 0.0 || _uv.x > 1.0 || _uv.y < 0.0 || _uv.y > 1.0) continue;
        // view space looks down -z, so a nearer surface has the greater z
        vec3 _seen = _view(_uv, _read(_uv));
        float _inFront = _seen.z - _probe.z;
        // inside geometry: the depth buffer holds a surface in front of the probe; one that lies in front by
        // more than the neighbourhood, or behind the surface's own plane, is another surface's
        _occluded += step(0.0, _inFront) * (1.0 - smoothstep(0.0, uEnhAoParams.y, _inFront)) *
            step(0.0, dot(_seen - _p, _n));
    }
    // twelve probes see less of the hemisphere about a point than a crevice fills: the share is doubled
    SV_Target0 = vec4(vec3(1.0 - min(_occluded * 2.0 / 12.0, 1.0)), 1.0);
}
`

/**
 * One blur pass of the occlusion (`uEnhSource`, its red channel) along `uEnhBlurParams.xy`, the step between
 * taps in UV; `uEnhBlurParams.z` and `.w` are the camera's near and far plane, and `uEnhBlurRange` is the depth
 * difference in view units past which a tap belongs to another surface and is left out.
 */
export const BLUR_FS = `precision highp float;
precision highp int;
uniform sampler2D uEnhSource;
uniform sampler2D uEnhDepth;
uniform vec4 uEnhBlurParams;
uniform float uEnhBlurRange;
in vec2 vUv;
layout(location = 0) out mediump vec4 SV_Target0;

const float WEIGHTS[5] = float[5](0.2270270270, 0.1945945946, 0.1216216216, 0.0540540541, 0.0162162162);

/* the distance from the camera along its axis, from the depth buffer's 0..1 */
float _distance(float depth) {
    return (uEnhBlurParams.z * uEnhBlurParams.w) /
        (uEnhBlurParams.w - depth * (uEnhBlurParams.w - uEnhBlurParams.z));
}
void main() {
    float _depth = textureLod(uEnhDepth, vUv, 0.0).r;
    // nothing is drawn here, i.e. this is not the model
    if (_depth >= 0.9999) {
        SV_Target0 = vec4(1.0);
        return;
    }
    float _z = _distance(_depth);
    float _sum = 0.0;
    float _weights = 0.0;
    for (int i = -4; i <= 4; i++) {
        vec2 _uv = vUv + uEnhBlurParams.xy * float(i);
        // a tap on a surface at another depth does not belong to this one
        float _weight = WEIGHTS[abs(i)] *
            (1.0 - smoothstep(0.0, uEnhBlurRange, abs(_distance(textureLod(uEnhDepth, _uv, 0.0).r) - _z)));
        _sum += textureLod(uEnhSource, _uv, 0.0).r * _weight;
        _weights += _weight;
    }
    SV_Target0 = vec4(vec3(_sum / _weights), 1.0);
}
`
