// ─── 增强渲染：独立通道的着色器 ────────────────────────────────────────────────
//
// 不是"Unity 着色器补丁"的那几个程序：软阴影滤波（SOFT_SHADOW，受光面和地面共用）、地面、遮蔽预通道，以及环境
// 光遮蔽的三步（方向采样 → 同一表面位置的累积 → 按画布分辨率滤波）。游戏里既没有地面也没有遮蔽项。
// 见 docs/renderer.md#pass-shaders。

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

/** `count` taps spread over the unit disc, outermost at `radius`: the same spiral, for the occlusion's spatial filter */
const occlusionTaps = (count: number, radius: number): string =>
  disc(count)
    .map(([x, y]) => `vec2(${(x * radius).toFixed(4)}, ${(y * radius).toFixed(4)})`)
    .join(', ')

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
 * 模型的自身阴影和落地阴影共用的软阴影滤波（percentage-closer soft shadows）：半影随"被遮点到遮挡物的距离"
 * 变宽，最窄不小于 `uEnhShadowParams.z` 个画布像素（比像素还锐的边只会走样）。比较用的深度取被遮表面在 tap 处
 * 的自身高度（一阶近似就是它的斜率），所以朝光抬起的表面不会自遮。各 uniform 的含义与 16 次 tap 手写展开的
 * 理由见 docs/renderer.md#pass-shaders。
 */
export const SOFT_SHADOW = `
/* the turn of the sample pattern, different from pixel to pixel so that the taps do not line up into a pattern.
   Interleaved gradient noise: the turns of neighbouring pixels are spread evenly over the circle, so that over a
   few pixels the taps cover the penumbra evenly and the noise of the sixteen taps stays fine */
float _enhTurn(vec2 _pixel) {
    return fract(52.9829189 * fract(0.06711056 * _pixel.x + 0.00583715 * _pixel.y)) * 6.2831853;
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

/* how many texels of the map a pixel covers; the larger of the pixel's two sides, so that the penumbra does not
   get narrower along a surface that is foreshortened */
float _enhFootprint(vec3 _s) {
    return max(length(dFdx(_s.xy)), length(dFdy(_s.xy))) * uEnhPenumbra.w;
}

/* the share of the light that reaches a point of the shadow map; _s is its place there, its depth included, and
   _footprint is what _enhFootprint makes of it */
float _enhSoftShadow(vec3 _s, vec2 _slope, float _turns, float _footprint) {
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
    // never narrower than a share of the pixel: an edge sharper than the pixel only aliases
    _radius = max(_radius, min(_footprint * uEnhShadowParams.z, uEnhPenumbra.x));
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
    float _lit = _enhSoftShadow(_s, _enhSlope(_s), _enhTurn(gl_FragCoord.xy), _enhFootprint(_s));
    // the map covers a square around the model, and the shadow thins out towards its border
    float _edge = smoothstep(0.0, 0.05, min(min(_s.x, 1.0 - _s.x), min(_s.y, 1.0 - _s.y)));
    SV_Target0 = vec4(vec3(1.0 - (1.0 - _lit) * _edge * (1.0 - uEnhGroundFactor)), 1.0);
}
`

/**
 * The occlusion's pre-pass: the fragment stage of the surface stand-ins (enhancedRender.ts's `createStandIn`),
 * which write the model's depth from the main camera. The depth attachment is the depth; this writes the
 * surface's normal in view space, which the patched vertex stage passes on as `vEnhNormal` (enhancedShader.ts),
 * at 8 bits per axis. `viewMatrix` is three's own uniform, set to the camera the pass is drawn with.
 */
