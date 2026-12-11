// ─── 地上的名牌：每只宝可梦脚前的地上写着它的名字和身高 ────────────────────────
//
// 画面中心进到哪一只的包围盒，它前面的地上就显出它的名牌，之后跟着它一起走、一起出画。同一家族的几只挨着
// 排，第二只起不写名字，顶上只写形态名 —— 照形态名自己的字和颜色（小一号、浅一点），不顶成名字的大字。
// 雌性的那几只没有形态名，写「雌性的样子」。超极巨化的排在队尾，离家族远，照旧写全名。
//
// 镜头贴着地面看过去，平铺在地上的字会被压扁。所以字照常画在画布上，地上的面片顺着离镜头远近的方向拉长
// （见 place），画面里的字才是方的。字的大小、离模型多远都按画面高度算，退远了它在画面里还是那么大。

import * as THREE from 'three'
import type { LineupEntry, Row, Stop } from './row'

/** 名字的字在画面里多高，占画面高度的这么多；形态名和身高的字是它的几成 */
const NAME = 0.03
const FORM = 0.6
const HEIGHT = 0.6
const LEADING = 1.3
/** 字的四周留多少，按名字的字高算 */
const PAD_X = 0.25
const PAD_Y = 0.08
/** 名牌离镜头近的那条边，离模型的原点多远 */
const NEAR = 0.4
/** 名牌的另一头和模型之间留多少 */
const CLEAR = 0.015
/** 模型伸向镜头的那一段只算这么多：脚多半站在包围盒靠里的半截，探出去的多是头、叶子和尾巴 */
const FRONT_SHARE = 0.5
/** 放不下时，缩到原来的这么多还放得下才放 */
const MIN_FIT = 0.45
/** 出了画面这么多之后才收起名牌 */
const OFF_SCREEN = 0.2
const FADE_IN = 0.25
const FADE_OUT = 0.15
/** 画布比它在屏幕上的大小多画几倍，缩小了看才清楚 */
const SUPERSAMPLE = 3
const FONT = '"PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", "Noto Sans SC", sans-serif'
const INK = '#1f2733'
const INK_SOFT = '#46525f'
/** 雌性那一行的形态名：它们自己没有形态名，模型和雄性不一样的就是雌性的样子 */
const FEMALE_FORM = '雌性的样子'

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

/** 条目 id 的头六个字是图鉴号：同一家族的形态、雌性、超极巨化都一样 */
const family = (entry: LineupEntry): string => entry.id.slice(0, 6)

/** 是不是同一家族里挨着排的后面几只；超极巨化的不算，它们排在队尾 */
const kin = (before: Stop | undefined, entry: LineupEntry): boolean =>
  !!before && !before.failed && !before.entry.gigantamax && !entry.gigantamax && family(before.entry) === family(entry)

/** 名牌上写什么，和顶上那一行是不是形态名 */
export interface LabelText {
  /** 顶上那一行 */
  head: string
  /** 跟在名字后面的形态名；名字省掉的时候为空 */
  form: string
  /** 顶上那一行写的是形态名：小一号、颜色浅一点 */
  small: boolean
}

/**
 * 名牌的文字：第一只写名字，后面同家族的省掉名字、顶上只写形态名（照形态名那副字，别顶成名字的大字）。
 * 雌性的那几只写「雌性的样子」；形态名也没有的（同一只的重复行）退回写名字
 */
export function labelText(entry: LineupEntry, before: Stop | undefined): LabelText {
  const close = kin(before, entry)
  const shape = [(entry.form ?? '').trim(), entry.female ? FEMALE_FORM : ''].filter(Boolean).join(' ')
  // 同家族的后面几只：名字省掉，顶上就写这一行
  const sole = close ? shape : ''
  return { head: sole || entry.name, form: close ? '' : shape, small: !!sole }
}

/** 一块平铺在地上的矩形面片，上面是画着字的画布 */
interface Plate {
  mesh: THREE.Mesh<THREE.PlaneGeometry, THREE.MeshBasicMaterial>
  /** 画的内容多宽、多高（还没拉长），除以当时的画面高度 */
  width: number
  height: number
  stop: Stop | null
  opacity: number
}

