// 队伍里“谁站在哪儿”几个查询的单测：不挂模型，直接写位置
import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { ModelBounds } from '../bounds'
import type { ModelExtent } from '../modelSource'
import { Row, type RowOptions, type Shown } from '../row'
import { DEFAULT_HEIGHT, frameEdge, GIGANTAMAX_HEIGHT } from '../frame'

const STOP = { origin: 0, left: 0, right: 0, gap: 0 }

/** 后台线程的替身：精灵球的请求一直不回来 */
const source = { cancelAll() {}, load: () => new Promise<never>(() => {}) }

function emptyRow(): Row {
  return new Row({ source, onChange() {}, floorDepth: 2.9 } as unknown as RowOptions)
}

/**
 * 每只的站位（模型原点）：数字是排好的，null 是没构建好，'failed' 是构建失败。排好的都当作已经构建出来、挂在场景里，
 * `unbuilt` 里的那几只除外（位置知道，模型还没构建出来）
 */
function rowOf(centres: (number | null | 'failed')[], anchor = 0, unbuilt: number[] = []): Row {
  const row = emptyRow()
  row.setEntries(centres.map((_, i) => ({ id: String(i), name: String(i), height: '', model: `m${i}`, group: 0 })))
  let edge = 0
  const stops = row['stops']
  centres.forEach((centre, i) => {
    const stop = stops[i]
    if (centre === null) return
    if (centre === 'failed') {
      stop.failed = true
      stop.slot = { ...STOP, origin: edge }
      return
    }
    stop.slot = { ...STOP, origin: centre, left: centre - 1, right: centre + 1 }
    edge = centre + 1
    if (!unbuilt.includes(i)) stop.shown = {} as Shown
  })
  row['anchor'] = anchor
  // 排好的那一段中间没有缺口：到第一只没排好的为止
  let last = -1
  for (let i = 0; i < centres.length && centres[i] !== null; i++) last = i
  row['placed'] = last >= 0 ? { first: 0, last } : null
  return row
}

test('正对着的那一只：站位在镜头左边（或正上）的里面最靠右的那一只，不多算一只', () => {
  const row = rowOf([-2, 0, 2, 5, 16], 2)
  assert.equal(row.facing(2.014, 2), 2)
  assert.equal(row.facing(1.9, 3), 1)
  assert.equal(row.facing(5, 3), 3)
  assert.equal(row.facing(4.9, 4), 2)
  assert.equal(row.facing(100, 2), 4)
  // 从目标滑回去了：序号跟着镜头走
  assert.equal(row.facing(0.5, 2), 1)
  assert.equal(row.facing(-9, 2), 0)
})

test('正对着的那一只：没排好的那一只挡着，序号不越过去', () => {
  assert.equal(rowOf([0, 2, null, 8, 10], 0).facing(9, 0), 1)
  assert.equal(rowOf([0, 2, null, 8, 10], 0).facing(-3, 0), 0)
})

test('正对着的那一只：构建失败的是块空地，不对准它；走过去了序号接着往下数', () => {
  // 空地在这儿：还是对着它前头那一只
  assert.equal(rowOf([0, 2, 'failed', 8, 10], 0).facing(3, 1), 1)
  assert.equal(rowOf([0, 2, 'failed', 8, 10], 0).facing(3, 2), 1)
  // 过了空地：下一只
  assert.equal(rowOf([0, 2, 'failed', 8, 10], 0).facing(9, 1), 3)
})

test('上一只 / 下一只：失败的跳过去，没排好的后面不能去', () => {
  const row = rowOf([0, 2, 'failed', 8, null, 12], 0)
  assert.equal(row.neighbour(1, 1), 3)
  assert.equal(row.neighbour(3, -1), 1)
  assert.equal(row.neighbour(3, 1), -1)
  assert.equal(row.neighbour(0, -1), -1)
})

test('停线：排好的那一段的尽头，到了队尾是终点；线在镜头后面时镜头不倒退', () => {
  const row = rowOf([0, 2, 8, null, 12], 0)
  // 最后排好的 (8) 不是最后一只：画面的右缘不超出它
  assert.equal(row.limit(0, 16, 0, null), 9 - 8)
  assert.equal(row.limit(5, 16, 2, null), 5)
  // 队尾：后面那两只都构建失败了，等于没有；终点还没算出来，先按最后一只的站位算
  const last = rowOf([0, 2, 8, 'failed', 'failed'], 0)
  assert.equal(last.limit(0, 16, 0, null), 8)
  assert.equal(last.limit(0, 16, 0, 17), 17)
  // 一只都没排好：就地等着
  assert.equal(rowOf([null, 2, 8], 0).limit(3, 16, 0, null), 3)
})