export const SURFACE_FS = `precision highp float;
precision highp int;
uniform mat4 viewMatrix;
in highp vec3 vEnhNormal;
layout(location = 0) out mediump vec4 SV_Target0;
void main() {
    // the far side of a two-sided material is treated like a surface facing the camera
    vec3 _n = mat3(viewMatrix) * vEnhNormal;
    if (!gl_FrontFacing) _n = -_n;
    // a vertex that carries no normal gets one that faces the camera
    SV_Target0 = vec4((dot(_n, _n) > 1.0e-12 ? normalize(_n) : vec3(0.0, 0.0, -1.0)) * 0.5 + 0.5, 1.0);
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

/** Steps a slice takes on each side of the pixel (OCCLUSION_FS) */
export const OCCLUSION_STEPS = 8
/** The most slices a frame looks along (OCCLUSION_FS); a frame takes fewer, see enhancedRender.ts */
export const OCCLUSION_MAX_SLICES = 8
/**
 * How fast a surface stops occluding as it gets farther from the point, as the power of `1 - (distance / radius)^2`:
 * 1 leaves a long tail, 2 keeps the occlusion to the contact and the crease
 */
export const OCCLUSION_FALLOFF = 2
/** The taps of the spatial filter around a texel of the occlusion buffer (TEMPORAL_FS), in texels */
const OCCLUSION_TAPS = `vec2[8](${occlusionTaps(8, 1.6)})`
/**
 * How far the history may lie outside the range of the frame's occlusion around a texel (TEMPORAL_FS). A frame
 * is noisy at the edge of a shadow, where its few directions catch the occluder in one frame and miss it in the
 * next, so its range there is as wide as the noise: held to it exactly, the history would follow the noise
 * instead of averaging it out. 0.2 measured on Charizard on 2026-12-10 leaves 0.005 % of the model's pixels
 * moving by more than a hundredth with the view at rest, where 0 left 1.7 %; a shadow whose occluder is gone
 * is deeper than that by as much as it is a shadow, and is still cut.
 */
const OCCLUSION_SLACK = 0.2

/**
 * Interleaved gradient noise (Jimenez, "Next Generation Post Processing in Call of Duty: Advanced Warfare",
 * 2014): a value per pixel that differs from its neighbours' and from frame to frame, without a texture.
 */
const NOISE = `
float _enhNoise(vec2 _pixel, float _frame) {
    return fract(52.9829189 * fract(0.06711056 * _pixel.x + 0.00583715 * _pixel.y + 5.588238 * _frame));
}
`

/**
 * What every occlusion pass reads. `uEnhCamera` is x and y: the tangent of half the field of view, z and w: the
 * camera's near and far plane. `uEnhNormal` holds the pre-pass's normals (SURFACE_FS).
 *
 * An occlusion buffer (OCCLUSION_FS, TEMPORAL_FS) holds in red how much of the sky above a point is unoccluded
 * (1: all of it), in green and blue the view depth it was written at as 16 bits, counted in far planes. Green
 * and blue 0 together mean nothing is drawn there.
 */
const OCCLUSION_COMMON = `
uniform sampler2D uEnhNormal;
uniform vec4 uEnhCamera;

/* the distance from the camera along its axis, from the depth buffer's 0..1 */
float _enhViewDepth(float _depth) {
    return (uEnhCamera.z * uEnhCamera.w) / (uEnhCamera.w - _depth * (uEnhCamera.w - uEnhCamera.z));
}
/* the view-space position of the pixel of the depth buffer at uv */
vec3 _enhViewPos(vec2 _uv, float _viewDepth) {
    return vec3((_uv * 2.0 - 1.0) * uEnhCamera.xy, -1.0) * _viewDepth;
}
/* the normal of the pre-pass at uv, of unit length; where none was written, one that faces the camera */
vec3 _enhNormal(vec2 _uv) {
    vec3 _n = textureLod(uEnhNormal, _uv, 0.0).xyz * 2.0 - 1.0;
    return dot(_n, _n) > 1.0e-6 ? normalize(_n) : vec3(0.0, 0.0, -1.0);
}
float _enhDepthOf(vec4 _texel) {
    return (_texel.g + _texel.b * (1.0 / 255.0)) * uEnhCamera.w;
}
vec2 _enhDepth16(float _viewDepth) {
    float _d = clamp(_viewDepth / uEnhCamera.w, 0.0, 1.0) * 255.0;
    return vec2(floor(_d) / 255.0, fract(_d));
}
`

/**
 * 本帧的环境光遮蔽（地平线式，屏幕空间）：过点沿几个方向读周围表面，每个方向的"地平线正弦"决定它遮掉多少天空，
 * 离点越远算得越少。方向与步长逐像素、逐帧不同，单帧有噪声，交给 TEMPORAL_FS 平均。各 uniform 的含义、深度只
 * 知道到像素中心带来的边界见 docs/renderer.md#pass-shaders。
 */
export const OCCLUSION_FS = `precision highp float;
precision highp int;
uniform highp sampler2D uEnhDepth;
${OCCLUSION_COMMON}
uniform vec4 uEnhAoParams;
uniform vec4 uEnhAoKernel;
uniform vec2 uEnhDepthTexel;
in vec2 vUv;
layout(location = 0) out mediump vec4 SV_Target0;