export class FloorLabel {
  private readonly buffer: HTMLCanvasElement
  private readonly anisotropy: number
  private readonly scene: THREE.Scene
  /** 正在显示的，按宝可梦 */
  private readonly plates = new Map<Stop, Plate>()
  /** 用完收回来、还能再用的面片 */
  private readonly idle: Plate[] = []

  constructor(scene: THREE.Scene, buffer: HTMLCanvasElement, anisotropy: number) {
    this.buffer = buffer
    this.anisotropy = anisotropy
    this.scene = scene
  }

  dispose(): void {
    for (const plate of [...this.plates.values(), ...this.idle]) this.release(plate)
    this.plates.clear()
    this.idle.length = 0
  }

  /**
   * 每帧。`x` 是画面中心在队伍里的位置，`entered` 是画面中心在它的包围盒里的那一只：它和它左边画面里还看得见的
   * 每一只都有一块名牌
   */
  update(row: Row, x: number, entered: number, view: number, camera: THREE.PerspectiveCamera, dt: number): void {
    const keep: number[] = []
    const left = x - (view * camera.aspect) / 2 - OFF_SCREEN * view
    for (let i = entered; ; i--) {
      const stop = row.at(i)
      if (!stop?.slot) break
      // 失败的是块空地：没有名牌，位置也未必是真的，不拿它判断出没出画
      if (stop.failed) continue
      if (stop.slot.right < left) break
      if (stop.slot.left <= x) keep.push(i)
    }
    for (const [stop, plate] of this.plates) {
      if (keep.some((i) => row.at(i) === stop)) continue
      plate.opacity -= dt / FADE_OUT
      if (plate.opacity > 0) continue
      plate.mesh.visible = false
      this.plates.delete(stop)
      this.idle.push(plate)
    }
    for (const i of keep) {
      const stop = row.at(i) as Stop
      let plate = this.plates.get(stop)
      if (!plate) {
        plate = this.take()
        this.plates.set(stop, plate)
        this.draw(plate, stop, row.at(i - 1), view, camera)
      }
      plate.opacity = clamp(plate.opacity + dt / FADE_IN, 0, 1)
      plate.mesh.visible = this.place(plate, view, row.shift, camera, this.breadth(row, i))
      if (plate.mesh.visible) plate.mesh.material.opacity = plate.opacity
    }
  }

  /** 它这一段地上放得下多宽的名牌：自己的宽，加上和前后两只之间的空地各算一半 */
  private breadth(row: Row, i: number): number {
    const slot = row.at(i)?.slot
    if (!slot) return 0
    const free = (dir: 1 | -1): number => {
      let other = row.at(i + dir)
      for (let n = i + dir; other; n += dir, other = row.at(n)) {
        if (other.slot && !other.failed) {
          const gap = dir > 0 ? other.slot.left - slot.right : slot.left - other.slot.right
          return Math.max(0, gap / 2)
        }
      }
      // 队伍到了头，随便放
      return slot.gap + 1
    }
    return slot.right - slot.left + 2 * Math.min(free(-1), free(1))
  }

  private take(): Plate {
    const plate = this.idle.pop() ?? this.makePlate()
    plate.opacity = 0
    plate.mesh.visible = false
    this.scene.add(plate.mesh)
    return plate
  }

  /** 把面片从场景里拿掉，放掉它占的东西；面片本身还留着 */
  private release(plate: Plate): void {
    plate.mesh.removeFromParent()
    plate.mesh.material.map?.dispose()
    plate.mesh.material.dispose()
    plate.mesh.geometry.dispose()
  }

