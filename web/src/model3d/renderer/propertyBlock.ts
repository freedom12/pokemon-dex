import * as THREE from 'three'

type Uniforms = Record<string, THREE.IUniform<unknown>>

/**
 * The values a MaterialModifier writes for one renderer material slot, which is the role a
 * MaterialPropertyBlock has in the game: the material stays shared and untouched, and the values
 * are copied into the uniforms right before the draw that uses this block.
 */
export class PropertyBlock {
  private readonly floats = new Map<string, number>()
  private readonly vectors = new Map<string, THREE.Vector4>()

  setFloat(name: string, value: number): void {
    this.floats.set(name, value)
  }

  setVector(name: string, x: number, y: number, z: number, w: number): void {
    const v = this.vectors.get(name)
    if (v) {
      v.set(x, y, z, w)
    } else {
      this.vectors.set(name, new THREE.Vector4(x, y, z, w))
    }
  }

  /** The vector last written under `name`; null when there is none */
  getVector(name: string): THREE.Vector4 | null {
    return this.vectors.get(name) ?? null
  }

  /** The float last written under `name`; null when there is none */
  getFloat(name: string): number | null {
    return this.floats.get(name) ?? null
  }

  /** Copies the values into a material's uniforms; names the shader does not declare are ignored, as in Unity */
  apply(uniforms: Uniforms): void {
    for (const [name, value] of this.floats) {
      const u = uniforms[name]
      if (u) u.value = value
    }
    for (const [name, value] of this.vectors) {
      const u = uniforms[name]
      if (!u) continue
      if (u.value instanceof THREE.Vector4) {
        u.value.copy(value)
      } else {
        u.value = value.clone()
      }
    }
  }
}