${NOISE}
/* the centre of the pixel of the depth buffer that uv falls in */
vec2 _enhDepthPixel(vec2 _uv) {
    return (floor(_uv / uEnhDepthTexel - 0.5) + 0.5) * uEnhDepthTexel;
}
float _enhHorizon(vec2 _uv, vec3 _p, vec3 _n, float _radius, float _bias) {
    if (_uv.x < 0.0 || _uv.x > 1.0 || _uv.y < 0.0 || _uv.y > 1.0) return 0.0;
    _uv = _enhDepthPixel(_uv);
    float _depth = textureLod(uEnhDepth, _uv, 0.0).r;
    if (_depth >= 0.9999) return 0.0;
    vec3 _delta = _enhViewPos(_uv, _enhViewDepth(_depth)) - _p;
    float _dist2 = dot(_delta, _delta);
    float _x = _dist2 / (_radius * _radius);
    if (_x >= 1.0) return 0.0;
    float _falloff = pow(1.0 - _x, ${OCCLUSION_FALLOFF.toFixed(1)});
    return clamp((dot(_delta, _n) * inversesqrt(max(_dist2, 1.0e-12)) - _bias) * _falloff, 0.0, 1.0);
}

void main() {
    // this buffer's pixels can share a corner with four of the depth buffer's: the depth is read where its
    // own centre is, which names its pixel without a doubt
    vec2 _here = _enhDepthPixel(vUv);
    float _depth = textureLod(uEnhDepth, _here, 0.0).r;
    // nothing is drawn here, i.e. this is not the model
    if (_depth >= 0.9999) {
        SV_Target0 = vec4(1.0, 0.0, 0.0, 1.0);
        return;
    }
    float _viewDepth = _enhViewDepth(_depth);
    vec3 _p = _enhViewPos(_here, _viewDepth);
    vec3 _n = _enhNormal(vUv);
    float _frame = uEnhAoParams.w;
    int _slices = int(uEnhAoKernel.x);

    // the radius on screen, in texels, and the world radius that goes with it
    float _radiusPx = min(uEnhAoParams.x * uEnhAoParams.z / _viewDepth, uEnhAoParams.y);
    float _radius = _radiusPx * _viewDepth / uEnhAoParams.z;
    // too small on screen to be seen: it fades out instead of breaking into noise
    float _fade = smoothstep(0.5, 2.5, _radiusPx);
    float _bias = min(uEnhAoKernel.y / _radiusPx, 0.5);

    // every pixel, and every frame, looks along other directions and steps to other places
    float _turns = 6.2831853 * fract(_enhNoise(gl_FragCoord.xy, _frame) + _frame * 0.618034);
    float _step = _enhNoise(gl_FragCoord.yx + 71.7, _frame + 13.0);

    float _sum = 0.0;
    for (int _s = 0; _s < ${OCCLUSION_MAX_SLICES}; _s++) {
        if (_s >= _slices) break;
        float _angle = _turns + 3.14159265 * float(_s) / float(_slices);
        vec2 _direction = vec2(cos(_angle), sin(_angle)) * (_radiusPx * uEnhAoKernel.zw);
        float _front = 0.0;
        float _back = 0.0;
        for (int _i = 0; _i < ${OCCLUSION_STEPS}; _i++) {
            // denser near the pixel, where the surface rises steepest
            float _t = (float(_i) + _step) / float(${OCCLUSION_STEPS});
            vec2 _offset = _direction * sqrt(_t * _t * _t);
            _front = max(_front, _enhHorizon(vUv + _offset, _p, _n, _radius, _bias));
            _back = max(_back, _enhHorizon(vUv - _offset, _p, _n, _radius, _bias));
        }
        _sum += _front * _front + _back * _back;
    }
    SV_Target0 = vec4(1.0 - _fade * _sum * 0.5 / float(_slices), _enhDepth16(_viewDepth), 1.0);
}
`

/**
 * 把本帧遮蔽（`uEnhSource`）与之前各帧（`uEnhHistory`）平均：先在邻域里按法线和深度筛一遍，再按重投影找到它
 * 在上一帧的表面位置，深度对得上才采纳历史；历史还被限制在本帧邻域的取值范围内（略微放宽），免得遮挡物已经消失
 * 的阴影留在原地。细节见 docs/renderer.md#pass-shaders。
 */
export const TEMPORAL_FS = `precision highp float;
precision highp int;
uniform sampler2D uEnhSource;
uniform sampler2D uEnhHistory;
uniform mat4 uEnhInvViewProj;
uniform mat4 uEnhPrevViewProj;
${OCCLUSION_COMMON}
uniform vec4 uEnhTemporal;
in vec2 vUv;
layout(location = 0) out mediump vec4 SV_Target0;

