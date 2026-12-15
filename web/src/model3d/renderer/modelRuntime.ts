// ─── 模型层：一个 BuiltModel 进场景，以及它每次绘制前要上传的东西 ─────────────────
//
// 把解码层的纯数据变成 three 里能画的东西，并持有所有模型共用的 ModelEnvironment（光源与时钟、内置贴图、
// 准备好的着色器）。单模型查看器和多模型的大小对比都建在这一层上，模型的画法只有这一份。
// 见 docs/renderer.md#model-runtime。

import * as THREE from 'three'
import type { BuiltModel, MeshData, ModelData, PreparedShader, ShaderVariantKey, TextureInfo } from '../types/model'
import type { GroundCutPolicy, ModelTextureInfo } from '../types/viewer'
import { readModelFacts, type ModelFacts } from '../modelFacts'
import { ATTRIBUTE } from '../vertexAttributes'
import {
  buildThreeClip,
  ModelAnimationController,
  type RuntimeMesh,
  type RuntimeMeshPartUserData,
  type SortKey,
} from './animationController'
import { createDrawPart } from './drawPart'
import {
  buildUnityMaterial,
  createDataTextureFromBuffer,
  createDefaultTextures,
  type DefaultTextures,
  type MaterialUserData,
} from './materialFactory'
import { prepareShader } from './shaderPatcher'
import { PropertyBlock } from './propertyBlock'
import { RenderPriority } from './renderPriority'
import { SceneLight } from './sceneLight'

interface Disposable {
  dispose(): void
}

type UnityMesh = THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>

/** The only shader that discards everything below the model's origin（定义在 modelFacts，那里不依赖 three） */
export { GROUND_CUT_SHADER } from '../modelFacts'

/**
 * What a scene gives every model it shows: the light and the clock they are drawn with, Unity's fallback textures,
 * and the shader programs, each prepared once for the scene however many models draw with it.
 */
export class ModelEnvironment {
  readonly light = new SceneLight()
  /** 线性输出流水线的兜底贴图（增强渲染克隆用） */
  readonly defaults: DefaultTextures = createDefaultTextures()
  /** 游戏 Gamma 色彩空间原版材质用的兜底贴图（灰色保持存储值，不解码 sRGB） */
  readonly gammaDefaults: DefaultTextures = createDefaultTextures(true)
  private readonly linearShaderCache = new Map<string, PreparedShader>()
  private readonly gammaShaderCache = new Map<string, PreparedShader>()

  /** 线性输出版的着色器程序（片元末尾补 linear→sRGB 编码）：增强渲染克隆用 */
  linearShader(built: BuiltModel, key: ShaderVariantKey): PreparedShader | null {
    const cached = this.linearShaderCache.get(key)
    if (cached) return cached
    const variant = built.shaders.get(key)
    if (!variant) return null
    const prepared = prepareShader(variant)
    this.linearShaderCache.set(key, prepared)
    return prepared
  }

  /**
   * 同一个变体在游戏原版 Gamma 色彩空间下的程序：不补 `_lin2srgb`，贴图也传存储值。
   * 只给默认网格材质用；增强渲染仍用 `linearShader()` 的版本再叠加它自己的补丁。
   */
  gammaShader(built: BuiltModel, key: ShaderVariantKey): PreparedShader | null {
    const cached = this.gammaShaderCache.get(key)
    if (cached) return cached
    const variant = built.shaders.get(key)
    if (!variant) return null
    const prepared = prepareShader(variant, true)
    this.gammaShaderCache.set(key, prepared)
    return prepared
  }

  dispose(): void {
    Object.values(this.defaults).forEach((t) => t.dispose())
    Object.values(this.gammaDefaults).forEach((t) => t.dispose())
  }
}

