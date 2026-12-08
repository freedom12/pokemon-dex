import * as THREE from 'three'
import type {
  AnimationData,
  AnimationItemInfo,
  ExpressionChannelInfo,
  MeshData,
  ModelData,
  SubmeshData,
} from '../types'
import type { MaterialUserData } from './materialFactory'

export interface RestTransform {
  pos: THREE.Vector3
  rot: THREE.Quaternion
  scl: THREE.Vector3
}

export interface SortKey {
  anchor: THREE.Object3D
  center: THREE.Vector3
  dist: number
}

export interface RuntimeMeshPartUserData {
  skinned: boolean
  node: THREE.Bone
  boneTex: THREE.DataTexture | null
  submesh: SubmeshData
  sort: SortKey
}

export interface RuntimeMesh {
  md: MeshData
  group: THREE.Group
  skin: {
    bones: THREE.Bone[]
    inv: THREE.Matrix4[]
  } | null
  boneTex: THREE.DataTexture | null
  boneData: Float32Array | null
  parts: THREE.Mesh<THREE.BufferGeometry, THREE.RawShaderMaterial>[]
  sort: SortKey
  userVisible: boolean
  driverVisible: boolean
}

export interface ExpressionSelection {
  clip: number
  time: number
}

interface ClipMeta {
  loop: boolean
  src: AnimationData
}

const ONE_KEY = new Float32Array([0])
const IDENT = new THREE.Matrix4()
const UV_MAP: Readonly<Record<string, string>> = {
  ColorUVTranslate: '_ColorBase',
  Layer1UVTranslate: '_Layer1Base',
  Trans: '_Mask0UVTranslate',
}
/** ShaderProperty.PropertyType values the game writes as one texture ST vector (uvScale, translate) */
const ST_VECTOR_TYPES: ReadonlySet<number> = new Set([2, 3, 4, 6, 7])
const clipMetaMap = new WeakMap<THREE.AnimationClip, ClipMeta>()

function createTrackInterpolant(track: THREE.KeyframeTrack): THREE.Interpolant {
  switch (track.getInterpolation()) {
    case THREE.InterpolateDiscrete:
      return track.InterpolantFactoryMethodDiscrete()
    case THREE.InterpolateSmooth:
      return track.InterpolantFactoryMethodSmooth()
    default:
      return track.InterpolantFactoryMethodLinear()
  }
}

export function buildThreeClip(
  a: AnimationData,
  bin: ArrayBuffer,
  nodes: THREE.Bone[],
): THREE.AnimationClip {
  const n = a.frames
  const dt = a.duration / Math.max(1, n - 1)
  const times = new Float32Array(n)
  for (let i = 0; i < n; i++) times[i] = i * dt - 1e-6

  const tracks: THREE.KeyframeTrack[] = []
  const nodeByUuid = new Map<string, THREE.Bone>()
  for (const node of nodes) nodeByUuid.set(node.uuid, node)

  const pickTimes = (ref: [number, number], compSize: number) =>
    ref[1] / 4 / compSize === 1 ? ONE_KEY : times

  for (const t of a.tracks) {
    const node = nodes[t.node]
    if (!node) continue
    const id = node.uuid
    if (t.pos) {
      tracks.push(
        new THREE.VectorKeyframeTrack(
          `${id}.position`,
          pickTimes(t.pos, 3),
          new Float32Array(bin, t.pos[0], t.pos[1] / 4),
        ),
      )
    }
    if (t.rot) {
      tracks.push(
        new THREE.QuaternionKeyframeTrack(
          `${id}.quaternion`,
          pickTimes(t.rot, 4),
          new Float32Array(bin, t.rot[0], t.rot[1] / 4),
        ),
      )
    }
    if (t.scl) {
      tracks.push(
        new THREE.VectorKeyframeTrack(
          `${id}.scale`,
          pickTimes(t.scl, 3),
          new Float32Array(bin, t.scl[0], t.scl[1] / 4),
        ),
      )
    }
  }

  for (const tr of tracks) {
    const dot = tr.name.indexOf('.')
    const uuid = dot >= 0 ? tr.name.slice(0, dot) : ''
    const node = nodeByUuid.get(uuid)
    if (node && /^CusAnim(Mat|Vis)_/.test(node.name)) {
      tr.setInterpolation(THREE.InterpolateDiscrete)
    }
  }

  const clip = new THREE.AnimationClip(a.state || a.name, a.duration, tracks)
  clipMetaMap.set(clip, { loop: a.loop, src: a })
  return clip
}

