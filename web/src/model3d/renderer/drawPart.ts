// ─── 部件的绘制协议：任何一个通道画这个网格之前要上传什么 ─────────────────────────
//
// Unity 的着色器从材质 uniform 里读相机矩阵、光源、时钟；蒙皮开关、骨骼贴图、材质驱动算出来的值也在那里。
// 这些都必须在"将要绘制"的那一刻上传，所以「怎么上传」是一条协议，不是某个回调里的私事：
//
//   - 主通道：three 在画每个网格前调用 part.upload（挂在 mesh.onBeforeRender 上）
//   - 增强渲染的替身网格（阴影贴图、遮蔽预通道）：直接调同一个 part.upload，用那一遍的相机
//
// 协议挂在网格的 `userData.part` 上（`RenderDrawable`），拿到网格的任何人都不必知道它内部怎么算。
// 以前它是一个裸的 `mesh.onBeforeRender` 闭包，替身网格只能把整个闭包偷走，还要伪造 scene / camera
// 参数才能让里面的代码不炸。

import * as THREE from 'three'
import type { DefaultTextures } from './materialFactory'
import type { PropertyBlock } from './propertyBlock'
import type { SceneLight } from './sceneLight'
import type { GroundCutPolicy } from '../types/viewer'

type UnityMesh = THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>

/** 上传时要读的那几项每帧状态（`RuntimeMeshPartUserData` 里的一部分） */
export interface PartUploadState {
  /** 这个部件是否跟着骨骼动 */
  skinned: boolean
  /** 部件所属的节点（刚性网格靠它的世界矩阵） */
  node: THREE.Object3D
  /** 蒙皮贴图；不需要蒙皮时为 null */
  boneTex: THREE.DataTexture | null
  /** 材质驱动写进来的值，画之前拷进 uniform */
  block: PropertyBlock
}

/** 一个部件绘制前要读的环境：场景的光与时钟、Unity 的兜底贴图 */
export interface DrawEnvironment {
  light: SceneLight
  defaults: DefaultTextures
}

export interface DrawPart {
  /** three 要画的这个网格 */
  readonly object: UnityMesh
  readonly geometry: THREE.BufferGeometry
  /** three 的绘制顺序：渲染队列 × 10 + pass */
  readonly renderOrder: number
  /** 用这一遍的相机上传 Unity 内建 uniform、蒙皮开关和材质驱动的值 */
  upload(renderer: THREE.WebGLRenderer, camera: THREE.Camera): void
  /** 宿主场景这一帧画不画它：有祖先被藏起来就不画 */
  shown(): boolean
}

/** 模型网格的 userData 里挂着的绘制协议 */
export interface RenderDrawable {
  part: DrawPart
}

/** 一个网格的绘制协议；没有（不是模型网格）时 null */
export function drawPartOf(object: THREE.Object3D): DrawPart | null {
  return (object.userData as Partial<RenderDrawable> | undefined)?.part ?? null
}

const IDENTITY = new THREE.Matrix4()
/** 原游戏留给 `hlslcc_mtx4x4_worldToOrigin` 的就是这个：全 0 矩阵（它从没写过这个 uniform） */
const ZERO_MATRIX = new THREE.Matrix4().set(0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)

function setMatUniform(uniform: THREE.IUniform<unknown> | undefined, matrix: THREE.Matrix4): void {
  if (!uniform) return
  if (uniform.value instanceof THREE.Matrix4) {
    uniform.value.copy(matrix)
  } else {
    uniform.value = matrix.elements
  }
}

/**
 * One part of a model: the mesh three draws, and what it uploads before every draw it is drawn in —
 * Unity's built-in uniforms (the camera's matrices, the light, the clock), its skinning switch, and the
 * values of its property block. `camera` is the camera that pass draws with, so a pass of the scene's
 * own that draws the part with another camera gets the same skinning and material values for that camera.
 */