test('停线：位置知道、模型还没构建出来的那一只，画面的右缘不越过它', () => {
  const row = rowOf([0, 2, 8, 10, 12], 0, [3])
  // 第 3 只 (10) 的左边在 9：画面的右缘最多到 9
  assert.equal(row.limit(0, 16, 0, null), 9 - 8)
  assert.equal(row.limit(0, 16, 1, null), 9 - 8)
  // 镜头已经在它左边那条线的右边：不倒退
  assert.equal(row.limit(1.5, 16, 0, null), 1.5)
  // 它失败了就是块空地，不用等：一直走到队尾
  row.at(3)!.failed = true
  assert.equal(row.limit(0, 16, 0, 12), 12)
})

const box = (min: [number, number, number], max: [number, number, number]): ModelExtent => ({ min, max })
/** 一米宽、一米高的模型 */
const small: ModelBounds = { idle: box([-0.5, 0, -0.5], [0.5, 1, 0.5]), roar: null }
const entryOf = (i: number, bounds: ModelBounds | null, gigantamax = false) => ({
  id: String(i),
  name: String(i),
  height: '',
  gigantamax,
  model: `m${i}`,
  group: 0,
  bounds,
})
const origins = (row: Row) => row['stops'].map((stop: { slot: { origin: number } | null }) => stop.slot?.origin ?? null)

test('有构建阶段量的包围盒：队伍一交进来就整条排开，不用等模型构建出来', () => {
  const row = emptyRow()
  row.setEntries([0, 1, 2, 3, 4].map((i) => entryOf(i, small)))
  row.reset(1)
  // 目标在 0，两边各隔两米一只
  assert.deepEqual(origins(row), [-2, 0, 2, 4, 6])
  assert.deepEqual(row['placed'], { first: 0, last: 4 })
  // 一米高的：比标准画面矮，还是按标准画面算
  assert.equal(row.at(3)!.frame!.height, DEFAULT_HEIGHT)
  row.reset(0)
  assert.deepEqual(origins(row), [0, 2, 4, 6, 8])
  // 都构建出来之前镜头不越过去
  assert.equal(row.limit(-9, 16, 0, null), -0.5 - 8)
  row.at(0)!.shown = {} as Shown
  assert.equal(row.limit(-9, 16, 0, null), 1.5 - 8)
  row.at(1)!.shown = {} as Shown
  row.at(2)!.shown = {} as Shown
  assert.equal(row.limit(-9, 16, 0, null), 5.5 - 8)
})

test('摆模型：根（模型原点）站在整米的站位上，包围盒偏向一边也不把根挪走', () => {
  // 像超级雷丘Y：根在 0，身体右边拖着长尾巴，包围盒是 [-0.2, 1.8] 而不是对称的 [-1, 1]
  const lopsided: ModelBounds = { idle: box([-0.2, 0, -0.5], [1.8, 1, 0.5]), roar: null }
  const row = emptyRow()
  row.setEntries([entryOf(0, lopsided)])
  row.reset(0)
  const stop = row.at(0)!
  assert.equal(stop.slot!.origin, 0)
  assert.equal(stop.slot!.left, -0.2)
  assert.equal(stop.slot!.right, 1.8)

  let placed: number[] = []
  stop.shown = {
    mounted: {
      root: {
        position: {
          set(x: number, y: number, z: number) {
            placed = [x, y, z]
          },
        },
      },
    },
    roar: null,
  } as unknown as Shown
  row['mounted'].add(stop)
  row['position']()
  // 根就在整米的站位 0，不减包围盒中点；左右占位的不对称只体现在 slot 的边上
  assert.equal(placed[0], 0)
})