export class ModelAnimationController {
  readonly model: ModelData
  readonly root: THREE.Group
  readonly nodes: THREE.Bone[]
  readonly meshes: RuntimeMesh[]
  readonly clips: THREE.AnimationClip[]
  readonly mixer: THREE.AnimationMixer

  private readonly filteredClips = new Map<number, THREE.AnimationClip>()
  private readonly expressions = new Map<number, ExpressionSelection>()
  private readonly tmpMat = new THREE.Matrix4()
  private readonly nodeByUuid = new Map<string, THREE.Bone>()
  private readonly trackInterpolants = new WeakMap<THREE.KeyframeTrack, THREE.Interpolant>()
  private readonly boundsPoint = new THREE.Vector3()
  private readonly boundsSkinned = new THREE.Vector3()
  private readonly boundsWeighted = new THREE.Vector3()
  private readonly boundsMatrix = new THREE.Matrix4()

  action: THREE.AnimationAction | null = null
  clipIndex = -1
  playing = true
  looping = true
  speed = 1

  constructor(
    model: ModelData,
    root: THREE.Group,
    nodes: THREE.Bone[],
    meshes: RuntimeMesh[],
    clips: THREE.AnimationClip[],
  ) {
    this.model = model
    this.root = root
    this.nodes = nodes
    this.meshes = meshes
    this.clips = clips
    this.mixer = new THREE.AnimationMixer(root)
    for (const node of nodes) this.nodeByUuid.set(node.uuid, node)
  }

  private getLoopLayerClips(): number[] {
    const out: number[] = []
    for (const L of this.model.layers) {
      if (L.index === 0 || !(L.weight > 0)) continue
      const st = L.states.find((s) => s.name === L.default) || L.states[0]
      if (st && st.clip >= 0) out.push(st.clip)
    }
    return out
  }

  getOrderedAnimations(): AnimationItemInfo[] {
    const exprClips = new Set<number>()
    const order: number[] = []
    for (const L of this.model.layers) {
      if (L.index === 0) {
        L.states.forEach((s) => {
          if (s.clip >= 0 && !order.includes(s.clip)) order.push(s.clip)
        })
      } else {
        L.states.forEach((s) => {
          if (s.clip >= 0) exprClips.add(s.clip)
        })
      }
    }
    this.clips.forEach((_c, i) => {
      if (!order.includes(i) && !exprClips.has(i)) order.push(i)
    })
    return order.map((i) => {
      const clip = this.clips[i]
      const meta = clipMetaMap.get(clip)
      return {
        index: i,
        name: clip.name,
        duration: clip.duration,
        loop: !!meta?.loop,
      }
    })
  }

  getDefaultClipIndex(): number {
    const def = this.model.layers.find((l) => l.index === 0)
    const defClip = def ? (def.states.find((s) => s.name === def.default)?.clip ?? -1) : -1
    if (defClip >= 0) return defClip
    return this.clips.findIndex((c) => clipMetaMap.get(c)?.loop)
  }

