// ─── 大小对比的房间：一块面，前面是地面，尽头以弧形转角弯上去成为墙 ─────────────
//
// 整块面上是同一种格子：细线每 10 cm 一格，粗线每 1 m 一格。地面上的格线在世界坐标上（z 落在整 10 cm 上），
// 墙上的横线落在真实高度上（y 是整 10 cm），转角那一段把两头接起来，格子比弧长略疏。
//
// 线宽在世界里是固定的，近看粗、远看细。细线细到一个像素以下时画成一个像素宽、按比例变淡（墨量不变），
// 镜头移动时才不会一格一格地闪。一格不到几个像素时线画出来只会糊成摩尔纹，所以整组线随着淡出：先没的是细线，
// 粗线留到最后。
//
// 面跟着镜头铺，方格按世界坐标算，格线在画面里不会滑动。颜色是直接写进画面的（查看器的着色器输出就是
// sRGB，不做色彩管理），所以这里给的是画面上看到的数值。

import * as THREE from 'three'

/** 细线的间距和线宽，粗线的间距和线宽，米 */
const MINOR = { spacing: 0.1, width: 0.004 }
const MAJOR = { spacing: 1, width: 0.008 }
/** 线在画面上至少这么宽（像素）：细线到一个像素就按比例变淡，粗线照常画粗 */
const MINOR_MIN_PIXELS = 1
const MAJOR_MIN_PIXELS = 1.2
/** 一格不到这么多像素时线开始淡出，少到那么多时全没了 */
const FADE_OUT = { from: 3, to: 1 }
/** 细线还是闪的话改成 false：只留粗线 */
const MINOR_LINES = true
/** 转角的半径，米 */
export const COVE_RADIUS = 1
const ARC_SEGMENTS = 24

const VERTEX = /* glsl */ `
precision highp float;
layout(location = 0) in vec3 position;
layout(location = 1) in float along;
uniform mat4 modelMatrix;
uniform mat4 viewMatrix;
uniform mat4 projectionMatrix;
out float vX;
out float vAlong;
void main() {
  vX = (modelMatrix * vec4(position, 1.0)).x;
  vAlong = along;
  gl_Position = projectionMatrix * viewMatrix * modelMatrix * vec4(position, 1.0);
}
`

const FRAGMENT = /* glsl */ `
precision highp float;
in float vX;
in float vAlong;
layout(location = 0) out vec4 outColor;

uniform vec3 uPaper;
uniform vec3 uInk;
uniform vec3 uInkMinor;

/* 离 coordinate 上最近的一条线有多大的比例落在这个像素里：线每隔 spacing 一条、宽 width，也不比
   minPixels 个像素窄；比下限窄的线按比例变淡（keepInk 为 0 时） */
float gridLines(float coordinate, float spacing, float width, float minPixels, float keepInk) {
  // 一个像素在这里横跨多少米
  float footprint = fwidth(coordinate);
  float halfWidth = 0.5 * max(width, minPixels * footprint);
  float toLine = abs(fract(coordinate / spacing - 0.5) - 0.5) * spacing;
  float coverage = 1.0 - smoothstep(halfWidth - 0.5 * footprint, halfWidth + 0.5 * footprint, toLine);
  coverage *= mix(min(1.0, width / (2.0 * halfWidth)), 1.0, keepInk);
  return coverage * smoothstep(${FADE_OUT.to.toFixed(1)}, ${FADE_OUT.from.toFixed(1)}, spacing / footprint);
}

void main() {
  // 横着的线沿 x，顺着面的线按沿面的距离
  float minor = ${Number(MINOR_LINES).toFixed(1)} * max(
    gridLines(vX, ${MINOR.spacing.toFixed(2)}, ${MINOR.width.toFixed(3)}, ${MINOR_MIN_PIXELS.toFixed(1)}, 0.0),
    gridLines(vAlong, ${MINOR.spacing.toFixed(2)}, ${MINOR.width.toFixed(3)}, ${MINOR_MIN_PIXELS.toFixed(1)}, 0.0));
  float major = max(
    gridLines(vX, ${MAJOR.spacing.toFixed(2)}, ${MAJOR.width.toFixed(3)}, ${MAJOR_MIN_PIXELS.toFixed(1)}, 1.0),
    gridLines(vAlong, ${MAJOR.spacing.toFixed(2)}, ${MAJOR.width.toFixed(3)}, ${MAJOR_MIN_PIXELS.toFixed(1)}, 1.0));
  vec3 color = mix(uPaper, uInkMinor, minor);
  outColor = vec4(mix(color, uInk, major), 1.0);
}
`

