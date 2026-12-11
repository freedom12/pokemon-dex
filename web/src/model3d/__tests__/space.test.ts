// 手性规则的守护：镜像怎么变、怎么反解、做两次回到原样
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mirrorMatrix, mirrorPoint, mirrorPositions, mirrorQuat, mirrorTangents, toUnityX } from '../builder/space'
import type { Mat4Rows } from '../builder/math'

test('点与四元数：x 取负；四元数取 y、z 的负（绕 x 的转角反向）', () => {
  assert.deepEqual(mirrorPoint([1.5, -2, 0.25]), [-1.5, -2, 0.25])
  assert.deepEqual(mirrorQuat([0.1, 0.2, 0.3, 0.9]), [0.1, -0.2, -0.3, 0.9])
  // 做两次回到原样：镜像的对合性
  assert.deepEqual(mirrorPoint(mirrorPoint([1, 2, 3])), [1, 2, 3])
  assert.deepEqual(mirrorQuat(mirrorQuat([0.1, 0.2, 0.3, 0.9])), [0.1, 0.2, 0.3, 0.9])
})

test('矩阵：S·M·S，左右各乘一次；做两次回到原样', () => {
  const m: Mat4Rows = [
    [1, 2, 3, 4],
    [5, 6, 7, 8],
    [9, 10, 11, 12],
    [13, 14, 15, 16],
  ]
  const mirrored = mirrorMatrix(m)
  // s = diag(-1, 1, 1, 1)：第 0 行与第 0 列各取负
  assert.deepEqual(mirrored, [
    [1, -2, -3, -4],
    [-5, 6, 7, 8],
    [-9, 10, 11, 12],
    [-13, 14, 15, 16],
  ])
  assert.deepEqual(mirrorMatrix(mirrored), m)
})

test('顶点数组：位置/法线按维数取 x 的负；切线连 w 一起取负', () => {
  // 位置是三维（dim 3）
  assert.deepEqual([...mirrorPositions(new Float32Array([1, 2, 3, 4, 5, 6]), 2, 3)], [-1, 2, 3, -4, 5, 6])
  // 位置是四维（dim 4）时只取前三列
  assert.deepEqual([...mirrorPositions(new Float32Array([1, 2, 3, 9]), 1, 4)], [-1, 2, 3])
  // 切线：xyz 的 x 与 w 都取负
  assert.deepEqual([...mirrorTangents(new Float32Array([1, 2, 3, -1]), 1)], [-1, 2, 3, 1])
})

test('反解：three 空间的 x 变回 Unity 空间', () => {
  assert.equal(toUnityX(2.5), -2.5)
  assert.equal(toUnityX(-0), 0)
})