test('宽高比变了：frame 和整条队伍的站位都按新比例重排', () => {
  // 一只很宽很扁的（画面窄的时候要按宽度退远）跟着一只普通大小
  const wide: ModelBounds = { idle: box([-4, 0, -0.5], [4, 0.5, 0.5]), roar: null }
  const row = emptyRow()
  row.setAspect(2)
  row.setEntries([entryOf(0, wide), entryOf(1, small)])
  row.reset(0)
  assert.equal(row.at(0)!.frame!.height, DEFAULT_HEIGHT)
  assert.deepEqual(origins(row), [0, 6])

  // 画面变窄：宽的那只要更高的画面才装得下，镜头退远，和下一只之间也要留出更多空地
  row.setAspect(0.5)
  assert.ok(row.at(0)!.frame!.height > DEFAULT_HEIGHT)
  assert.deepEqual(origins(row), [0, 10])
  assert.ok(row.at(1)!.slot!.left > row.at(0)!.slot!.right)

  // 变回宽画面：站位也回到原来的整米
  row.setAspect(2)
  assert.deepEqual(origins(row), [0, 6])
})

test('没量的那一只挡着：它后面的即使量过也先不排', () => {
  const row = emptyRow()
  row.setEntries([entryOf(0, small), entryOf(1, small), entryOf(2, null), entryOf(3, small), entryOf(4, small)])
  row.reset(0)
  assert.deepEqual(origins(row), [0, 2, null, null, null])
  assert.deepEqual(row['placed'], { first: 0, last: 1 })
  // 目标自己没量：什么都排不了，等它构建出来
  row.reset(2)
  assert.equal(row['placed'], null)
  assert.equal(row.limit(3, 16, 2, null), 3)
})

test('超极巨化的放大十倍了再排；画面按十倍的标准，排好的都铺进轨道', () => {
  const tall: ModelBounds = { idle: box([-0.05, 0, -0.05], [0.05, 1, 0.05]), roar: null }
  const row = emptyRow()
  row.setEntries([entryOf(0, small), entryOf(1, tall, true), entryOf(2, small)])
  row.reset(0)
  // 放大十倍：宽 1 米、高 10 米
  assert.equal(row.at(1)!.scale, 10)
  assert.equal(row.at(1)!.frame!.minX, -0.5)
  assert.equal(row.at(1)!.frame!.maxX, 0.5)
  // 镜头按十倍的标准画面看，矮的也按这里算
  assert.equal(row.at(1)!.frame!.base, GIGANTAMAX_HEIGHT)
  assert.equal(row.at(1)!.frame!.height, GIGANTAMAX_HEIGHT)
  const bands = row.bands()
  assert.equal(bands.length, 3)
  assert.equal(bands[1].height, GIGANTAMAX_HEIGHT)
  assert.equal(bands[0].base, DEFAULT_HEIGHT)
  assert.equal(bands[1].base, GIGANTAMAX_HEIGHT)
  // 前后位置：一般大小的站在队伍线上，超极巨化那一批整批往前挪（免得背后的转角切进身体）
  assert.equal(bands[0].push, 0)
  assert.ok(bands[1].push > 5, `${bands[1].push}`)
  // 和一般大小的之间留出的空地：画面半宽要变那么多，就留那么宽
  assert.deepEqual([bands[1].left, bands[1].right], [row.at(1)!.slot!.left, row.at(1)!.slot!.right])
  assert.ok(bands[1].left - bands[0].right > 25, `${bands[1].left - bands[0].right}`)
  // 构建失败的那只是块空地，不进轨道
  row.at(1)!.failed = true
  assert.equal(row.bands().length, 2)
})

test('路线的起点和队伍到哪儿为止：离第一只、最后一只各一个默认画面的一半，都在整米上', () => {
  const edge = frameEdge(2)
  // 第一只站在 0、宽一米：它的左边在画面右缘外时的头一个整米
  const head = emptyRow()
  head.setEntries([entryOf(0, small), entryOf(1, small), entryOf(2, null), entryOf(3, small)])
  head.setAspect(2)
  head.reset(0)
  assert.equal(head.start, Math.floor(-0.5 - edge + 1e-6))
  // 最后一只还没排到：不知道队伍到哪儿为止
  assert.equal(head.tail, null)
  // 目标自己没量的时候连第一只都没排：也没有起点
  head.reset(2)
  assert.equal(head.start, null)
  // 最后一只站在 0、宽一米：它的右边整个出了画面左缘的时候
  const tail = emptyRow()
  tail.setEntries([entryOf(0, small), entryOf(1, null), entryOf(2, small)])
  tail.setAspect(2)
  tail.reset(2)
  assert.equal(tail.start, null)
  assert.ok(tail.tail !== null && Math.abs(tail.tail - (0.5 + edge)) < 1e-9)
})