/** One built model in a scene: ready to be drawn, and animated through `anim` */
export interface MountedModel {
  name: string
  /** what the model's own data says about its clips; no pose needed (modelFacts.ts) */
  facts: ModelFacts
  root: THREE.Group
  /** The skeleton, in the model's node order (`ModelData.nodes`) */
  nodes: THREE.Bone[]
  anim: ModelAnimationController
  /** The node the shaders' `_worldToOrigin` is taken from; null when the model has none */
  originNode: THREE.Bone | null
  /** far to near distances of the transparent renderers, with the game's cluster order */
  priority: RenderPriority
  meshes: RuntimeMesh[]
  /** Geometry, materials and textures: everything to dispose once the model leaves the scene */
  disposables: Disposable[]
  /** The textures as uploaded to the GPU */
  textures: ModelTextureInfo[]
  /** The files of `textures`, in the same order */
  tris: number
}

/** The skeleton as the clips address it: a bone per node under one root, each remembering its rest transform */
function createSkeleton(model: ModelData): { root: THREE.Group; nodes: THREE.Bone[] } {
  const root = new THREE.Group()
  const nodes = model.nodes.map((n) => {
    const b = new THREE.Bone()
    b.name = n.name
    b.position.fromArray(n.pos)
    b.quaternion.fromArray(n.rot)
    b.scale.fromArray(n.scl)
    b.userData.rest = {
      pos: b.position.clone(),
      rot: b.quaternion.clone(),
      scl: b.scale.clone(),
    }
    return b
  })
  model.nodes.forEach((n, i) => {
    ;(n.parent >= 0 ? nodes[n.parent] : root).add(nodes[i])
  })
  return { root, nodes }
}

/**
 * The vertex attributes of a mesh: views into the model's data, plus what the shaders read and this mesh does not
 * carry — skinning for a rigid mesh, a white vertex colour, and the UV sets after the first, all a copy of the first.
 */
function createMeshGeometry(md: MeshData, bin: ArrayBuffer): THREE.BufferGeometry {
  const f32 = (o: number, l: number) => new Float32Array(bin, o, l / 4)
  const geo = new THREE.BufferGeometry()
  for (const [k, [size, off, len]] of Object.entries(md.attributes)) {
    const a = new THREE.BufferAttribute(f32(off, len), size)
    geo.setAttribute(k, a)
    if (k === ATTRIBUTE.position) geo.setAttribute('position', a)
    if (k === ATTRIBUTE.normal) geo.setAttribute('normal', a)
  }
  if (!md.attributes[ATTRIBUTE.skinIndex]) {
    const n = md.vertexCount
    geo.setAttribute(ATTRIBUTE.skinIndex, new THREE.BufferAttribute(new Float32Array(n * 4), 4))
    geo.setAttribute(ATTRIBUTE.skinWeight, new THREE.BufferAttribute(new Float32Array(n * 4), 4))
  }
  if (!md.attributes[ATTRIBUTE.color]) {
    const c = new Float32Array(md.vertexCount * 4).fill(1)
    geo.setAttribute(ATTRIBUTE.color, new THREE.BufferAttribute(c, 4))
  }
  for (let i = 0; i < 4; i++) {
    const key = ATTRIBUTE.texcoord(i)
    if (!md.attributes[key]) {
      geo.setAttribute(
        key,
        md.attributes[ATTRIBUTE.texcoord(0)]
          ? geo.getAttribute(ATTRIBUTE.texcoord(0))
          : new THREE.BufferAttribute(new Float32Array(md.vertexCount * 2), 2),
      )
    }
  }
  return geo
}

function createSkin(md: MeshData, nodes: THREE.Bone[]): RuntimeMesh['skin'] {
  return md.skin
    ? {
        bones: md.skin.bones.map((i) => nodes[i]),
        inv: md.skin.boneInverses.map((a) => new THREE.Matrix4().fromArray(a)),
      }
    : null
}

/** 挂一个模型时要决定的绘制策略；缺省全按原游戏（见 `GroundCutPolicy`） */
export interface MountModelOptions {
  /**
   * 地面切（`MT/GroundEffect1st` 的 `hlslcc_mtx4x4_worldToOrigin`）怎么喂：`origin` 喂原点节点（切面在模型自己的
   * 地面上），`off` 保持全 0（原游戏的实际行为，什么都不切）。量包围盒跟着它走。
   */
  groundCut?: GroundCutPolicy
}