  getExpressionChannels(): ExpressionChannelInfo[] {
    const channels: ExpressionChannelInfo[] = []
    for (const L of this.model.layers) {
      if (L.index === 0 || L.weight > 0) continue
      for (const s of L.states) {
        if (s.clip < 0) continue
        const clip = this.clips[s.clip]
        const meta = clipMetaMap.get(clip)
        if (!meta) continue
        const src = meta.src
        // The game reads these clips as lookup tables: pattern i shows the pose at (i - 1) / 3 s
        const count = Math.round(src.duration * 3)
        const steps: number[] = []
        for (let k = 0; k < count; k++) steps.push(k / 3)
        if (steps.length > 0) {
          channels.push({
            layerIndex: L.index,
            label: L.name.replace(' Layer', ''),
            clipIndex: s.clip,
            steps,
          })
        }
      }
    }
    return channels
  }

  resetPose(): void {
    for (const b of this.nodes) {
      const rest = b.userData.rest as RestTransform | undefined
      if (!rest) continue
      b.position.copy(rest.pos)
      b.quaternion.copy(rest.rot)
      b.scale.copy(rest.scl)
    }
  }

  playClip(index: number): void {
    this.mixer.stopAllAction()
    this.resetPose()
    this.clipIndex = index
    this.action = null

    const loops = this.getLoopLayerClips()
    const overridden = new Set(loops.flatMap((k) => this.clips[k].tracks.map((t) => t.name)))
    for (const k of loops) {
      if (k === index) continue
      const la = this.mixer.clipAction(this.clips[k])
      la.setLoop(THREE.LoopRepeat, Infinity)
      la.play()
    }

    if (index >= 0 && this.clips[index]) {
      let clip = this.clips[index]
      if (overridden.size && !loops.includes(index)) {
        let filtered = this.filteredClips.get(index)
        if (!filtered) {
          filtered = new THREE.AnimationClip(
            clip.name,
            clip.duration,
            clip.tracks.filter((t) => !overridden.has(t.name)),
          )
          this.filteredClips.set(index, filtered)
        }
        clip = filtered
      }
      const act = this.mixer.clipAction(clip)
      act.setLoop(this.looping ? THREE.LoopRepeat : THREE.LoopOnce, Infinity)
      act.clampWhenFinished = true
      act.play()
      this.action = act
    }
  }

  setExpression(layerIndex: number, selection: ExpressionSelection | null): void {
    const prev = this.expressions.get(layerIndex)
    if (prev && (!selection || prev.clip !== selection.clip)) {
      this.restoreExpressionNodes(this.clips[prev.clip])
    }
    if (!selection) {
      this.expressions.delete(layerIndex)
    } else {
      this.expressions.set(layerIndex, selection)
    }
  }

  clearExpressions(): void {
    for (const sel of this.expressions.values()) this.restoreExpressionNodes(this.clips[sel.clip])
    this.expressions.clear()
  }

  update(dt: number): void {
    if (this.playing) {
      this.mixer.update(dt * this.speed)
    }
    this.applyExpressions()
    this.applyDrivers()
    this.updateBones()
  }

  applyExpressions(): void {
    for (const sel of this.expressions.values()) {
      const clip = this.clips[sel.clip]
      if (!clip) continue
      for (const tr of clip.tracks) {
        const dot = tr.name.indexOf('.')
        const uuid = tr.name.slice(0, dot)
        const prop = tr.name.slice(dot + 1)
        const node = this.nodeByUuid.get(uuid)
        if (!node) continue
        const v = createTrackInterpolant(tr).evaluate(sel.time) as ArrayLike<number>
        if (prop === 'quaternion') {
          node.quaternion.fromArray(v)
        } else if (prop === 'position') {
          node.position.fromArray(v)
        } else if (prop === 'scale') {
          node.scale.fromArray(v)
        }
      }
    }
  }

