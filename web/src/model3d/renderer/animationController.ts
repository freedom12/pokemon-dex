import * as THREE from 'three'
import type { AnimationData, AnimationEventData, MeshData, ModelData, SubmeshData } from '../types/model'
import { ATTRIBUTE } from '../vertexAttributes'
import { cutsAtGround } from '../modelFacts'
import type { DrawPart, PartUploadState } from './drawPart'
import type { PropertyBlock } from './propertyBlock'
import { applyShaderProperty } from './shaderProperty'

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

export interface RuntimeMeshPartUserData extends PartUploadState {
  submesh: SubmeshData
  sort: SortKey
  /** 这一部件的绘制协议（drawPart.ts）：任何一遍画它之前都调 `part.upload` */
  part: DrawPart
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
  /** material drivers write here, one block per renderer material slot */
  blocks: Map<number, PropertyBlock>
  sort: SortKey
  userVisible: boolean
  /** the renderer's enabled state in the current pose, before the viewer's own visibility toggle */
  enabled: boolean
}

export interface ExpressionSelection {
  clip: number
  time: number
}

type NodeProp = 'position' | 'quaternion' | 'scale'

/** One track of the loop layer: the node property it drives, and the base clip's track for that property */
interface LoopTrack {
  node: THREE.Bone
  prop: NodeProp
  interp: THREE.Interpolant
  /** The track of the clip on the base layer that drives the same property; null when that clip leaves it alone */
  below: THREE.Interpolant | null
}

/**
 * The animator layer MitakePrefabEntity._loopLayerIndex points at. Its clip keeps running whatever the layer's
 * weight is, and AK_PartsSkel01 events switch that weight (MitakePrefabEntity.AK_PartsSkel01).
 */
interface LoopLayer {
  clip: number
  events: AnimationEventData[]
  tracks: LoopTrack[]
  weight: number
  /** the clip's own clock, seconds */
  time: number
}

const ONE_KEY = new Float32Array([0])
const IDENT = new THREE.Matrix4()
/**
 * 量一次包围盒时，一只网格最多看多少个顶点。多数模型一共也没几个顶点（实测 3.6k–10.5k），于是全都看一遍、
 * 量出来是精确值；只有顶点特别多的才按比例抽样，抽到这么多为止。
 */
const MEASURE_MAX_SAMPLES = 30_000
/** 每个 three 动作对应的模型数据：事件从这里取（动作表、默认动作那些查询在 modelFacts.ts） */
const clipSource = new WeakMap<THREE.AnimationClip, AnimationData>()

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
  clipSource.set(clip, a)
  return clip
}

export class ModelAnimationController {
  readonly model: ModelData
  readonly root: THREE.Group
  readonly nodes: THREE.Bone[]
  readonly meshes: RuntimeMesh[]
  readonly clips: THREE.AnimationClip[]
  readonly mixer: THREE.AnimationMixer
  /**
   * Whether geometry below the model's origin counts as visible while measuring: `MT/GroundEffect1st` discards it,
   * so it must not frame the model. Matches how the viewer draws (`GroundCutPolicy`): with the cut off, the
   * geometry is really there and the extent has to include it.
   */
  readonly applyGroundCut: boolean

  private readonly filteredClips = new Map<number, THREE.AnimationClip>()
  private readonly expressions = new Map<number, ExpressionSelection>()
  private readonly tmpMat = new THREE.Matrix4()
  private readonly nodeByUuid = new Map<string, THREE.Bone>()
  private readonly trackInterpolants = new WeakMap<THREE.KeyframeTrack, THREE.Interpolant>()
  private readonly loopTracks = new Map<string, LoopTrack>()
  private readonly boundsPoint = new THREE.Vector3()
  private readonly boundsSkinned = new THREE.Vector3()
  private readonly boundsWeighted = new THREE.Vector3()
  private readonly boundsMatrix = new THREE.Matrix4()

  private loop: LoopLayer | null = null
  /**
   * A clip change being eased in (`playClipBlended`): the pose the base and loop layers held when the clip changed,
   * the same pose as the layers themselves left it after the last frame, and how far the ease has got. The mixer
   * only writes a node whose value changed, so the eased pose is undone into `clean` before every frame and laid on
   * anew after it: left alone, a node on a flat track keeps its eased value for the rest of the clip.
   */
  private blend: { from: Float64Array; clean: Float64Array; elapsed: number; duration: number } | null = null
  private readonly blendQuat = new THREE.Quaternion()
  /** per node: the renderers read it, so it follows the clip change at once instead of the ease */
  private readonly switched: Uint8Array
  /** false until the base clip / the loop clip has run its first frame, whose events at time 0 still count */
  private mainStarted = false
  private loopStarted = false