const vec2 TAPS[8] = ${OCCLUSION_TAPS};

/* the view depth where the tangent plane through this texel (its view depth, and its equation held by n and
   plane) meets the pixel at uv */
float _enhPlaneDepth(vec2 _uv, float _viewDepth, float _plane, vec3 _n) {
    float _den = dot(_n.xy, (_uv * 2.0 - 1.0) * uEnhCamera.xy) - _n.z;
    return _viewDepth * _plane / max(_den, 1.0e-4);
}

void main() {
    vec4 _raw = textureLod(uEnhSource, vUv, 0.0);
    float _viewDepth = _enhDepthOf(_raw);
    // nothing is drawn here, i.e. this is not the model
    if (_viewDepth <= 0.0) {
        SV_Target0 = vec4(1.0, 0.0, 0.0, 1.0);
        return;
    }
    vec3 _n = _enhNormal(vUv);
    // the plane's equation as n dot (x, y, -viewDepth): a flat continuation of the surface keeps this times viewDepth
    float _plane = max(dot(_n.xy, (vUv * 2.0 - 1.0) * uEnhCamera.xy) - _n.z, 1.0e-4);
    // depths within this of each other belong to one surface: 2 %, and four texels' width of the surface
    float _tolerance = _viewDepth * (0.02 + 8.0 * uEnhCamera.y * uEnhTemporal.y);

    float _sum = _raw.r;
    float _weights = 1.0;
    float _min = _raw.r;
    float _max = _raw.r;
    for (int _i = 0; _i < 8; _i++) {
        vec2 _uv = vUv + TAPS[_i] * uEnhTemporal.xy;
        vec4 _t = textureLod(uEnhSource, _uv, 0.0);
        float _depth = _enhDepthOf(_t);
        if (_depth <= 0.0) continue;
        float _w = pow(max(dot(_n, _enhNormal(_uv)), 0.0), 8.0) *
            (1.0 - smoothstep(0.0, _tolerance, abs(_depth - _enhPlaneDepth(_uv, _viewDepth, _plane, _n))));
        _sum += _t.r * _w;
        _weights += _w;
        if (_w > 0.5) {
            _min = min(_min, _t.r);
            _max = max(_max, _t.r);
        }
    }
    float _current = _sum / _weights;

    // the surface point of this texel, in the frame before
    vec2 _ndc = vUv * 2.0 - 1.0;
    vec4 _near = uEnhInvViewProj * vec4(_ndc, -1.0, 1.0);
    vec4 _far = uEnhInvViewProj * vec4(_ndc, 1.0, 1.0);
    vec3 _world = mix(_near.xyz / _near.w, _far.xyz / _far.w,
        (_viewDepth - uEnhCamera.z) / (uEnhCamera.w - uEnhCamera.z));
    vec4 _clip = uEnhPrevViewProj * vec4(_world, 1.0);
    vec2 _prev = _clip.xy / _clip.w * 0.5 + 0.5;
    // the view depth of a point is the w of its clip position
    float _prevDepth = _clip.w;

    float _history = _current;
    float _blend = 1.0;
    // a point that was outside the frame has no history
    if (uEnhTemporal.z < 1.0 && all(greaterThanEqual(_prev, vec2(0.0))) && all(lessThanEqual(_prev, vec2(1.0)))) {
        // the history is read texel by texel, so that one of them can be left out on its own; along the edge of
        // the buffer the read stays on its last texels
        vec2 _last = 1.0 / uEnhTemporal.xy - 1.0;
        vec2 _texel = clamp(_prev / uEnhTemporal.xy - 0.5, vec2(0.0), _last);
        vec2 _base = floor(_texel);
        vec2 _within = _texel - _base;
        // how fast the view depth changes across the surface: a place known to a texel is a depth known to a slope
        float _slope = max(abs(_enhPlaneDepth(vUv + vec2(uEnhTemporal.x, 0.0), _viewDepth, _plane, _n) -
            _enhPlaneDepth(vUv - vec2(uEnhTemporal.x, 0.0), _viewDepth, _plane, _n)),
            abs(_enhPlaneDepth(vUv + vec2(0.0, uEnhTemporal.y), _viewDepth, _plane, _n) -
            _enhPlaneDepth(vUv - vec2(0.0, uEnhTemporal.y), _viewDepth, _plane, _n))) * 0.5;
        float _same = _prevDepth * 0.03 + _slope * 1.5;
        float _historySum = 0.0;
        float _historyWeights = 0.0;
        for (int _i = 0; _i < 4; _i++) {
            vec2 _corner = vec2(float(_i & 1), float(_i >> 1));
            vec4 _h = textureLod(uEnhHistory, (min(_base + _corner, _last) + 0.5) * uEnhTemporal.xy, 0.0);
            float _w = mix(1.0 - _within.x, _within.x, _corner.x) * mix(1.0 - _within.y, _within.y, _corner.y);
            if (_h.g > 0.0 && abs(_enhDepthOf(_h) - _prevDepth) <= _same) {
                _historySum += _h.r * _w;
                _historyWeights += _w;
            }
        }
        if (_historyWeights > 1.0e-3) {
            _history = clamp(_historySum / _historyWeights, _min - ${OCCLUSION_SLACK.toFixed(2)}, _max + ${OCCLUSION_SLACK.toFixed(2)});
            _blend = uEnhTemporal.z;
        }
    }
    SV_Target0 = vec4(mix(_history, _current, _blend), _raw.g, _raw.b, 1.0);
}
`

/**
 * Brings the accumulated occlusion (`uEnhSource`, TEMPORAL_FS) to the resolution of the depth texture `uEnhDepth`
 * and of the normal texture, the canvas's: the value under the pixel and those of the four texels next to it, each
 * as far as its depth and its normal say that it is the surface of this pixel (`uEnhFilter`.z is their weight).
 * The output is what the model's shaders read as `uEnhAoMap`: red is how much of the sky is unoccluded.
 * `uEnhFilter`.x and .y are the texel of the source.
 */
export const FILTER_FS = `precision highp float;
precision highp int;
uniform sampler2D uEnhSource;
uniform highp sampler2D uEnhDepth;
${OCCLUSION_COMMON}
uniform vec4 uEnhFilter;
in vec2 vUv;
layout(location = 0) out mediump vec4 SV_Target0;

