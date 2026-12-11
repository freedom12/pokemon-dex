// ─── Unity 空间 → three 空间：镜像只在这里，解码时做一次 ─────────────────────────
//
// Unity 是左手系（+X 向右、+Y 向上、+Z 向前），three 是右手系。整套模型数据在解码时做一次
// S = diag(-1, 1, 1) 镜像，之后 `ModelData` 里的一切都是 three 空间 —— 建骨骼、蒙皮、动画、透明排序
// 都不必再想手性：
//
//   位置 / 法线 / 切线 / 包围盒中心：x 取负（切线的 w 也取负，它记录副切线的朝向）
//   四元数：x, -y, -z, w —— 绕 x 的转角反向，因为坐标系手性变了
//   矩阵（绑骨的逆矩阵）：S · M · S，左右各乘一次
//   索引：每个三角形的后两个顶点互换（镜像会把绕序反过来）
//
// 唯一的例外是 `ShaderProperty`：它按游戏那边的公式算，用的是 Unity 空间的坐标，所以
// `renderer/shaderProperty.ts` 把节点位置反解回 Unity 空间（`toUnityX`）。那是刻意的，不是漏改。
//
// 以前这些取负散在解码器的各个拷贝循环里（位置一处、法线一处、切线一处、动画一处……），
// 现在只有这一份；新增通道时照着这里的规则挑一个函数，而不是自己想该不该取负。

import type { Mat4Rows, Quat, Vec3 } from './math'

/** 一个 Unity 空间的点/方向在 three 空间里的样子：x 取负 */
export function mirrorPoint(v: Vec3): Vec3 {
  return [-v[0], v[1], v[2]]
}

/** Unity 空间的四元数在 three 空间里的样子：x, -y, -z, w */
export function mirrorQuat(q: Quat): Quat {
  return [q[0], -q[1], -q[2], q[3]]
}

/** S · M · S，S = diag(-1, 1, 1, 1)：绑骨的逆矩阵要这样换到 three 空间 */
export function mirrorMatrix(m: Mat4Rows): Mat4Rows {
  const s = [-1, 1, 1, 1]
  return m.map((row, i) => row.map((v, j) => v * s[i] * s[j])) as Mat4Rows
}

/** 一串位置（或法线）拷成 three 空间的：x 取负，其余照抄 */
export function mirrorPositions(source: ArrayLike<number>, count: number, dim: number): Float32Array {
  const out = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    out[i * 3] = -source[i * dim]
    out[i * 3 + 1] = source[i * dim + 1]
    out[i * 3 + 2] = source[i * dim + 2]
  }
  return out
}

/** 一串切线（vec4）：xyz 的 x 取负，w 也取负（副切线的朝向跟着镜像） */
export function mirrorTangents(source: ArrayLike<number>, count: number): Float32Array {
  const out = new Float32Array(count * 4)
  for (let i = 0; i < count; i++) {
    out[i * 4] = -source[i * 4]
    out[i * 4 + 1] = source[i * 4 + 1]
    out[i * 4 + 2] = source[i * 4 + 2]
    out[i * 4 + 3] = -source[i * 4 + 3]
  }
  return out
}

/** 反解：three 空间里的 x 回到 Unity 空间的 x（`ShaderProperty` 的公式用） */
export function toUnityX(threeX: number): number {
  return -threeX
}