/**
 * Puts a built model into a form three can draw: its skeleton, textures, materials, meshes, clips and animation
 * controller, under one root at the origin. Nothing is played and no extent is measured — the scene does both
 * through `anim` — and the model is in no scene until the scene adds `root`.
 */
export function mountModel(built: BuiltModel, env: ModelEnvironment, options: MountModelOptions = {}): MountedModel {
  const { model, bin } = built
  const groundCut = options.groundCut ?? 'origin'
  const u32 = (o: number, l: number) => new Uint32Array(bin, o, l / 4)
  const u16 = (o: number, l: number) => new Uint16Array(bin, o, l / 2)
  const disposables: Disposable[] = []

  const { root, nodes } = createSkeleton(model)
  const originNode = model.originNode >= 0 ? nodes[model.originNode] : null

  // textures
  const texInfos = new Map<string, TextureInfo>()
  const textureUses = new Map<string, string[]>()
  for (const m of model.materials) {
    for (const [slot, s] of Object.entries(m.textures)) {
      if (!s.tex) continue
      texInfos.set(s.tex.file, s.tex)
      textureUses.set(s.tex.file, [...(textureUses.get(s.tex.file) ?? []), `${m.name}:${slot}`])
    }
  }
  // 默认（原版）Gamma 材质用的贴图。非颜色贴图的采样方式两边一样，直接共用同一张；sRGB 颜色贴图的线性解码版
  // 由 ensureLinearTextures() 在第一次启用增强时才建。
  const texMap = new Map<string, THREE.Texture>()
  const gammaTexMap = new Map<string, THREE.Texture>()
  const textures: ModelTextureInfo[] = []
  for (const info of texInfos.values()) {
    const mem = built.textures.get(info.file)
    if (!mem) continue
    const tex = createDataTextureFromBuffer(info, mem, true)
    gammaTexMap.set(info.file, tex)
    if (!info.srgb) texMap.set(info.file, tex)
    disposables.push(tex)
    textures.push({
      name: info.name,
      file: info.file,
      width: mem.w,
      height: mem.h,
      srgb: info.srgb,
      wrapU: info.wrapU,
      wrapV: info.wrapV,
      usedBy: [...(textureUses.get(info.file) ?? [])].sort(),
      rgba: mem.rgba,
    })
  }
  let linearTexturesReady = false
  /** 按需建 sRGB 解码版的颜色贴图：从不启用增强的会话不会为原版付第二套贴图的显存 */
  const ensureLinearTextures = (): void => {
    if (linearTexturesReady) return
    linearTexturesReady = true
    for (const info of texInfos.values()) {
      if (!info.srgb || texMap.has(info.file)) continue
      const mem = built.textures.get(info.file)
      if (!mem) continue
      const tex = createDataTextureFromBuffer(info, mem)
      texMap.set(info.file, tex)
      disposables.push(tex)
    }
  }

  // materials
  const matPasses = model.materials.map((m, mi) => {
    const out: THREE.RawShaderMaterial[] = []
    m.passes.forEach((p, pi) => {
      // 默认（原版）材质按游戏的 Gamma 色彩空间画：贴图存储值直接进着色器，片元不做 linear→sRGB 编码。
      // 同一 pass 的线性输出版按需构建，工厂挂在 userData.linearSource 上，只供增强渲染克隆（enhance/enhancedRender.ts）。
      const sh = env.gammaShader(built, p.shader)
      if (!sh) return
      const mat = buildUnityMaterial(m, p, sh, gammaTexMap, env.gammaDefaults, mi, pi, true)
      out.push(mat)
      disposables.push(mat)
      let linear: THREE.RawShaderMaterial | null = null
      ;(mat.userData as MaterialUserData).linearSource = () => {
        if (linear) return linear
        const linearShader = env.linearShader(built, p.shader)
        if (!linearShader) return null
        ensureLinearTextures()
        linear = buildUnityMaterial(m, p, linearShader, texMap, env.defaults, mi, pi)
        disposables.push(linear)
        return linear
      }
    })
    return out
  })

  // meshes
  const meshes: RuntimeMesh[] = model.meshes.map((md) => {
    const geo = createMeshGeometry(md, bin)

    const group = new THREE.Group()
    group.name = md.name

    const skin = createSkin(md, nodes)
    let boneTex: THREE.DataTexture | null = null
    let boneData: Float32Array | null = null
    if (skin) {
      boneData = new Float32Array(skin.bones.length * 16)
      boneTex = new THREE.DataTexture(boneData, 4, skin.bones.length, THREE.RGBAFormat, THREE.FloatType)
      boneTex.needsUpdate = true
      disposables.push(boneTex)
    }

    const parts: UnityMesh[] = []
    const blocks = new Map<number, PropertyBlock>()
    const sort: SortKey = {
      anchor: (md.rootBone >= 0 ? nodes[md.rootBone] : nodes[md.node]) || root,
      center: new THREE.Vector3().fromArray(md.sortCenter || [0, 0, 0]),
      dist: 0,
    }

    for (const sm of md.submeshes) {
      const g = geo.clone()
      for (const k of Object.keys(geo.attributes)) g.setAttribute(k, geo.getAttribute(k))
      g.setIndex(
        new THREE.BufferAttribute(
          sm.indexType === 'u16' ? u16(sm.index[0], sm.index[1]) : u32(sm.index[0], sm.index[1]),
          1,
        ),
      )
      g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6)
      disposables.push(g)

      let block = blocks.get(sm.slot)
      if (!block) {
        block = new PropertyBlock()
        blocks.set(sm.slot, block)
      }

      const passes = sm.material >= 0 ? matPasses[sm.material] : []
      passes.forEach((mat, pi) => {
        const mesh = new THREE.Mesh(g, mat) as UnityMesh
        const matUd = mat.userData as MaterialUserData
        mesh.frustumCulled = false
        mesh.renderOrder = matUd.queue * 10 + pi
        // 绘制协议：主通道和增强渲染的替身网格都调同一个 part.upload
        const part = createDrawPart({ mesh, originNode, env, groundCut })
        const partUd: RuntimeMeshPartUserData = {
          skinned: !!skin,
          node: nodes[md.node],
          boneTex,
          submesh: sm,
          sort,
          block,
          part,
        }
        mesh.userData = partUd
        mesh.onBeforeRender = (renderer, _scene, cam) => {
          part.upload(renderer, cam)
        }
        group.add(mesh)
        parts.push(mesh)
      })
    }
    disposables.push(geo)
    root.add(group)

    return {
      md,
      group,
      skin,
      boneTex,
      boneData,
      parts,
      blocks,
      sort,
      userVisible: true,
      enabled: true,
    }
  })

  const clips = model.animations.map((a) => buildThreeClip(a, bin, nodes))
  const anim = new ModelAnimationController(model, root, nodes, meshes, clips, {
    applyGroundCut: groundCut !== 'off',
  })
  const priority = new RenderPriority(model.clusters, nodes)

  return {
    name: model.name,
    facts: readModelFacts(model),
    root,
    nodes,
    anim,
    originNode,
    priority,
    meshes,
    disposables,
    textures,
    tris: model.tris,
  }
}