  private makePlate(): Plate {
    const mesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        // 先给一张空的：有贴图和没贴图是两套着色程序，换了画布不用重编
        map: new THREE.CanvasTexture(document.createElement('canvas')),
        transparent: true,
        depthWrite: false,
        // 压在地面的格线上，别和地面抢深度
        polygonOffset: true,
        polygonOffsetFactor: -2,
        polygonOffsetUnits: -4,
      }),
    )
    // 平铺在地上
    mesh.rotation.x = -Math.PI / 2
    // 画在模型的透明部分前头：挡在它前面的照常盖在它上面
    mesh.renderOrder = -1
    mesh.visible = false
    return { mesh, width: 0, height: 0, stop: null, opacity: 0 }
  }

  /** 摆到它那只的前面。放不下时（伸进模型里、压到挨着的名牌）按比例缩小 */
  private place(plate: Plate, view: number, shift: number, camera: THREE.PerspectiveCamera, breadth: number): boolean {
    const { stop } = plate
    const slot = stop?.slot
    const frame = stop?.frame
    if (!stop || !slot || !frame) return false
    const near = frame.push + NEAR * view
    const height = plate.height * view
    // 离镜头越远，地上的同一段在画面里越矮：拉长这么多，整块名牌在画面里的高矮正好和宽窄相称
    const depth = ((camera.position.z - near) * height) / (camera.position.y - height / 2)
    const front = Math.max(stop.extent?.max[2] ?? 0, 0) * FRONT_SHARE
    const room = near - CLEAR * view - frame.push - front
    const fit = Math.min(1, room / depth, breadth / (plate.width * view))
    if (fit < MIN_FIT) return false
    plate.mesh.position.set(slot.centre - shift, 0.001 * view, near - (depth * fit) / 2)
    plate.mesh.scale.set(plate.width * view * fit, depth * fit, 1)
    return true
  }

  private draw(
    plate: Plate,
    stop: Stop,
    before: Stop | undefined,
    view: number,
    camera: THREE.PerspectiveCamera,
  ): void {
    const { entry } = stop
    // 显卡上给画布开的地方是照头一回的尺寸开的，所以每次都换一块新画布
    const canvas = document.createElement('canvas')
    const ctx = canvas.getContext('2d') as CanvasRenderingContext2D
    // 名牌离镜头近的那条边离镜头这么远：这儿的一个画布像素是多少米
    const dist = camera.position.z - (stop.frame?.push ?? 0) - NEAR * view
    const screen = this.buffer.height * SUPERSAMPLE
    const metre = (2 * dist * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2))) / screen
    const name = NAME * screen
    const form = FORM * name
    const height = HEIGHT * name
    const font = (px: number, weight: number): string => `${weight} ${px}px ${FONT}`
    const { head, form: tail, small } = labelText(entry, before)
    // 顶上是形态名的时候小一号、浅一点：字、行高都跟着它
    const headSize = small ? form : name
    const headLine = headSize * LEADING
    const headFont = font(headSize, small ? 600 : 700)
    const formFont = font(form, 600)
    const heightFont = font(height, 400)
    ctx.font = headFont
    const headWidth = ctx.measureText(head).width
    ctx.font = formFont
    const formWidth = tail ? name * 0.25 + ctx.measureText(tail).width : 0
    ctx.font = heightFont
    const heightWidth = ctx.measureText(entry.height).width
    const padX = name * PAD_X
    const padY = name * PAD_Y
    const width = Math.ceil(Math.max(headWidth + formWidth, heightWidth) + padX * 2)
    const block = Math.ceil(headLine + height * LEADING + padY * 2)
    plate.width = (width * metre) / view
    plate.height = (block * metre) / view
    plate.stop = stop
    canvas.width = width
    canvas.height = block

    ctx.textBaseline = 'middle'
    const top = padY + headLine / 2
    const bottom = padY + headLine + (height * LEADING) / 2
    ctx.textAlign = 'left'
    ctx.fillStyle = small ? INK_SOFT : INK
    ctx.font = headFont
    ctx.fillText(head, (width - headWidth - formWidth) / 2, top)
    if (tail) {
      ctx.fillStyle = INK_SOFT
      ctx.font = formFont
      ctx.fillText(tail, (width - headWidth - formWidth) / 2 + headWidth + name * 0.25, top)
    }
    ctx.textAlign = 'center'
    ctx.fillStyle = INK_SOFT
    ctx.font = heightFont
    ctx.fillText(entry.height, width / 2, bottom)
    const texture = new THREE.CanvasTexture(canvas)
    texture.anisotropy = this.anisotropy
    const { material } = plate.mesh
    material.map?.dispose()
    material.map = texture
  }
}