  /**
   * Hands the nodes an expression clip was overriding back to the animation: the game does this by dropping the
   * layer weight to 0. The mixer only writes a node when its value changes, so the value the base / always-on
   * layers hold right now has to be written here, otherwise the node keeps the last expression pose.
   */
  private restoreExpressionNodes(clip: THREE.AnimationClip | undefined): void {
    if (!clip) return
    const loops = this.getLoopLayerClips()
      .filter((k) => k !== this.clipIndex)
      .map((k) => this.mixer.existingAction(this.clips[k]))
      .filter((a): a is THREE.AnimationAction => !!a)
    for (const tr of clip.tracks) {
      const dot = tr.name.indexOf('.')
      const node = this.nodeByUuid.get(tr.name.slice(0, dot))
      if (!node) continue
      const prop = tr.name.slice(dot + 1)
      const target = (node as unknown as Record<string, THREE.Vector3 | THREE.Quaternion>)[prop]
      // same precedence as playClip: an always-on layer wins over the clip that is playing
      const owner = loops.find((a) => a.getClip().tracks.some((t) => t.name === tr.name)) ?? this.action
      const value = owner ? this.trackValueAt(owner, tr.name) : null
      if (value) {
        target.fromArray(value)
      } else {
        const rest = node.userData.rest as RestTransform | undefined
        const key = prop === 'quaternion' ? 'rot' : prop === 'scale' ? 'scl' : 'pos'
        const v = rest?.[key]
        if (v) target.fromArray(v.toArray())
      }
    }
  }

  private trackValueAt(action: THREE.AnimationAction, name: string): number[] | null {
    const clip = action.getClip()
    const track = clip.tracks.find((t) => t.name === name)
    if (!track) return null
    let interp = this.trackInterpolants.get(track)
    if (!interp) {
      interp = createTrackInterpolant(track)
      this.trackInterpolants.set(track, interp)
    }
    const time = action.loop === THREE.LoopRepeat ? action.time % clip.duration : action.time
    return Array.from(interp.evaluate(time) as ArrayLike<number>)
  }

  applyDrivers(): void {
    for (const d of this.model.uvDrivers) {
      const node = this.nodes[d.node]
      const mesh = this.meshes[d.mesh]
      if (!node || !mesh) continue
      // Unity space: ShaderProperty.Apply offsets the texture by (x * uvScale.x * 100, -y * uvScale.y * 100);
      // the separate U / V float drivers keep +y
      const ux = -node.position.x * 100
      const uy = (ST_VECTOR_TYPES.has(d.propertyType) ? -node.position.y : node.position.y) * 100
      for (const part of mesh.parts) {
        const partUd = part.userData as RuntimeMeshPartUserData
        if (partUd.submesh.slot !== d.slot) continue
        const u = part.material.uniforms
        const matUd = part.material.userData as MaterialUserData
        const base = matUd.baseUniforms
        if (!u || !base) continue

        if (d.propertyType === 0) {
          const fm = node.name.match(/_F_(.+)$/)
          const candidates = [fm ? `_${fm[1]}` : '', `_${d.property}`].filter(Boolean)
          const un = candidates.find((n) => u[n] !== undefined)
          if (un && typeof u[un].value === 'number') {
            u[un].value = node.position.x * 100
          }
          continue
        }

        const isScale = /Scale$/.test(d.property)
        const p = d.property.replace(/UVTranslate$|UVScale$/, '')
        const candidates = [
          UV_MAP[d.property],
          `_${d.property}`,
          `_${p}${isScale ? 'UVScale' : 'UVTranslate'}`,
        ].filter((x): x is string => !!x)

        for (const pre of candidates) {
          if (u[`${pre}U`] !== undefined || u[`${pre}V`] !== undefined) {
            if (isScale) {
              if (u[`${pre}U`]) u[`${pre}U`].value = node.scale.x
              if (u[`${pre}V`]) u[`${pre}V`].value = node.scale.y
            } else {
              const sx = d.uvScale[0] || 1
              const sy = d.uvScale[1] || 1
              if (u[`${pre}U`]) u[`${pre}U`].value = (base[`${pre}U`] || 0) + ux * sx
              if (u[`${pre}V`]) u[`${pre}V`].value = (base[`${pre}V`] || 0) + uy * sy
            }
            break
          }
        }
      }
    }

    for (const m of this.meshes) m.driverVisible = true
    for (const d of this.model.visDrivers) {
      const node = this.nodes[d.node]
      const mesh = this.meshes[d.mesh]
      if (!node || !mesh) continue
      if (Math.abs(node.position.x) <= 0.005) mesh.driverVisible = false
    }
    for (const m of this.meshes) {
      m.group.visible = m.userVisible && m.driverVisible && m.md.enabled !== false
    }
  }

