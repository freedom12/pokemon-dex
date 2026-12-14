// 名牌上写什么的单测：node --test 跑，用项目里现成的 tsx（pnpm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { labelText } from '../floorLabel'
import type { LineupEntry } from '../row'

/** 队伍里的一只；只填名牌用得到的几样 */
const entry = (over: Partial<LineupEntry> & { id: string }): LineupEntry => ({
  name: '妙蛙种子',
  height: '0.7m',
  model: 'model',
  group: 0,
  ...over,
})

/** 期望的名牌文字：名字、性别符号、形态名；有形态名就分两行显示 */
const text = (name: string, gender: '' | '♂' | '♀' = '', form = '') => ({ name, gender, form })

test('名牌：每只都写名字，有形态名就照写', () => {
  assert.deepEqual(labelText(entry({ id: 'DI0006000', name: '喷火龙' })), text('喷火龙'))
  // 第一只就带着形态名（不是同家族的后续条目）：名字和形态名照常分行
  assert.deepEqual(labelText(entry({ id: 'DI0001000', form: '阿罗拉的样子' })), text('妙蛙种子', '', '阿罗拉的样子'))
  // 同家族的后面几只也不省略名字：名字一行、形态名一行
  assert.deepEqual(
    labelText(entry({ id: 'DI0006001', name: '喷火龙', form: '超级喷火龙Ｘ' })),
    text('喷火龙', '', '超级喷火龙Ｘ'),
  )
  // 别的家族、挨着排的：同样写全名和形态名
  assert.deepEqual(
    labelText(entry({ id: 'DI0007000', name: '杰尼龟', form: '阿罗拉的样子' })),
    text('杰尼龟', '', '阿罗拉的样子'),
  )
})

test('名牌：单排的雌性行用 ♀ 符号显示，不写成「雌性的样子」', () => {
  assert.deepEqual(labelText(entry({ id: 'DI0593000F', name: '胖嘟嘟', female: true })), text('胖嘟嘟', '♀'))
  // 雌性行也有真正的形态名：名字带 ♀，形态名照写
  assert.deepEqual(
    labelText(entry({ id: 'DI0593000F', name: '胖嘟嘟', female: true, form: '洗翠的样子' })),
    text('胖嘟嘟', '♀', '洗翠的样子'),
  )
})

test('名牌：有独立雌性模型的那一只，默认行标 ♂、单排的雌性行标 ♀', () => {
  assert.deepEqual(labelText(entry({ id: 'DI0521000', name: '高傲雉鸡', male: true })), text('高傲雉鸡', '♂'))
  assert.deepEqual(labelText(entry({ id: 'DI0521000F', name: '高傲雉鸡', female: true })), text('高傲雉鸡', '♀'))
})

test('名牌：只靠形态名区分性别的照常显示形态名，不另外标符号', () => {
  // 超能妙喵的两个形态：和模型检查列表一样，只写「雄性的样子」「雌性的样子」
  assert.deepEqual(
    labelText(entry({ id: 'DI0678000', name: '超能妙喵', form: '雄性的样子' })),
    text('超能妙喵', '', '雄性的样子'),
  )
  assert.deepEqual(
    labelText(entry({ id: 'DI0678001', name: '超能妙喵', form: '雌性的样子' })),
    text('超能妙喵', '', '雌性的样子'),
  )
  // 同名但只靠形态区分的超级形态也不标：符号只看有没有独立雌性模型
  assert.deepEqual(
    labelText(entry({ id: 'DI0678002', name: '超能妙喵', form: '超级超能妙喵' })),
    text('超能妙喵', '', '超级超能妙喵'),
  )
  // 花洁夫人、霜奶仙、尼多朗这类单一性别物种同样不标
  assert.deepEqual(labelText(entry({ id: 'DI0671000', name: '花洁夫人', form: '红花' })), text('花洁夫人', '', '红花'))
  assert.deepEqual(
    labelText(entry({ id: 'DI0869000', name: '霜奶仙', form: '奶香香草' })),
    text('霜奶仙', '', '奶香香草'),
  )
  assert.deepEqual(labelText(entry({ id: 'DI0032000', name: '尼多朗' })), text('尼多朗'))
})

test('名牌：超极巨化写全名和形态名', () => {
  assert.deepEqual(
    labelText(entry({ id: 'DI0001000G', gigantamax: true, form: '超极巨化' })),
    text('妙蛙种子', '', '超极巨化'),
  )
})
