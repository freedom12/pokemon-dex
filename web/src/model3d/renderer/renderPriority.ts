import * as THREE from 'three'
import type { TransparentClusterData } from '../types/model'
import type { RuntimeMesh } from './animationController'

/** float.MaxValue, where the game starts its chain: the first renderer keeps its own distance */
const START_DISTANCE = 3.4028234663852886e38
/** how much nearer than the previous renderer each one is put at most: perspective / orthographic camera */
const STEP = { perspective: 0.01, orthographic: 0.001 }

interface RegisteredCluster {
  node: THREE.Object3D
  renderers: number[]
}

function swap<T>(items: T[], i: number, j: number): void {
  const t = items[i]
  items[i] = items[j]
  items[j] = t
}

/**
 * SmartPoint.Components.RenderPriorityController, for one model.
 *
 * Unity draws transparent renderers far to near, by the distance of their bounds centre from a perspective camera,
 * or by its view depth for an orthographic one. To override that, the game moves the bounds centre of every cluster
 * renderer. OnPreCull (libil2cpp.so 0x23E2BAC) does it every frame: it sorts the registered clusters in place by
 * WorldToScreenPoint(node.position).z with a selection sort, far ones first, then walks them in that order and gives
 * every enabled renderer d = min(d - step, distance of its root bone, of itself when it has none), starting from
 * float.MaxValue, and puts the centre on the camera ray through that bone at distance d. The distances along the
 * chain strictly decrease, so the clusters come out far to near and the renderers of each in array order, while the
 * first renderer keeps its real distance and other transparent renderers blend in by theirs.
 *
 * The viewer never culls, so a moved centre is nothing but the sort distance.
 */
export class RenderPriority {
  /** re-sorted in place like the game's registered list: equal depths keep the order of the last frame that differed */
  private readonly clusters: RegisteredCluster[]
  private readonly view = new THREE.Vector3()
  private readonly world = new THREE.Vector3()

  constructor(clusters: readonly TransparentClusterData[], nodes: readonly THREE.Object3D[]) {
    this.clusters = clusters
      .filter((c) => c.node >= 0)
      .map((c) => ({ node: nodes[c.node], renderers: c.renderers }))
  }

  update(meshes: readonly RuntimeMesh[], camera: THREE.Camera): void {
    const orthographic = camera instanceof THREE.OrthographicCamera
    for (const m of meshes) {
      const center = this.world.copy(m.sort.center).applyMatrix4(m.sort.anchor.matrixWorld)
      m.sort.dist = this.distance(center, camera, orthographic)
    }

    // far clusters first, by the selection sort the game uses
    const depth = this.clusters.map((c) => this.depth(c.node, camera))
    for (let i = 0; i + 1 < depth.length; i++) {
      for (let j = i + 1; j < depth.length; j++) {
        if (depth[i] >= depth[j]) continue
        swap(depth, i, j)
        swap(this.clusters, i, j)
      }
    }

    let d = START_DISTANCE
    const step = orthographic ? STEP.orthographic : STEP.perspective
    for (const c of this.clusters) {
      for (const mi of c.renderers) {
        const m = meshes[mi]
        if (!m?.enabled) continue
        const bone = this.world.setFromMatrixPosition(m.sort.anchor.matrixWorld)
        d = Math.min(d - step, this.distance(bone, camera, orthographic))
        m.sort.dist = d
      }
    }
  }

  /** Unity's transparent sort distance of a world point: from the camera, or along the view axis for an orthographic camera */
  private distance(world: THREE.Vector3, camera: THREE.Camera, orthographic: boolean): number {
    this.view.copy(world).applyMatrix4(camera.matrixWorldInverse)
    return orthographic ? -this.view.z : this.view.length()
  }

  /** WorldToScreenPoint z, the depth the game sorts the cluster nodes by */
  private depth(node: THREE.Object3D, camera: THREE.Camera): number {
    return -this.view.setFromMatrixPosition(node.matrixWorld).applyMatrix4(camera.matrixWorldInverse).z
  }
}