/** Takes a mounted model out of its scene and releases what it held; it cannot be drawn afterwards */
export function disposeModel(model: MountedModel): void {
  model.root.removeFromParent()
  model.anim.mixer.stopAllAction()
  for (const d of model.disposables) d.dispose()
}

/** 贴图和着色器程序先交上去：等它进入画面时再上传会卡一下 */
export function preload(
  model: MountedModel,
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
): void {
  for (const d of model.disposables) {
    if (d instanceof THREE.Texture) renderer.initTexture(d)
  }
  void renderer.compileAsync(scene, camera).catch(() => {})
}

/** 把一个模型放进场景要的东西：挂到哪、显示哪组部件、播不播动作、要不要先交给 GPU */
export interface MountIntoOptions {
  built: BuiltModel
  /** 场景的光与时钟、内建贴图：模型画法的一半 */
  env: ModelEnvironment
  /** 挂到哪个父节点；不给就只造不挂 */
  parent?: THREE.Object3D
  /** 挂上时的可见性：队伍先藏起来，等排进队伍（缺省可见） */
  visible?: boolean
  /** 显示模型的哪一组可选部件（霜奶仙的糖饰） */
  visibilityGroup?: number
  /** 播它自己的默认动作（缺省播）；静态道具传 false，停在绑定姿势 */
  playDefaultClip?: boolean
  /** 整个模型的缩放（超极巨化的模型在数据里只有实际大小的十分之一） */
  scale?: number
  /** 地面切怎么喂（见 `GroundCutPolicy`）；缺省 `origin`，与原游戏查看器一直以来的样子一致 */
  groundCut?: GroundCutPolicy
  /** 进画面前先把贴图与着色器交给 GPU；给了才做，而且要在挂进场景之后 */
  preload?: { renderer: THREE.WebGLRenderer; scene: THREE.Scene; camera: THREE.Camera }
}