export function createDrawPart(options: {
  mesh: UnityMesh
  /** `_worldToOrigin` 取的这个节点；没有时用单位矩阵 */
  originNode: THREE.Bone | null
  env: DrawEnvironment
  /**
   * `_worldToOrigin` 怎么喂（见 `GroundCutPolicy`）：`origin` 用原点节点的逆矩阵（切面落在模型自己的地面上，
   * 游戏里这句 discard 的本意）；`off` 保持全 0 矩阵 —— 原游戏实际就是这样，于是原点空间高度恒为 0，
   * `y < 0` 永远不成立，什么都不会被切掉。
   */
  groundCut?: GroundCutPolicy
}): DrawPart {
  const { mesh, originNode, env } = options
  const groundCut = options.groundCut ?? 'origin'
  const state = () => mesh.userData as PartUploadState
  // 一次上传用的临时矩阵；每个都写完就立刻被 shader 读到
  const tmpM = new THREE.Matrix4()
  const tmpVP = new THREE.Matrix4()
  const tmpW2O = new THREE.Matrix4()
  const tmpOrig = new THREE.Matrix4()
  const tmpSize = new THREE.Vector2()

  return {
    object: mesh,
    geometry: mesh.geometry,
    renderOrder: mesh.renderOrder,

    upload(renderer, camera) {
      const u = mesh.material.uniforms
      const d = state()
      const light = env.light
      const o2w = d.skinned ? IDENTITY : d.node.matrixWorld
      setMatUniform(u.hlslcc_mtx4x4unity_ObjectToWorld, o2w)
      if (u.hlslcc_mtx4x4unity_WorldToObject) {
        setMatUniform(u.hlslcc_mtx4x4unity_WorldToObject, tmpW2O.copy(o2w).invert())
      }
      // Unity passes (1, 1, 1, 1), with w = -1 on a mirrored transform; MT/Bump scales the bitangent by w
      if (u.unity_WorldTransformParams) {
        ;(u.unity_WorldTransformParams.value as THREE.Vector4).set(1, 1, 1, o2w.determinant() < 0 ? -1 : 1)
      }
      setMatUniform(
        u.hlslcc_mtx4x4unity_MatrixVP,
        tmpVP.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      )
      setMatUniform(u.hlslcc_mtx4x4unity_MatrixV, camera.matrixWorldInverse)
      setMatUniform(u.hlslcc_mtx4x4unity_MatrixInvV, camera.matrixWorld)
      setMatUniform(u.hlslcc_mtx4x4glstate_matrix_projection, camera.projectionMatrix)
      setMatUniform(u.hlslcc_mtx4x4unity_MatrixMV, tmpM.multiplyMatrices(camera.matrixWorldInverse, o2w))
      if (u.hlslcc_mtx4x4_worldToOrigin) {
        setMatUniform(
          u.hlslcc_mtx4x4_worldToOrigin,
          groundCut === 'off' ? ZERO_MATRIX : originNode ? tmpOrig.copy(originNode.matrixWorld).invert() : IDENTITY,
        )
      }
      if (u._WorldSpaceCameraPos) (u._WorldSpaceCameraPos.value as THREE.Vector3).copy(camera.position)
      if (u._WorldSpaceLightPos0) {
        ;(u._WorldSpaceLightPos0.value as THREE.Vector4).set(light.worldDir.x, light.worldDir.y, light.worldDir.z, 0)
      }
      if (u._LightColor0) (u._LightColor0.value as THREE.Vector4).copy(light.color)
      if (u._GlobalLightCoefficient) u._GlobalLightCoefficient.value = light.lightCoefficient
      if (u._GlobalAntiGlare) u._GlobalAntiGlare.value = light.antiGlare
      const time = light.time
      if (u._Time) {
        ;(u._Time.value as THREE.Vector4).set(time / 20, time, time * 2, time * 3)
      }
      if (u._SinTime) {
        ;(u._SinTime.value as THREE.Vector4).set(
          Math.sin(time / 8),
          Math.sin(time / 4),
          Math.sin(time / 2),
          Math.sin(time),
        )
      }
      if (u._CosTime) {
        ;(u._CosTime.value as THREE.Vector4).set(
          Math.cos(time / 8),
          Math.cos(time / 4),
          Math.cos(time / 2),
          Math.cos(time),
        )
      }
      if (u._ProjectionParams && camera instanceof THREE.PerspectiveCamera) {
        ;(u._ProjectionParams.value as THREE.Vector4).set(1, camera.near, camera.far, 1 / camera.far)
      }
      if (u._ScreenParams) {
        const s = renderer.getSize(tmpSize)
        ;(u._ScreenParams.value as THREE.Vector4).set(s.x, s.y, 1 + 1 / s.x, 1 + 1 / s.y)
      }
      u.u_skinned.value = d.skinned ? 1 : 0
      u.u_boneTex.value = d.boneTex || env.defaults.black
      d.block.apply(u)
      mesh.material.uniformsNeedUpdate = true
    },

    shown() {
      for (let object: THREE.Object3D | null = mesh; object; object = object.parent) {
        if (!object.visible) return false
      }
      return true
    },
  }
}
