// 绘制协议的单测：任何一遍画这个部件之前，该上传的东西都上了（node --test，用 pnpm test 跑）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import * as THREE from 'three'
import { createDrawPart, drawPartOf, type PartUploadState } from '../renderer/drawPart'
import { createDefaultTextures } from '../renderer/materialFactory'
import { PropertyBlock } from '../renderer/propertyBlock'
import { SceneLight } from '../renderer/sceneLight'

/** 一个带这些 uniform 的网格；名字取自 Unity 编译出来的着色器 */
function makeMesh(uniformNames: string[]): THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial> {
  const uniforms: Record<string, THREE.IUniform<unknown>> = {}
  for (const name of uniformNames) {
    if (name.startsWith('hlslcc_mtx')) uniforms[name] = { value: new THREE.Matrix4() }
    else if (name === 'unity_WorldTransformParams') uniforms[name] = { value: new THREE.Vector4(1, 1, 1, 1) }
    else if (name === '_WorldSpaceCameraPos') uniforms[name] = { value: new THREE.Vector3() }
    else if (
      name === '_WorldSpaceLightPos0' ||
      name === '_LightColor0' ||
      name === '_Time' ||
      name === '_SinTime' ||
      name === '_CosTime' ||
      name === '_ProjectionParams' ||
      name === '_ScreenParams'
    )
      uniforms[name] = { value: new THREE.Vector4() }
    else uniforms[name] = { value: 0 }
  }
  const material = new THREE.RawShaderMaterial({ uniforms })
  return new THREE.Mesh(new THREE.BufferGeometry(), material)
}

const UNIFORMS = [
  'hlslcc_mtx4x4unity_ObjectToWorld',
  'hlslcc_mtx4x4unity_WorldToObject',
  'hlslcc_mtx4x4unity_MatrixVP',
  'hlslcc_mtx4x4unity_MatrixV',
  'hlslcc_mtx4x4unity_MatrixInvV',
  'hlslcc_mtx4x4glstate_matrix_projection',
  'hlslcc_mtx4x4unity_MatrixMV',
  'hlslcc_mtx4x4_worldToOrigin',
  'unity_WorldTransformParams',
  '_WorldSpaceCameraPos',
  '_WorldSpaceLightPos0',
  '_LightColor0',
  '_GlobalLightCoefficient',
  '_GlobalAntiGlare',
  '_Time',
  '_SinTime',
  '_CosTime',
  '_ProjectionParams',
  '_ScreenParams',
  'u_skinned',
  'u_boneTex',
  '_Driven',
]

/** 上传时用到的相机：一个透视相机，看原点 */
function makeCamera(): THREE.PerspectiveCamera {
  const camera = new THREE.PerspectiveCamera(30, 16 / 9, 0.1, 100)
  camera.position.set(0, 1, 4)
  camera.updateMatrixWorld()
  return camera
}

/** `_ScreenParams` 要画布尺寸；渲染器只要这一件事 */
const renderer = { getSize: (target: THREE.Vector2) => target.set(640, 360) } as unknown as THREE.WebGLRenderer

const U = (mesh: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>, name: string) =>
  mesh.material.uniforms[name].value

test('上传：蒙皮开关、Unity 的相机矩阵、光源与时钟、画布尺寸都按这一帧的相机和场景填', () => {
  const light = new SceneLight()
  light.time = 2
  const defaults = createDefaultTextures()
  const mesh = makeMesh(UNIFORMS)
  mesh.userData = {
    skinned: true,
    node: new THREE.Object3D(),
    boneTex: null,
    block: new PropertyBlock(),
  } satisfies PartUploadState

  const part = createDrawPart({ mesh, originNode: null, env: { light, defaults } })
  const camera = makeCamera()
  part.upload(renderer, camera)

  assert.equal(U(mesh, 'u_skinned'), 1, '跟着骨骼动')
  assert.equal(U(mesh, 'u_boneTex'), defaults.black, '没有骨贴图时用 Unity 的黑')
  assert.deepEqual((U(mesh, '_Time') as THREE.Vector4).toArray(), [2 / 20, 2, 4, 6], '_Time 是四档时钟')
  assert.deepEqual(
    (U(mesh, '_ScreenParams') as THREE.Vector4).toArray(),
    [640, 360, 1 + 1 / 640, 1 + 1 / 360],
    '画布尺寸',
  )
  assert.deepEqual((U(mesh, '_ProjectionParams') as THREE.Vector4).toArray(), [1, 0.1, 100, 1 / 100], '近远平面')
  // 蒙皮的网格：物体矩阵是单位阵，着色器自己乘骨骼
  const o2w = U(mesh, 'hlslcc_mtx4x4unity_ObjectToWorld') as THREE.Matrix4
  assert.deepEqual(o2w.elements, new THREE.Matrix4().elements, '蒙皮时物体矩阵是单位阵')
  const w2o = U(mesh, 'hlslcc_mtx4x4unity_WorldToObject') as THREE.Matrix4
  assert.deepEqual(w2o.elements, new THREE.Matrix4().elements, '世界→物体是它的逆')
  assert.deepEqual(
    (U(mesh, '_WorldSpaceLightPos0') as THREE.Vector4).toArray(),
    [light.worldDir.x, light.worldDir.y, light.worldDir.z, 0],
    '光照方向',
  )
  assert.equal(U(mesh, '_GlobalLightCoefficient'), light.lightCoefficient)
  assert.equal(U(mesh, '_GlobalAntiGlare'), light.antiGlare)
  assert.equal(mesh.material.uniformsNeedUpdate, true, '告诉 three 重新上传')
})