/**
 * Puts a built model into a scene: 造好 → 设部件组 → 播默认动作 → 缩放/可见性 → 挂上 → 预编译。
 * 查看器、大小对比的队伍、地上的精灵球都走这里，于是这个顺序只有一份。
 */
export function mountInto(options: MountIntoOptions): MountedModel {
  const model = mountModel(options.built, options.env, { groundCut: options.groundCut })
  if (options.visibilityGroup !== undefined) model.anim.visibilityGroupIndex = options.visibilityGroup
  if (options.playDefaultClip !== false) model.anim.playClip(model.facts.defaultClip)
  if (options.scale !== undefined) model.root.scale.setScalar(options.scale)
  if (options.visible !== undefined) model.root.visible = options.visible
  options.parent?.add(model.root)
  if (options.preload) preload(model, options.preload.renderer, options.preload.scene, options.preload.camera)
  return model
}

/**
 * Puts the distances the transparent parts of a mounted model are drawn by where they stand for `camera`: the
 * game's cluster order (`RenderPriority`). A scene calls it for each of its models in its `onBeforeRender`, and
 * draws transparent parts in `compareTransparent`'s order.
 */
export function updateTransparentOrder(model: MountedModel, camera: THREE.Camera): void {
  model.priority.update(model.anim.meshes, camera)
}

/**
 * The order to draw transparent parts in: Unity-style, by render queue, then far to near by the distances
 * `updateTransparentOrder` assigns; what they do not separate keeps the order three listed them in.
 */
export function compareTransparent(a: THREE.RenderItem, b: THREE.RenderItem): number {
  if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder
  if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder
  const sortA = (a.object.userData as Partial<RuntimeMeshPartUserData>)?.sort
  const sortB = (b.object.userData as Partial<RuntimeMeshPartUserData>)?.sort
  const da = sortA ? sortA.dist : 0
  const db = sortB ? sortB.dist : 0
  if (da !== db) return db - da
  return a.id - b.id
}

/** A model that can be posed and measured, but not drawn */
export interface PoseRig {
  root: THREE.Group
  nodes: THREE.Bone[]
  anim: ModelAnimationController
  /** what the model's own data says about its clips (modelFacts.ts) */
  facts: ModelFacts
}

/**
 * The model's skeleton, clips and skins with none of what draws them: what the animation controller needs to
 * evaluate a pose and `measureBounds` to measure it. For where there is no renderer — a worker measuring a model
 * before it is shown. The vertices are the same views of the model's data the drawn model reads, split per
 * submesh the way `mountModel` splits them: `measureBounds` measures a submesh at a time to know which parts the
 * ground cut hides, and it must come out the same here as on screen.
 */