/** 方格的底色和线色，画面上的 sRGB 数值。线是灰的：地上的名牌直接写在格线上，深色的字才认得出来 */
export const ROOM_COLOURS = {
  paper: new THREE.Vector3(0.855, 0.863, 0.871),
  inkMinor: new THREE.Vector3(0.68, 0.68, 0.68),
  ink: new THREE.Vector3(0.5, 0.5, 0.5),
}

export class GridRoom {
  readonly surface: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>
  private readonly positions: THREE.BufferAttribute
  private readonly along: THREE.BufferAttribute
  /** 上一次铺开时的三个尺寸；没变就不用重写顶点 */
  private laid: [number, number, number] | null = null

  constructor() {
    // 剖面上的点：地面两端、转角上、墙顶；每个点左右各一个顶点
    const points = ARC_SEGMENTS + 3
    const positions = new THREE.BufferAttribute(new Float32Array(points * 2 * 3), 3)
    const along = new THREE.BufferAttribute(new Float32Array(points * 2), 1)
    const index: number[] = []
    for (let i = 0; i < points; i++) {
      positions.setXYZ(2 * i, -1, 0, 0)
      positions.setXYZ(2 * i + 1, 1, 0, 0)
      // 每一格两个三角形，正面朝着镜头那边
      if (i < points - 1) index.push(2 * i, 2 * i + 3, 2 * i + 2, 2 * i, 2 * i + 1, 2 * i + 3)
    }
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', positions)
    geometry.setAttribute('along', along)
    geometry.setIndex(index)
    this.positions = positions
    this.along = along
    this.surface = new THREE.Mesh(
      geometry,
      new THREE.RawShaderMaterial({
        glslVersion: THREE.GLSL3,
        vertexShader: VERTEX,
        fragmentShader: FRAGMENT,
        uniforms: {
          uPaper: { value: ROOM_COLOURS.paper },
          uInk: { value: ROOM_COLOURS.ink },
          uInkMinor: { value: ROOM_COLOURS.inkMinor },
        },
      }),
    )
    // 顶点跟着镜头重写，不做视锥剔除
    this.surface.frustumCulled = false
  }

  /**
   * 把面铺到镜头 `x` 处看得到的范围：从 `x - halfWidth` 到 `x + halfWidth`，地面从镜头所在的 `z` 铺到墙根，
   * 墙立在 `z = -wallDistance`，高 `height`。
   */
  fit(x: number, halfWidth: number, z: number, wallDistance: number, height: number): void {
    this.surface.position.x = x
    this.surface.scale.x = halfWidth
    if (this.laid && this.laid[0] === z && this.laid[1] === wallDistance && this.laid[2] === height) return
    this.laid = [z, wallDistance, height]
    const radius = COVE_RADIUS
    const corner = wallDistance - radius
    let n = 0
    // 一个剖面点：高度、z、沿面的格子坐标
    const put = (y: number, zAt: number, g: number): void => {
      for (const side of [0, 1]) {
        this.positions.setXYZ(n, side * 2 - 1, y, zAt)
        this.along.setX(n, g)
        n++
      }
    }
    put(0, z, z)
    put(0, -corner, -corner)
    for (let k = 1; k <= ARC_SEGMENTS; k++) {
      const t = k / ARC_SEGMENTS
      const angle = (t * Math.PI) / 2
      // 转角上的格子从地面的接到墙的：两头都对得上整米
      put(
        radius - radius * Math.cos(angle),
        -corner - radius * Math.sin(angle),
        -wallDistance + radius - 2 * radius * t,
      )
    }
    put(height, -wallDistance, -wallDistance - height)
    this.positions.needsUpdate = true
    this.along.needsUpdate = true
  }

  dispose(): void {
    this.surface.geometry.dispose()
    this.surface.material.dispose()
  }
}