void main() {
    float _depth = textureLod(uEnhDepth, vUv, 0.0).r;
    // nothing is drawn here, i.e. this is not the model
    if (_depth >= 0.9999) {
        SV_Target0 = vec4(1.0);
        return;
    }
    float _viewDepth = _enhViewDepth(_depth);
    vec3 _n = _enhNormal(vUv);
    float _plane = max(dot(_n.xy, (vUv * 2.0 - 1.0) * uEnhCamera.xy) - _n.z, 1.0e-4);
    // depths within this of each other belong to one surface: 2 %, and two texels' width of the source
    float _tolerance = _viewDepth * (0.02 + 4.0 * uEnhCamera.y * uEnhFilter.y);

    float _sum = 0.0;
    float _weights = 0.0;
    for (int _i = 0; _i < 5; _i++) {
        vec2 _side = _i == 1 ? vec2(1.0, 0.0) : _i == 2 ? vec2(-1.0, 0.0) : _i == 3 ? vec2(0.0, 1.0) :
            _i == 4 ? vec2(0.0, -1.0) : vec2(0.0);
        vec2 _uv = vUv + _side * uEnhFilter.xy;
        vec4 _t = textureLod(uEnhSource, _uv, 0.0);
        float _depthAt = _enhDepthOf(_t);
        if (_depthAt <= 0.0) continue;
        // the value under the pixel itself is the texel's own and needs no test
        float _w = 1.0;
        if (_i != 0) {
            float _expected = _viewDepth * _plane / max(dot(_n.xy, (_uv * 2.0 - 1.0) * uEnhCamera.xy) - _n.z, 1.0e-4);
            _w = uEnhFilter.z * pow(max(dot(_n, _enhNormal(_uv)), 0.0), 8.0) *
                (1.0 - smoothstep(0.0, _tolerance, abs(_depthAt - _expected)));
        }
        _sum += _t.r * _w;
        _weights += _w;
    }
    SV_Target0 = vec4(vec3(_weights > 1.0e-3 ? _sum / _weights : 1.0), 1.0);
}
`