export function createPoseRig(built: BuiltModel, options: MountModelOptions = {}): PoseRig {
  const { model, bin } = built
  const { root, nodes } = createSkeleton(model)
  const u32 = (o: number, l: number) => new Uint32Array(bin, o, l / 4)
  const u16 = (o: number, l: number) => new Uint16Array(bin, o, l / 2)
  const meshes: RuntimeMesh[] = model.meshes.map((md) => {
    const skin = createSkin(md, nodes)
    const attributes = createMeshGeometry(md, bin)
    /** 一个子网格的几何体：共用的顶点 + 它自己的索引（挂上 `submesh`，量包围盒靠它认出会不会被切） */
    const parts = md.submeshes.length
      ? md.submeshes.map((submesh) => {
          // 顶点属性直接共用（不 clone：clone 会把顶点数组整份复制一遍）
          const geometry = new THREE.BufferGeometry()
          for (const k of Object.keys(attributes.attributes)) geometry.setAttribute(k, attributes.getAttribute(k))
          geometry.setIndex(
            new THREE.BufferAttribute(
              submesh.indexType === 'u16'
                ? u16(submesh.index[0], submesh.index[1])
                : u32(submesh.index[0], submesh.index[1]),
              1,
            ),
          )
          return { geometry, userData: { submesh } } as unknown as UnityMesh
        })
      : [{ geometry: attributes, userData: {} } as unknown as UnityMesh]
    return {
      md,
      group: new THREE.Group(),
      skin,
      // the bone matrices go in here, and the bounds read them back; nothing uploads them
      boneData: skin ? new Float32Array(skin.bones.length * 16) : null,
      boneTex: skin ? ({ needsUpdate: false } as unknown as THREE.DataTexture) : null,
      parts,
      blocks: new Map<number, PropertyBlock>(),
      sort: { anchor: root, center: new THREE.Vector3(), dist: 0 },
      userVisible: true,
      enabled: true,
    }
  })
  const clips = model.animations.map((a) => buildThreeClip(a, bin, nodes))
  return {
    root,
    nodes,
    anim: new ModelAnimationController(model, root, nodes, meshes, clips, {
      applyGroundCut: (options.groundCut ?? 'origin') !== 'off',
    }),
    facts: readModelFacts(model),
  }
}

/**
 * The model's extent over the whole of clip `index`, in root space (the animation controller's `sampleClipBounds`).
 * The clip is the one on show afterwards, rewound to its start.
 */
export function clipExtent(anim: ModelAnimationController, index: number): THREE.Box3 {
  anim.playClip(index)
  return anim.sampleClipBounds()
}

// ─── 网格的 UV 布局 ────────────────────────────────────────────────────────────

type UvAttribute = ReturnType<THREE.BufferGeometry['getAttribute']>

/**
 * Where a texture sample's coordinates come from in the MT shaders: one mesh UV set under an affine transform per
 * axis, u' = u · s + o, as the shader computes it (`uv * _Xxx_ST.xy + _Xxx_ST.zw`, then the float offsets).
 */
interface UvTransform {
  /** which UV set (`ATTRIBUTE.texcoord`) the vertex shader picks for this sample */
  set: number
  su: number
  ou: number
  sv: number
  ov: number
}

function isSameUv(a: UvTransform, b: UvTransform): boolean {
  return a.set === b.set && a.su === b.su && a.ou === b.ou && a.sv === b.sv && a.ov === b.ov
}

/** What one pass's shader sees: the property block's values first, then the uniforms — what its draws sample with */
interface PassValues {
  vec4(name: string): [number, number, number, number] | null
  float(name: string): number | null
}

function passValues(part: UnityMesh): PassValues {
  const uniforms = part.material.uniforms
  const block = (part.userData as RuntimeMeshPartUserData).block
  return {
    vec4: (name) => {
      const u = uniforms[name]
      if (!u) return null
      const driven = block.getVector(name)
      if (driven) return [driven.x, driven.y, driven.z, driven.w]
      const value = u.value
      return value instanceof THREE.Vector4 ? [value.x, value.y, value.z, value.w] : null
    },
    float: (name) => {
      const u = uniforms[name]
      if (!u) return null
      const driven = block.getFloat(name)
      if (driven !== null) return driven
      return typeof u.value === 'number' ? u.value : null
    },
  }
}

/** The uniforms a texture sample's coordinates are computed from */
const UV_INPUT = /_ST$|UvIndex$|Base[UV]$|UVTranslate[UV]$|UVScale[UV]$|^_SwitchEmission/

