// 名牌上写什么的单测：node --test 跑，用项目里现成的 tsx（pnpm test）
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { labelText } from '../floorLabel'
import type { LineupEntry, Stop } from '../row'

/** 队伍里的一只；只填名牌用得到的几样 */
const entry = (over: Partial<LineupEntry> & { id: string }): LineupEntry => ({
  name: '妙蛙种子',
  height: '0.7m',
  model: 'model',
  group: 0,
  ...over,
})

/** 排在它前面的一只 */
const before = (e: LineupEntry): Stop => ({ entry: e, failed: false }) as Stop

test('名牌：第一只写名字，同家族的后面几只省掉名字、只写形态名', () => {
  // 一只单独站着的：名字后面跟着形态名
  assert.deepEqual(labelText(entry({ id: 'DI0001000', form: '阿罗拉的样子' }), undefined), {
    head: '妙蛙种子',
    form: '阿罗拉的样子',
    small: false,
  })
  // 同一家族的第二只：名字省掉，顶上就是形态名（小一号、浅一点）
  const second = labelText(entry({ id: 'DI0001001', form: '超级妙蛙种子' }), before(entry({ id: 'DI0001000' })))
  assert.deepEqual(second, { head: '超级妙蛙种子', form: '', small: true })
  // 别的家族挨着排的：还是写全名，形态名跟在后面
  const other = labelText(entry({ id: 'DI0002000', form: '阿罗拉的样子' }), before(entry({ id: 'DI0001000' })))
  assert.deepEqual(other, { head: '妙蛙种子', form: '阿罗拉的样子', small: false })
})

test('名牌：雌性的那几只写「雌性的样子」，也照形态名那副字', () => {
  // 名字省掉之后：顶上就是「雌性的样子」
  const female = labelText(entry({ id: 'DI0593000F', female: true }), before(entry({ id: 'DI0593000' })))
  assert.deepEqual(female, { head: '雌性的样子', form: '', small: true })
  // 单独站着的那一只：名字后面跟「雌性的样子」
  assert.deepEqual(labelText(entry({ id: 'DI0593000F', female: true }), undefined), {
    head: '妙蛙种子',
    form: '雌性的样子',
    small: false,
  })
  // 有形态名的雌性：两个都写
  const both = labelText(entry({ id: 'DI0001001F', female: true, form: '超级' }), before(entry({ id: 'DI0001001' })))
  assert.deepEqual(both, { head: '超级 雌性的样子', form: '', small: true })
})

test('名牌：超极巨化的排在队尾、离家族远，照旧写全名；同一只的重复行退回写名字', () => {
  const gmax = labelText(
    entry({ id: 'DI0001000G', gigantamax: true, form: '超极巨化' }),
    before(entry({ id: 'DI0001000G', gigantamax: true })),
  )
  assert.deepEqual(gmax, { head: '妙蛙种子', form: '超极巨化', small: false })
  // 同一只挨着自己（没有形态名也没有性别）：什么都不用写，退回写名字
  const same = labelText(entry({ id: 'DI0001000' }), before(entry({ id: 'DI0001000' })))
  assert.deepEqual(same, { head: '妙蛙种子', form: '', small: false })
})