  updateBones(): void {
    this.root.updateMatrixWorld(true)
    for (const m of this.meshes) {
      if (!m.skin || !m.boneData || !m.boneTex) continue
      const { bones, inv } = m.skin
      for (let i = 0; i < bones.length; i++) {
        this.tmpMat.multiplyMatrices(bones[i].matrixWorld, inv[i])
        this.tmpMat.toArray(m.boneData, i * 16)
      }
      m.boneTex.needsUpdate = true
    }
  }

  /**
   * Expands `box` with the model's extent in the current pose. Skinned vertices are evaluated from
   * the bone matrices (at most ~2000 samples per mesh); meshes hidden at this pose are skipped.
   */
  measureBounds(box: THREE.Box3): THREE.Box3 {
    const anyVisible = this.meshes.some((m) => m.group.visible)
    for (const m of this.meshes) {
      if (!m.group.visible && anyVisible) continue
      const geo = m.parts[0]?.geometry
      const position = geo?.getAttribute('a_POSITION0')
      if (!geo || !position) continue
      const positions = position.array
      const count = positions.length / 3
      const step = Math.max(1, Math.floor(count / 2000))
      const skinIndex = m.skin && m.boneData ? geo.getAttribute('a_skinIndex') : null
      const skinWeight = m.skin && m.boneData ? geo.getAttribute('a_skinWeight') : null
      const skinned = !!m.skin && !!m.boneData && !!skinIndex && !!skinWeight
      const nodeMatrix = m.md.node >= 0 ? this.nodes[m.md.node].matrixWorld : IDENT

      for (let i = 0; i < count; i += step) {
        const v = this.boundsPoint.fromArray(positions, i * 3)
        if (skinned && skinIndex && skinWeight && m.boneData) {
          const out = this.boundsSkinned.set(0, 0, 0)
          for (let k = 0; k < 4; k++) {
            const w = skinWeight.array[i * 4 + k]
            if (!w) continue
            const bone = skinIndex.array[i * 4 + k]
            this.boundsWeighted
              .copy(v)
              .applyMatrix4(this.boundsMatrix.fromArray(m.boneData, bone * 16))
              .multiplyScalar(w)
            out.add(this.boundsWeighted)
          }
          v.copy(out)
        } else {
          v.applyMatrix4(nodeMatrix)
        }
        box.expandByPoint(v)
      }
    }
    return box
  }

  /**
   * Bounds the model over the whole clip that is playing: the clip is sampled evenly and the poses
   * are unioned, so the result does not depend on the frame the clip happens to be in. The clip is
   * rewound to its start afterwards.
   */
  sampleClipBounds(samples = 12): THREE.Box3 {
    const box = new THREE.Box3()
    const clip = this.action ? this.clips[this.clipIndex] : null
    const count = clip ? Math.max(1, samples) : 1
    for (let i = 0; i < count; i++) {
      // stay short of the end so a non-looping clip never finishes (and pauses) while being sampled
      this.mixer.setTime(clip ? (i * clip.duration) / count : 0)
      this.applyDrivers()
      this.updateBones()
      this.measureBounds(box)
    }
    this.mixer.setTime(0)
    this.applyDrivers()
    this.updateBones()
    return box
  }
}