/** The UV inputs of every pass as sampled right now: an equal string means no UV layout has moved */
function uvSignature(model: MountedModel): string {
  const parts: string[] = []
  for (const m of model.anim.meshes) {
    for (const part of m.parts) {
      const v = passValues(part)
      for (const name of Object.keys(part.material.uniforms)) {
        if (!UV_INPUT.test(name)) continue
        const vec = v.vec4(name)
        parts.push(`${name}:${vec ? vec.join() : v.float(name)}`)
      }
    }
  }
  return parts.join(' ')
}

const NO_ST: [number, number, number, number] = [1, 1, 0, 0]

/**
 * 一个贴图槽实际按哪套 UV、经过什么变换被采样：从着色器程序里读，而不是从材质里读。Standard 系的槽都取颜色图的
 * 坐标（发光贴图除开关把它送到 layer 1），球面环境图不按网格 UV 采样，火焰 / 烟雾等各有自己的 `_ST` 与 UV 集；
 * pass 的着色器没声明这个槽就给 null。见 docs/renderer.md#uv-layout。
 */
function slotUvTransform(slot: string, v: PassValues): UvTransform | null {
  // uv * st + offset, per axis
  const axes = (st: [number, number, number, number] | null, du: number | null, dv: number | null) => {
    const s = st ?? NO_ST
    return { su: s[0], ou: s[2] + (du ?? 0), sv: s[1], ov: s[3] + (dv ?? 0) }
  }
  const sampled = (set: string, st: string, du: string, dv: string): UvTransform => ({
    set: v.float(set) ?? 0,
    ...axes(v.vec4(st), v.float(du), v.float(dv)),
  })
  const colour = () => sampled('_ColorMapUvIndex', '_Col0Tex_ST', '_ColorBaseU', '_ColorBaseV')
  const layer1 = () => sampled('_Layer1UvIndex', '_L1Col0Tex_ST', '_Layer1BaseU', '_Layer1BaseV')
  // the emission maps switch to layer 1 at 0.5: each by its own switch where the shader has one (the colour map's
  // only in StandardGen9), otherwise by the mask's
  const emission = (own: string) => {
    const sw = v.float(own) ?? v.float('_SwitchEmissionMaskTexUV') ?? 0
    return sw < 0.5 ? colour() : layer1()
  }

  switch (slot) {
    case '_Col0Tex':
      return colour()
    case '_L1Col0Tex':
      return layer1()
    case '_EmissionMaskTex':
    case '_EmissionColorTex':
      return emission(slot === '_EmissionMaskTex' ? '_SwitchEmissionMaskTexUV' : '_SwitchEmissionColorTexUV')
    case '_SphereMapTex':
      return null
    case '_GourndEffectMaskTex': {
      // (uv * a + a.zw - colour offset * a.xy - g.zw) * g.xy
      const a = v.vec4('_Col0Tex_ST')
      const g = v.vec4('_GourndEffectMaskTex_ST')
      if (!a || !g) return null
      const cu = v.float('_ColorBaseU') ?? 0
      const cv = v.float('_ColorBaseV') ?? 0
      return {
        set: v.float('_ColorMapUvIndex') ?? 0,
        su: a[0] * g[0],
        ou: (a[2] - cu * a[0] - g[2]) * g[0],
        sv: a[1] * g[1],
        ov: (a[3] - cv * a[1] - g[3]) * g[1],
      }
    }
    default: {
      const st = v.vec4(`${slot}_ST`)
      if (!st) return null
      const height = slot === '_ParallaxHeightMap'
      const t = {
        set: v.float(height ? '_HeightMapUvIndex' : `_${slot.replace(/Tex$/, '')}UvIndex`) ?? 0,
        ...axes(st, height ? v.float('_HeightBaseU') : null, height ? v.float('_HeightBaseV') : null),
      }
      // (uv - translate) * scale, where the shader has them
      const scroll = (s: number, o: number, axis: 'U' | 'V'): [number, number] => {
        const n = `_${slot.replace(/Tex$/, '')}UV`
        const translate = v.float(`${n}Translate${axis}`)
        if (translate === null) return [s, o]
        const k = v.float(`${n}Scale${axis}`) ?? 1
        return [s * k, (o - translate) * k]
      }
      const [su, ou] = scroll(t.su, t.ou, 'U')
      const [sv, ov] = scroll(t.sv, t.ov, 'V')
      return { set: t.set, su, ou, sv, ov }
    }
  }
}

