import * as THREE from 'three'
import { ShaderPropertyType } from '../types/model'
import type { ShaderPropertyDriver } from '../types/model'
import { toUnityX } from '../builder/space'
import type { PropertyBlock } from './propertyBlock'

const COLOR_ST = '_Col0Tex_ST'
const LAYER_ST = '_L1Col0Tex_ST'
const GROUND_MASK_ST = '_GourndEffectMaskTex_ST'
const DISPLACE_ST = '_DisplaceMap_ST'

const tmpMat = new THREE.Matrix4()

/**
 * Evaluates one ShaderProperty against the current pose and writes the result into the property block,
 * arm for arm as MitakePrefabEntity.ShaderProperty.Apply does each frame.
 *
 * The formulas are the game's, in Unity space: `p` is textureTransform.localPosition, `s` its uvScale
 * and `o` overrideTextureTransform.localPosition. Node positions are stored in three space (the decoder
 * mirrors them, see `builder/space.ts`), so they are converted back once on the way in.
 */
export function applyShaderProperty(
  d: ShaderPropertyDriver,
  nodes: readonly THREE.Object3D[],
  root: THREE.Object3D,
  block: PropertyBlock,
): void {
  const node = nodes[d.node]
  if (!node) return
  const overrideNode = d.overrideNode >= 0 ? nodes[d.overrideNode] : undefined
  // 游戏的公式要 Unity 空间的坐标：节点位置在 three 空间里，镜像的规则只在 builder/space.ts
  const px = toUnityX(node.position.x)
  const py = node.position.y
  const ox = overrideNode ? toUnityX(overrideNode.position.x) : 0
  let sx = d.uvScale[0]
  let sy = d.uvScale[1]
  // the shader samples uv * (sx, sy) + (u, v)
  const st = (name: string, u: number, v: number) => block.setVector(name, sx, sy, u, v)

  // ShaderProperty.Setup turns the Float named DisplaceHeight into a NegateFloat
  const type =
    d.propertyType === ShaderPropertyType.Float && d.property === 'DisplaceHeight'
      ? ShaderPropertyType.NegateFloat
      : d.propertyType

  switch (type) {
    case ShaderPropertyType.Float:
      block.setFloat(`_${d.property}`, -px * 100)
      break
    case ShaderPropertyType.UV:
      block.setFloat(`_${d.property}U`, -px * 100)
      block.setFloat(`_${d.property}V`, py * 100)
      break
    case ShaderPropertyType.ColorUV:
      st(COLOR_ST, px * sx * 100, -py * sy * 100)
      break
    case ShaderPropertyType.LayerUV:
      st(LAYER_ST, px * sx * 100, -py * sy * 100)
      break
    case ShaderPropertyType.OverrideScaleColorUV:
      sx = node.scale.x
      sy = node.scale.y
      st(COLOR_ST, px * sx * 100, -py * sy * 100)
      break
    case ShaderPropertyType.SeparateColorUV:
      // v follows overrideTextureTransform.x instead of textureTransform.y
      st(COLOR_ST, px * sx * 100, -ox * sy * 100)
      break
    case ShaderPropertyType.GroundEffectMaskUV:
      st(GROUND_MASK_ST, px * 100, -py * 100)
      break
    case ShaderPropertyType.DisplacementUV:
      st(DISPLACE_ST, px * sx * 100, -py * sy * 100)
      break
    case ShaderPropertyType.MaskU:
      block.setFloat('_Mask0UVTranslateU', -px * 100)
      break
    case ShaderPropertyType.NegateFloat:
      // Apply passes the negated property id, which no shader property has: nothing is written
      break
    case ShaderPropertyType.BillboardScale: {
      // Transform.GetWorldScaleLossy().x: the length of the world matrix's x axis, relative to the model root
      const e = tmpMat.copy(root.matrixWorld).invert().multiply(node.matrixWorld).elements
      block.setFloat('_BillboardScale', Math.hypot(e[0], e[1], e[2]))
      break
    }
    default:
      break
  }
}