  action: THREE.AnimationAction | null = null
  clipIndex = -1
  playing = true
  looping = true
  speed = 1
  /** which visibility group is on display; the game leaves this at the first group */
  visibilityGroupIndex = 0
  /** 只看这些 submesh 时非空（键 `mesh:slot`），其余不画；null 是全部显示（开发页的"隔离"用） */
  private isolatedSlots: Set<string> | null = null

  constructor(
    model: ModelData,
    root: THREE.Group,
    nodes: THREE.Bone[],
    meshes: RuntimeMesh[],
    clips: THREE.AnimationClip[],
    options: { applyGroundCut?: boolean } = {},
  ) {
    this.model = model
    this.root = root
    this.nodes = nodes
    this.meshes = meshes
    this.clips = clips
    this.applyGroundCut = options.applyGroundCut ?? true
    this.mixer = new THREE.AnimationMixer(root)
    for (const node of nodes) this.nodeByUuid.set(node.uuid, node)
    // mesh visibility, eye and mouth cells, scrolling patterns: a state, not a pose
    this.switched = new Uint8Array(nodes.length)
    for (const d of model.shaderDrivers) {
      this.switched[d.node] = 1
      if (d.overrideNode >= 0) this.switched[d.overrideNode] = 1
    }
    for (const d of model.visDrivers) this.switched[d.node] = 1

    const layer =
      model.layers.find((l) => l.index === model.loopLayerIndex) ??
      model.layers.find((l) => l.index !== 0 && l.weight > 0)
    const state = layer ? layer.states.find((s) => s.name === layer.default) || layer.states[0] : undefined
    const clipIndex = state && state.clip >= 0 ? state.clip : -1
    const clip = this.clips[clipIndex]
    if (layer && clip) {
      const tracks: LoopTrack[] = []
      for (const tr of clip.tracks) {
        const dot = tr.name.indexOf('.')
        const node = this.nodeByUuid.get(tr.name.slice(0, dot))
        const prop = tr.name.slice(dot + 1)
        if (node && (prop === 'position' || prop === 'quaternion' || prop === 'scale')) {
          const t: LoopTrack = { node, prop, interp: createTrackInterpolant(tr), below: null }
          tracks.push(t)
          this.loopTracks.set(tr.name, t)
        }
      }
      // the layer starts at its default weight, where Refresh connects it to the layer mixer
      this.loop = { clip: clipIndex, events: clipSource.get(clip)?.events ?? [], tracks, weight: layer.weight, time: 0 }
    }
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

  /**
   * Plays a clip on the base layer. The loop layer is left alone: as in the game it keeps its weight and its
   * phase across clip changes, and the new clip's events take it from there.
   */
  playClip(index: number): void {
    this.mixer.stopAllAction()
    this.resetPose()
    this.blend = null
    this.clipIndex = index
    this.action = null
    this.mainStarted = false

    const full = index >= 0 ? this.clips[index] : undefined
    if (!full) return
    const loop = this.loop
    let clip = full
    if (loop) {
      // while the loop layer is on, its clip wins on the nodes it drives, so the base clip plays without them
      const owned = new Set(this.clips[loop.clip].tracks.map((t) => t.name))
      for (const t of loop.tracks) {
        const tr = full.tracks.find((x) => x.name === `${t.node.uuid}.${t.prop}`)
        t.below = tr ? createTrackInterpolant(tr) : null
      }
      if (owned.size) {
        let filtered = this.filteredClips.get(index)
        if (!filtered) {
          filtered = new THREE.AnimationClip(full.name, full.duration, full.tracks.filter((t) => !owned.has(t.name)))
          this.filteredClips.set(index, filtered)
        }
        clip = filtered
      }
    }
    const act = this.mixer.clipAction(clip)
    act.setLoop(this.looping ? THREE.LoopRepeat : THREE.LoopOnce, Infinity)
    act.clampWhenFinished = true
    act.play()
    this.action = act
  }

  /**
   * Plays a clip on the base layer as `playClip` does, but eases into it: for `duration` seconds the pose is blended
   * from the one the base and loop layers held at the change to the clip's own, so that a change out of a looping
   * idle at any phase does not jump (measured over the models with a roar clip: a plain change from mid-idle to the
   * roar's first frame turns a bone by 22° at the median, 68° at the 90th percentile). The pose left behind is
   * frozen; a node the new clip leaves alone eases to its rest pose. Only the pose is eased: what the renderers
   * read from it (see `switched`) changes with the clip. The game cross-fades between states by the animator's
   * transitions, which the bundles' layer data read here does not carry, so the duration is the caller's.
   */
  playClipBlended(index: number, duration: number): void {
    const from = duration > 0 && this.action ? this.capturePose() : null
    this.playClip(index)
    // until the next frame the layers hold every node at its rest pose
    this.blend = from ? { from, clean: this.capturePose(), elapsed: 0, duration } : null
  }

  /** position, rotation and scale of every node, ten numbers each in `nodes` order */
  private capturePose(into?: Float64Array): Float64Array {
    const out = into ?? new Float64Array(this.nodes.length * 10)
    let o = 0
    for (const b of this.nodes) {
      b.position.toArray(out, o)
      b.quaternion.toArray(out, o + 3)
      b.scale.toArray(out, o + 7)
      o += 10
    }
    return out
  }

  /** `capturePose` the other way round */
  private restorePose(from: Float64Array): void {
    let o = 0
    for (const b of this.nodes) {
      b.position.fromArray(from, o)
      b.quaternion.fromArray(from, o + 3)
      b.scale.fromArray(from, o + 7)
      o += 10
    }
  }

  /** Ends an ease where it is, on the layers' own pose */
  private endBlend(): void {
    if (this.blend) this.restorePose(this.blend.clean)
    this.blend = null
  }

  /** Eases the base and loop layers' pose away from the one a blended clip change started from */
  private applyBlend(): void {
    const blend = this.blend
    if (!blend) return
    const t = Math.min(blend.elapsed / blend.duration, 1)
    // smoothstep: no jump in speed at either end
    const k = t * t * (3 - 2 * t)
    const { from, clean } = blend
    const q = this.blendQuat
    const nodes = this.nodes
    let o = 0
    for (let i = 0; i < nodes.length; i++, o += 10) {
      if (this.switched[i]) continue
      const b = nodes[i]
      b.position.set(
        from[o] + (clean[o] - from[o]) * k,
        from[o + 1] + (clean[o + 1] - from[o + 1]) * k,
        from[o + 2] + (clean[o + 2] - from[o + 2]) * k,
      )
      b.quaternion.copy(q.fromArray(from, o + 3).slerp(q.fromArray(clean, o + 3), k))
      b.scale.set(
        from[o + 7] + (clean[o + 7] - from[o + 7]) * k,
        from[o + 8] + (clean[o + 8] - from[o + 8]) * k,
        from[o + 9] + (clean[o + 9] - from[o + 9]) * k,
      )
    }
    if (t >= 1) this.blend = null
  }

  /**
   * The base clip's playhead, in seconds into the clip, the clip's length, and how many frames the clip counts from
   * 0 to its end (31 for one second at 30 fps; each clip is 30 or 60 fps — `(frames − 1) / duration` over every
   * clip checked). Null in the bind pose.
   */
  getClipTime(): { time: number; duration: number; frames: number } | null {
    const action = this.action
    if (!action) return null
    // from the model's own clip: the action may be playing a copy with the loop's tracks left out
    return {
      time: this.actionLoopTime(),
      duration: action.getClip().duration,
      frames: this.model.animations[this.clipIndex]?.frames ?? 0,
    }
  }

  /**
   * Moves the base clip's playhead to `time` seconds into the clip (the viewer's progress bar). The stretch skipped
   * over does not run its events: the loop layer takes the state the clip's own events leave at `time` — the last
   * one up to there decides its weight, and while it is on its clock reads as though the clip had played on from
   * the event that switched it on, so scrubbing to a time always shows the same pose. A clip with no such event up
   * to `time` leaves the layer as it is. What Unity does with events after a rewind is not known (see the events
   * port); this is the viewer's own rule.
   */
  seek(time: number): void {
    const action = this.action
    if (!action) return
    const duration = action.getClip().duration
    action.time = Math.min(Math.max(time, 0), duration)
    // a one-shot clip that clamped at its end is paused there: it plays on from the new time
    action.paused = false
    this.endBlend()
    this.mixer.update(0)
    // the playhead is where it is now: the next frame must not run the events of the skipped stretch
    this.mainStarted = true
    this.settleLoopLayer(action.time)
  }

  /** Puts the loop layer where the base clip's events up to `time` leave it (see seek) */
  private settleLoopLayer(time: number): void {
    const loop = this.loop
    if (!loop) return
    // the latest one, whatever order the clip lists them in
    let last: AnimationEventData | null = null
    for (const e of this.mainEvents()) {
      if (e.time > time || e.fn !== 'AK_PartsSkel01') continue
      if (!last || e.time >= last.time) last = e
    }
    if (!last) return
    loop.weight = last.int ?? 0
    if (loop.weight === 1) {
      const length = this.clips[loop.clip].duration
      loop.time = length > 0 ? (time - last.time) % length : 0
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
    if (this.blend) this.restorePose(this.blend.clean)
    if (this.playing) {
      const step = dt * this.speed
      const from = this.mainStarted && this.action ? this.action.time : -1
      this.mixer.update(step)
      this.mainStarted = true
      if (this.action) this.passEvents(this.mainEvents(), this.action.getClip().duration, from, this.action.time)
      this.advanceLoop(step)
      if (this.blend) this.blend.elapsed += step
    }
    this.applyLoopLayer()
    this.applyExpressions()
    if (this.blend) {
      this.capturePose(this.blend.clean)
      this.applyBlend()
    }
    this.updatePose()
  }

  private mainEvents(): AnimationEventData[] {
    const c = this.clips[this.clipIndex]
    return (c && clipSource.get(c)?.events) || []
  }

  /**
   * Runs the events a playhead passed since `from`. One that wrapped round fires the rest of the clip and then
   * its start, so the events at time 0 go off on every cycle of a looping clip.
   */
  private passEvents(events: AnimationEventData[], duration: number, from: number, to: number): void {
    if (to < from) {
      for (const e of events) if (e.time > from && e.time <= duration) this.runEvent(e)
      for (const e of events) if (e.time <= to) this.runEvent(e)
    } else {
      for (const e of events) if (e.time > from && e.time <= to) this.runEvent(e)
    }
  }

  /** MitakePrefabEntity has empty handlers for every other event its clips carry (effects, physics) */
  private runEvent(e: AnimationEventData): void {
    const loop = this.loop
    if (e.fn !== 'AK_PartsSkel01' || !loop) return
    const value = e.int ?? 0
    // the game leaves the layer alone while the weight already is that value
    if (Math.trunc(loop.weight) === value) return
    loop.weight = value
    // turning it on also rewinds the clip, and the pose is evaluated at once
    if (value === 1) loop.time = 0
  }

  /** The loop clip's clock moves with the base clip whether the layer is on or off, and its own events fire too */
  private advanceLoop(step: number): void {
    const loop = this.loop
    if (!loop) return
    const duration = this.clips[loop.clip].duration
    const from = this.loopStarted ? loop.time : -1
    loop.time = duration > 0 ? (loop.time + step) % duration : 0
    this.loopStarted = true
    this.passEvents(loop.events, duration, from, loop.time)
  }

  /**
   * Puts the loop layer over the base clip: on, its clip drives the nodes it animates; off, the base clip's own
   * track shows through, or the rest pose where the base clip leaves that node alone. The mixer is not trusted
   * with these nodes: it only writes a node whose blended value changed.
   */
  private applyLoopLayer(): void {
    const loop = this.loop
    if (!loop) return
    const time = this.actionLoopTime()
    for (const t of loop.tracks) {
      const v = loop.weight > 0 ? t.interp.evaluate(loop.time) : t.below && this.action ? t.below.evaluate(time) : null
      if (v) this.writeNode(t.node, t.prop, v)
      else this.restNode(t.node, t.prop)
    }
  }

  private actionLoopTime(): number {
    const a = this.action
    if (!a) return 0
    const duration = a.getClip().duration
    return a.loop === THREE.LoopRepeat && duration > 0 ? a.time % duration : a.time
  }

  private writeNode(node: THREE.Bone, prop: NodeProp, v: ArrayLike<number>): void {
    ;(node as unknown as Record<string, THREE.Vector3 | THREE.Quaternion>)[prop].fromArray(v)
  }

  private restNode(node: THREE.Bone, prop: NodeProp): void {
    const rest = node.userData.rest as RestTransform | undefined
    const key = prop === 'quaternion' ? 'rot' : prop === 'scale' ? 'scl' : 'pos'
    const v = rest?.[key]
    if (v) this.writeNode(node, prop, v.toArray())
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
    for (const tr of clip.tracks) {
      const dot = tr.name.indexOf('.')
      const node = this.nodeByUuid.get(tr.name.slice(0, dot))
      if (!node) continue
      const prop = tr.name.slice(dot + 1) as NodeProp
      const value = this.valueUnderExpressions(tr.name)
      if (value) {
        this.writeNode(node, prop, value)
      } else {
        this.restNode(node, prop)
      }
    }
  }

  /** What the base and loop layers hold for a node property right now; null when neither animates it */
  private valueUnderExpressions(name: string): ArrayLike<number> | null {
    const t = this.loopTracks.get(name)
    const loop = this.loop
    if (t && loop) {
      return loop.weight > 0 ? t.interp.evaluate(loop.time) : t.below && this.action ? t.below.evaluate(this.actionLoopTime()) : null
    }
    return this.action ? this.trackValueAt(this.action, name) : null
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

  /** Brings everything derived from the node transforms up to date: material drivers, visibility, skinning */
  private updatePose(): void {
    this.root.updateMatrixWorld(true)
    this.applyShaderProperties()
    this.applyVisibility()
    this.uploadBones()
  }

  /** MaterialModifier.Update: every ShaderProperty writes into the property blocks of the renderers bound to it */
  private applyShaderProperties(): void {
    for (const d of this.model.shaderDrivers) {
      const block = this.meshes[d.mesh]?.blocks.get(d.slot)
      if (block) applyShaderProperty(d, this.nodes, this.root, block)
    }
  }

  /**
   * Settles the renderers' enabled state for the current pose in the game's order: Update keeps exactly one
   * visibility group on when the model has several, then UpdateRenderStates hands a renderer that has a
   * RendererVisibility to it, whatever its group or prefab state says.
   */
  private applyVisibility(): void {
    for (const m of this.meshes) m.enabled = m.md.enabled !== false
    const groups = this.model.visibilityGroups
    if (groups.length >= 2) {
      this.visibilityGroupIndex = Math.min(Math.max(this.visibilityGroupIndex, 0), groups.length - 1)
      groups.forEach((list, g) => {
        for (const mi of list) {
          const m = this.meshes[mi]
          if (m) m.enabled = g === this.visibilityGroupIndex
        }
      })
    }
    for (const d of this.model.visDrivers) {
      const node = this.nodes[d.node]
      const mesh = this.meshes[d.mesh]
      if (node && mesh) mesh.enabled = Math.abs(node.position.x) >= 0.005
    }
    const filter = this.isolatedSlots
    this.meshes.forEach((m, i) => {
      const visible = m.userVisible && m.enabled
      let any = false
      for (const part of m.parts) {
        const ud = part.userData as RuntimeMeshPartUserData
        const ok = filter === null || filter.has(i + ':' + ud.submesh.slot)
        part.visible = visible && ok
        any = any || ok
      }
      m.group.visible = visible && (filter === null || any)
    })
  }

  /**
   * 只看这些 submesh（键 `mesh:slot`，见 `LoadedModelInfo.parts[].slots`）；传 null 或空数组恢复全部。
   * 一个 submesh 的每个 pass 共用同一个键，所以整块会一起显示。下一帧起生效
   */
  setIsolatedSlots(keys: string[] | null): void {
    this.isolatedSlots = keys && keys.length ? new Set(keys) : null
    this.applyVisibility()
  }

  /** Writes the bone matrices of the current pose into the skinning textures */
  private uploadBones(): void {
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
   * the bone matrices; every vertex of a model of ordinary size is looked at (exact bounds), and only a model with
   * tens of thousands of vertices is sampled (`MEASURE_MAX_SAMPLES`). Meshes hidden at this pose are skipped.
   */
  measureBounds(box: THREE.Box3): THREE.Box3 {
    const anyVisible = this.meshes.some((m) => m.group.visible)
    for (const m of this.meshes) {
      if (!m.group.visible && anyVisible) continue
      this.expandByMesh(box, m)
    }
    return box
  }

  /**
   * One mesh's visible extent, per submesh: a submesh drawn by a cutting material is clamped at the origin plane
   * (the game discards everything below it), the others are measured as they are. Per submesh and not per mesh,
   * because a model can carry both — a ground decal that cuts and a body that does not.
   */
  private expandByMesh(box: THREE.Box3, m: RuntimeMesh): void {
    // 每个子网格一份几何体（它的所有 pass 共用一份，见 modelRuntime 的 mountModel）：按几何体去重
    const seen = new Set<THREE.BufferGeometry>()
    const submeshes: { geometry: THREE.BufferGeometry; position: THREE.BufferAttribute; cut: boolean }[] = []
    for (const part of m.parts) {
      const { geometry } = part
      if (seen.has(geometry)) continue
      seen.add(geometry)
      const position = geometry.getAttribute(ATTRIBUTE.position) as THREE.BufferAttribute | undefined
      if (!position) continue
      const material = (part.userData as Partial<RuntimeMeshPartUserData> | undefined)?.submesh?.material
      const cut =
        this.applyGroundCut && material !== undefined && cutsAtGround(this.model.materials[material] ?? null)
      submeshes.push({ geometry, position, cut })
    }
    if (!submeshes.length) return

    // 把所有子网格的索引连起来数，每隔 step 个取一个：顶点少的模型 step=1（每个顶点都看，量出来是精确值），
    // 顶点特别多的才抽样到 MEASURE_MAX_SAMPLES 为止。样本密度按各子网格的顶点数摊开，只取它真正画到的顶点。
    let total = 0
    for (const { geometry, position } of submeshes) total += geometry.index ? geometry.index.count : position.count
    const step = Math.max(1, Math.ceil(total / MEASURE_MAX_SAMPLES))
    const nodeMatrix = m.md.node >= 0 ? this.nodes[m.md.node].matrixWorld : IDENT
    let cursor = 0
    for (const { geometry, position, cut } of submeshes) {
      const skinIndex = m.skin && m.boneData ? geometry.getAttribute(ATTRIBUTE.skinIndex) : null
      const skinWeight = m.skin && m.boneData ? geometry.getAttribute(ATTRIBUTE.skinWeight) : null
      const skinned = !!m.skin && !!m.boneData && !!skinIndex && !!skinWeight
      // 有索引就按这个子网格自己的顶点取：同一份顶点缓冲被几个子网格共用，不按索引会把别人的顶点算进来
      const index = geometry.index
      const count = index ? index.count : position.count

      const addVertex = (vertex: number): void => {
        const v = this.boundsPoint.fromArray(position.array, vertex * 3)
        if (skinned && skinIndex && skinWeight && m.boneData) {
          const out = this.boundsSkinned.set(0, 0, 0)
          for (let k = 0; k < 4; k++) {
            const w = skinWeight.array[vertex * 4 + k]
            if (!w) continue
            const bone = skinIndex.array[vertex * 4 + k]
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
        // 被地面切掉的顶点在原点平面以下看不见：量到平面上为止
        if (cut && v.y < 0) v.y = 0
        box.expandByPoint(v)
      }

      // 接着上一个子网格的相位往下取，跨子网格的间距也均匀
      for (let i = (step - (cursor % step)) % step; i < count; i += step) addVertex(index ? Number(index.array[i]) : i)
      cursor += count
      // 每个子网格的最后一个顶点也看一眼：极值常常正好落在它上面
      if (count > 0) addVertex(index ? Number(index.array[count - 1]) : count - 1)
    }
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
    // the samples move the clip like running frames do, so its events fire and the loop layer follows
    const loop = this.loop
    const savedWeight = loop ? loop.weight : 0
    const savedTime = loop ? loop.time : 0
    const wasStarted = this.mainStarted
    const wasLoopStarted = this.loopStarted
    this.mainStarted = false
    this.loopStarted = false
    let prev = 0
    for (let i = 0; i < count; i++) {
      // stay short of the end so a non-looping clip never finishes (and pauses) while being sampled
      const t = clip ? (i * clip.duration) / count : 0
      const from = this.mainStarted && this.action ? this.action.time : -1
      this.mixer.setTime(t)
      this.mainStarted = true
      if (this.action) this.passEvents(this.mainEvents(), this.action.getClip().duration, from, this.action.time)
      this.advanceLoop(Math.max(0, t - prev))
      prev = t
      this.applyLoopLayer()
      this.applyExpressions()
      this.updatePose()
      this.measureBounds(box)
    }
    this.mixer.setTime(0)
    if (loop) {
      loop.weight = savedWeight
      loop.time = savedTime
    }
    this.mainStarted = wasStarted
    this.loopStarted = wasLoopStarted
    this.applyLoopLayer()
    this.applyExpressions()
    this.updatePose()
    return box
  }
}
