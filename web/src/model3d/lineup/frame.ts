// ─── 一只占多宽、画面要多高：量出来之后的数 ─────────────────────────────────────
//
// 模型的包围盒量好（bounds.ts / measureModel.ts）之后，装得下它要的画面多高、在队伍里占多宽、两只之间留多少空地，
// 都由这里定：全是纯函数，不碰渲染器，也不管轨道（track.ts）怎么走。
// 队伍里的站位对齐的是模型原点（根）；包围盒相对原点的左右范围可能不对称，占位和相邻排位都按实际的左右缘算。
// 画面高度除了装下模型本身，还要让它脚前的名牌放得下：身体朝镜头伸得太远的（大钢蛇、吼鲸王等），镜头会再退远一点。
//
// 过大的那些（装得下它要的画面比默认高的）站的位置要离隔壁远一些：差多少画面半宽，就留多宽，再按让路的差补一点
// —— 镜头正好在这段空地里把画面缓到 / 缓回去（见 track.ts 的文件头）。
//
// 超极巨化那一批的模型在数据里按十分之一存着、摆出来放大十倍，所以它们有一份自己的"标准画面"：那一批绝大多数都
// 在这一个距离下显示，只有比它还大的个别几只才再退远。前后位置也一样按这一批的标准，整批站齐。

import { LABEL_CLEAR, LABEL_FRONT_SHARE, LABEL_MAX_HEIGHT_FRACTION, LABEL_NEAR, LABEL_VIEW_FIT } from './labelMetrics'
import type { ModelExtent } from './modelSource'

/** 镜头的竖直视角（度） */
export const FOV = 30
/** 画面每高 1 米，镜头离队伍的连线多远 */
export const VIEW_DISTANCE = 1 / (2 * Math.tan((FOV * Math.PI) / 360))
/** 画面的下缘在地面以下，占画面高度的比例：脚下留一条地面 */
export const BELOW_FLOOR = 0.12

/** 默认的画面高度，米：图鉴身高居中的宝可梦（1.3 米上下）占五分之一 */
export const DEFAULT_HEIGHT = 6.5
/**
 * 超极巨化那一批的标准画面高度，米：它们的模型在数据里按十分之一存着、摆出来放大十倍，镜头也按十倍的画面看。
 * 那一批绝大多数都在这一个距离下显示，只有比它还大的个别几只才再退远
 */
export const GIGANTAMAX_HEIGHT = DEFAULT_HEIGHT * 10
/** 一只要退远才装得下的宝可梦占画面高度的比例，和画面高度（米）的范围 */
const FILL = 0.72
/**
 * 一批模型背后大致伸出画面高度的这么多。地面只有默认那么深，超出来的要朝镜头挪，不然背后的转角会切进身体；
 * 同一批按同一个数挪（见 modelFrame 的 push），镜头在它们之间就不用前后挪
 */
const BACK_REACH = 0.4
const MIN_HEIGHT = 0.5
const MAX_HEIGHT = 90

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

/** 画面 `height` 这么高时，一半有多宽，米 */
export function frameEdge(aspect: number, height = DEFAULT_HEIGHT): number {
  return (height * aspect) / 2
}

/** 镜头停在整米上：`down` 往队伍开头那头取，`up` 往队尾那头取。浮点误差别让它挪到隔壁的整米去 */
export function snapMetre(x: number, dir: 'down' | 'up'): number {
  return dir === 'down' ? Math.floor(x + 1e-6) : Math.ceil(x - 1e-6)
}

/** 镜头的需要：装得下它要的画面多高，和为了不钻进它背后要往前让多少 */
export interface Camera {
  /** 画面高度，米 */
  height: number
  /** 镜头往前让的距离，米 */
  push: number
}

/** 队伍里的一位：在队伍坐标里占的一段，它那一批的标准画面，和它站在画面正中时镜头的需要 */
export interface Band extends Camera {
  left: number
  right: number
  /** 它那一批的标准画面高度，米：队伍两头对出来、退远之前，镜头就停在这个高度上 */
  base: number
}

/** 一只宝可梦量出来的尺寸，和由它定下的：在队伍里占多宽、画面多高才装得下它 */
export interface ModelFrame {
  /** 相对模型原点（根），包围盒在队伍方向上的左缘：通常为负，但不一定关于原点对称 */
  minX: number
  /** 相对模型原点（根），包围盒在队伍方向上的右缘 */
  maxX: number
  /** 它那一批的标准画面高度，米（超极巨化的是十倍的）：比这矮的也按这算，镜头不会为它推近 */
  base: number
  /** 装得下它、也让它脚前的名牌放得下要的画面高度，米：比这一批的标准画面矮的也按标准算，镜头不为它推近 */
  height: number
  /** 它在队伍坐标系里的前后位置（朝镜头挪多少）：同一批是同一个数，镜头在它们之间不用前后挪 */
  push: number
  /** 包围盒的最低点在地面以下多深：模型抬高这些，不陷进地面 */
  lift: number
  /** 和挨着的那一只之间留多少空地：跟着体型走，但不无限放大 */
  gap: number
}

