// 默认光源方向对齐游戏 level0 的 Directional Light：四元数 (0.10938167,-0.87542611,0.40821788,0.23456976)
// = Euler(50°,30°,0°)；灯光 forward 的反方向（指向光源）是 (0.3213938, 0.7660444, 0.5566704)。
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DEFAULT_LIGHTING, SceneLight } from '../renderer/sceneLight'

const GAME_LIGHT_DIR = [0.3213938, 0.7660444, 0.5566704] as const
const close = (actual: { x: number; y: number; z: number }, expected: readonly number[]) => {
  const got = [actual.x, actual.y, actual.z]
  expected.forEach((v, i) => assert.ok(Math.abs(got[i] - v) < 1e-6, `坐标 ${i}: ${got[i]} ≠ ${v}`))
}

test('默认光照设置与初始方向都指向游戏主光源的方向', () => {
  assert.equal(DEFAULT_LIGHTING.azimuth, 30)
  assert.equal(DEFAULT_LIGHTING.elevation, 50)
  const light = new SceneLight()
  close(light.localDir, GAME_LIGHT_DIR)
  close(light.worldDir, GAME_LIGHT_DIR)
  light.update(null)
  close(light.worldDir, GAME_LIGHT_DIR)
})

test('apply(DEFAULT_LIGHTING) 得到同一个方向，其它角度仍可正常改', () => {
  const light = new SceneLight()
  light.apply(DEFAULT_LIGHTING)
  close(light.localDir, GAME_LIGHT_DIR)
  light.update(null)
  close(light.worldDir, GAME_LIGHT_DIR)
  light.apply({ ...DEFAULT_LIGHTING, azimuth: 0, elevation: 0 })
  close(light.localDir, [0, 0, 1])
})