test('上传：刚性的网格用节点的世界矩阵；材质驱动的值盖过材质里的', () => {
  const light = new SceneLight()
  const defaults = createDefaultTextures()
  const mesh = makeMesh(UNIFORMS)
  const node = new THREE.Object3D()
  node.position.set(1, 2, 3)
  node.updateMatrixWorld(true)
  const block = new PropertyBlock()
  block.setFloat('_Driven', 7)
  mesh.userData = { skinned: false, node, boneTex: null, block } satisfies PartUploadState

  const part = createDrawPart({ mesh, originNode: null, env: { light, defaults } })
  part.upload(renderer, makeCamera())

  assert.equal(U(mesh, 'u_skinned'), 0, '不跟骨骼动')
  const o2w = U(mesh, 'hlslcc_mtx4x4unity_ObjectToWorld') as THREE.Matrix4
  assert.deepEqual(o2w.elements, node.matrixWorld.elements, '用节点的世界矩阵')
  assert.equal(U(mesh, '_Driven'), 7, '驱动的值写进了 uniform')
})

test('可见性：有祖先被藏起来就不画；协议挂在网格上，谁都能问出来', () => {
  const light = new SceneLight()
  const defaults = createDefaultTextures()
  const mesh = makeMesh(UNIFORMS)
  mesh.userData = {
    skinned: false,
    node: new THREE.Object3D(),
    boneTex: null,
    block: new PropertyBlock(),
  } satisfies PartUploadState
  const part = createDrawPart({ mesh, originNode: null, env: { light, defaults } })
  mesh.userData.part = part

  assert.equal(part.shown(), true, '都可见')
  const hidden = new THREE.Group()
  hidden.visible = false
  hidden.add(mesh)
  assert.equal(part.shown(), false, '祖先被藏起来')
  assert.equal(drawPartOf(mesh), part, '从网格上问得到协议')
  assert.equal(drawPartOf(new THREE.Object3D()), null, '不是模型网格就没有')
})

test('地面切：默认把原点节点喂给 _worldToOrigin；关掉时留全 0 矩阵（原游戏就是这样）', () => {
  const light = new SceneLight()
  const defaults = createDefaultTextures()
  const upload = (groundCut?: 'origin' | 'off') => {
    const mesh = makeMesh(UNIFORMS)
    mesh.userData = {
      skinned: false,
      node: new THREE.Object3D(),
      boneTex: null,
      block: new PropertyBlock(),
    } satisfies PartUploadState
    // 原点节点抬到 2 米：切面就在模型自己脚下 2 米处
    const originNode = new THREE.Bone()
    originNode.position.set(0, 2, 0)
    originNode.updateMatrixWorld(true)
    const part = createDrawPart({ mesh, originNode, env: { light, defaults }, groundCut })
    part.upload(renderer, makeCamera())
    return U(mesh, 'hlslcc_mtx4x4_worldToOrigin') as THREE.Matrix4
  }

  const origin = upload()
  assert.ok(Math.abs(origin.elements[13] + 2) < 1e-9, '原点空间的 y 平移 = 原点节点高度的相反数')

  const off = upload('off')
  assert.deepEqual(off.elements, new Array(16).fill(0), '关掉时是全 0 矩阵：原点空间高度恒 0，什么都不会被切')
})