/**
 * 量出来的一只（待机全程的包围盒）该占多宽、画面多高才装得下它。`base` 是它那一批的标准画面高度：比这矮的也
 * 按这算，所以同一批里差不多大的那些镜头是同一个距离。前后位置（push）也按这一批的标准：背后伸得出画面高度
 * 四成的那些，整批一起往前挪同样多，免得钻进背后的转角，镜头也就不用跟着前后推。比标准还伸得出的（少数）才
 * 自己再多挪。它和隔壁之间要留的空地不在这里定：看两只的相机差多少（见 roomBetween）。
 */
export function modelFrame(extent: ModelExtent, aspect: number, floorDepth: number, base = DEFAULT_HEIGHT): ModelFrame {
  const minX = extent.min[0]
  const maxX = extent.max[0]
  const spanX = maxX - minX
  const top = Math.max(extent.max[1], 0.1)
  // 高的决定画面多高；又宽又扁的还要放得下它的宽度；伸向镜头太远的，还要给脚前的名牌退远一点让出地面
  const height = Math.max(
    base,
    clamp(top / FILL, MIN_HEIGHT, MAX_HEIGHT),
    spanX / (FILL * aspect),
    minViewForLabel(extent.max[2]),
  )
  // 背后伸得最远的：这一批的标准，或者它自己（更出格的才多挪）
  const back = Math.max(base * BACK_REACH, -extent.min[2])
  return {
    minX,
    maxX,
    base,
    height,
    push: Math.max(0, back - floorDepth),
    lift: Math.max(0, -extent.min[1]),
    gap: clamp(spanX * 0.15, 0.125, 0.75),
  }
}

/**
 * 脚前的名牌要放得下时，画面至少要多高（米）。名牌近边在根前 `LABEL_NEAR × 画面高`，模型伸向镜头的部分按
 * `LABEL_FRONT_SHARE` 让出来，剩下的地面 `room = (LABEL_NEAR - LABEL_CLEAR) × 画面高 - front`。名牌的世界高度和
 * 透视拉长的深度都正比于画面高，所以「放得下至少 LABEL_VIEW_FIT 倍」就化成对画面高的一个下限。
 */
function minViewForLabel(maxZ: number): number {
  const front = Math.max(maxZ, 0) * LABEL_FRONT_SHARE
  // 最占地方的三行名牌在世界里的高度 / 画面高（见 floorLabel 的 metre；2·tan(fov/2) 正好是 VIEW_DISTANCE 的倒数）
  const heightPerView = LABEL_MAX_HEIGHT_FRACTION * (1 - LABEL_NEAR / VIEW_DISTANCE)
  // FloorLabel.place 里透视拉长的 depth / 画面高
  const depthPerView = ((VIEW_DISTANCE - LABEL_NEAR) * heightPerView) / (0.5 - BELOW_FLOOR - heightPerView / 2)
  return front / (LABEL_NEAR - LABEL_CLEAR - LABEL_VIEW_FIT * depthPerView)
}

/**
 * 两只之间为调整镜头留的空地，米：画面半宽要变的那么多（画面高多少，半宽就是高乘宽高比的一半），再加上镜头
 * 要让出来的那一段 —— 让路只是前后挪一点，不像画面高度那样显眼，按一半算。一样大的两只紧挨着排就行；差得越多
 * 留得越宽。连续几只都很大会时，相邻两只差不多大，中间也就不用各留一大段。
 */
export function roomBetween(from: Camera, to: Camera, aspect: number): number {
  // 画面高度差多少，画面半宽就差多少：镜头正好在这一段里把画面缓过去
  const heightRoom = Math.abs(frameEdge(aspect, to.height) - frameEdge(aspect, from.height))
  return heightRoom + Math.abs(to.push - from.push) / 2
}

/** 排下一只时，前一只在这一侧的边、它和下一只的空地，和它这一侧的镜头需要 */
export interface Beside extends Camera {
  edge: number
  gap: number
}

/**
 * 把 `next` 排在 `beside` 的旁边（往右 `dir` 是 1，往左是 -1），返回它根（模型原点）的位置：往右取下一个整米，
 * 往左取上一个。相邻的边按相对原点的实际左右缘算，尾巴偏向一边的模型也不会挤到或离得太远。
 * 中间留出的空地按两只的相机差来（见 roomBetween）：镜头正好在这段里从一只的画面缓到下一只的。
 */
export function rootBeside(beside: Beside, next: ModelFrame, dir: 1 | -1, aspect: number): number {
  const room = roomBetween(beside, next, aspect)
  const distance = beside.gap + next.gap + room
  // 往右：next 的左缘在 root + minX，要让它不小于 beside.edge + distance
  // 往左：next 的右缘在 root + maxX，要让它不大于 beside.edge - distance
  const need = dir > 0 ? beside.edge + distance - next.minX : beside.edge - distance - next.maxX
  return snapMetre(need, dir > 0 ? 'up' : 'down')
}