/**
 * 材质采样 `file` 这张贴图的每个 submesh 的 UV 边：位置就是着色器采样的位置（用上一帧的 uniform，不折回
 * 0..1），每条边四个数（两端的 u、v）。多 pass 共用一份 geometry 时只读一次，同一布局只列一次，同一条边
 * 只列一次；没有任何着色器按网格 UV 采这张贴图时返回 null。见 docs/renderer.md#uv-layout。
 */
function readMeshUvEdges(model: MountedModel, file: string): Float32Array | null {
  const { model: data, meshes } = model.anim
  const materials = data.materials
  const out: number[] = []
  for (let mi = 0; mi < meshes.length; mi++) {
    const parts = new Map<THREE.BufferGeometry, UnityMesh[]>()
    for (const part of meshes[mi].parts) {
      const list = parts.get(part.geometry)
      if (list) list.push(part)
      else parts.set(part.geometry, [part])
    }
    const vertexCount = meshes[mi].md.vertexCount
    for (const [geo, passes] of parts) {
      const submesh = (passes[0].userData as RuntimeMeshPartUserData).submesh
      const mat = materials[submesh.material]
      const texSlots = mat ? Object.entries(mat.textures).filter(([, s]) => s.tex?.file === file) : []
      const index = geo.index
      if (!texSlots.length || !index) continue
      const indices = index.array as ArrayLike<number>
      /** UV sets and transforms already drawn for this geometry */
      const drawn: { uv: UvAttribute; t: UvTransform }[] = []
      for (const [slot] of texSlots) {
        // the first pass whose shader samples the slot
        const part = passes.find((p) => p.material.uniforms[slot])
        const t = part ? slotUvTransform(slot, passValues(part)) : null
        if (!t) continue
        const uv = geo.getAttribute(ATTRIBUTE.texcoord(t.set)) ?? geo.getAttribute(ATTRIBUTE.texcoord(0))
        if (!uv || drawn.some((d) => d.uv === uv && isSameUv(d.t, t))) continue
        drawn.push({ uv, t })
        const values = uv.array as ArrayLike<number>
        const size = uv.itemSize
        const edges = new Set<number>()
        for (let i = 0; i + 2 < indices.length; i += 3) {
          for (let k = 0; k < 3; k++) {
            const a = indices[i + k]
            const b = indices[i + ((k + 1) % 3)]
            const key = Math.min(a, b) * vertexCount + Math.max(a, b)
            if (edges.has(key)) continue
            edges.add(key)
            out.push(
              values[a * size] * t.su + t.ou,
              (size > 1 ? values[a * size + 1] : 0) * t.sv + t.ov,
              values[b * size] * t.su + t.ou,
              (size > 1 ? values[b * size + 1] : 0) * t.sv + t.ov,
            )
          }
        }
      }
    }
  }
  return out.length ? new Float32Array(out) : null
}

/**
 * Reads the UV layout of the model's texture `textureIndex` (of `MountedModel.textures`), as of the last frame
 * (`readMeshUvEdges`). A driver can move a UV transform from frame to frame: the layout is read again only when one
 * did, so a caller polling it gets the same array while nothing moved.
 */
export function createMeshUvEdgesReader(model: MountedModel): (file: string) => Float32Array | null {
  /** the last UV layouts, with the UV inputs they were read at */
  const uvCache = new Map<string, { sig: string; edges: Float32Array | null }>()
  return (file) => {
    if (!file) return null
    const sig = uvSignature(model)
    const hit = uvCache.get(file)
    if (hit?.sig === sig) return hit.edges
    const edges = readMeshUvEdges(model, file)
    uvCache.set(file, { sig, edges })
    return edges
  }
}
