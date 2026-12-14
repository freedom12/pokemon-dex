// ─── 吼叫的节拍：镜头走到哪一只的站位，它就从那儿吼一声 ─────────────────────────
//
// 每只宝可梦在镜头走到它的站位时吼叫一声：提前量按"照现在这个速度还要多久走到"算，所以镜头快慢怎么变、从哪儿接着
// 走，都落在同一帧上 —— 走到它的站位时正好吼到一半。
//
// 上一只 / 下一只滑过去的那一只（还有跳转的落点）从这里排队：等镜头到位了再从动作开头吼。
// 模型构建出来晚了的时候，从动作里对应的那一点接着吼，不从头补放。
//
// 这里只管什么时候吼、吼完换回待机；动画的时间轴在 modelRuntime 那边走。

import type { Dolly } from './dolly'
import type { Row, Stop } from './row'
import type { Track } from './track'

/** 换进吼叫、换回待机各用多久 */
const ROAR_IN = 0.18
const ROAR_OUT = 0.25

export class RoarClock {
  /** 滑过去之后正对着它、等它吼的那一只；-1 是没有 */
  private hail = -1
  /** 正在吼的那几只 */
  private readonly roaring = new Set<Stop>()
  /** 吼叫动作真的开始时的监听：跳转 / 上一只的等吼也从这里走，页面据此同步叫声 */
  private readonly startListeners = new Set<(stop: Stop) => void>()

  /** 监听吼叫动作开始；返回取消监听 */
  onStart(fn: (stop: Stop) => void): () => void {
    this.startListeners.add(fn)
    return () => {
      this.startListeners.delete(fn)
    }
  }

  /** 让这一只等着吼（上一只 / 下一只滑到它，或者跳转落在它正中）：到站了就从动作开头吼 */
  hailAt(index: number): void {
    this.hail = index
  }

  /** 镜头没停在谁身上（落在路线的起点、终点上）：不用等谁吼 */
  clearHail(): void {
    this.hail = -1
  }

  /** 这一只在吼：画面外的它也要接着走动作，回到画面里才接得上 */
  isRoaring(stop: Stop): boolean {
    return this.roaring.has(stop)
  }

  /** 每一帧：该吼的吼，吼完的换回待机 */
  update(row: Row, track: Track, dolly: Dolly): void {
    const hailed = this.hail >= 0 ? row.at(this.hail) : undefined
    for (const stop of row.mounted) {
      if (stop.slot && stop.shown && !stop.passed && stop !== hailed && this.due(stop, track, dolly)) {
        stop.passed = true
        this.start(row, stop, this.lateBy(stop, track, dolly))
      }
    }
    if (hailed?.shown && !dolly.gliding) {
      hailed.passed = true
      this.start(row, hailed, 0)
    }
    // 吼叫播完了就换回待机
    for (const stop of this.roaring) {
      const shown = stop.shown
      const time = shown?.mounted.anim.getClipTime()
      if (!shown || !time || time.time >= time.duration - 1e-3) {
        if (shown) {
          shown.mounted.anim.looping = true
          shown.mounted.anim.playClipBlended(shown.mounted.facts.defaultClip, ROAR_OUT)
        }
        this.roaring.delete(stop)
      }
    }
  }

  /**
   * 该轮到它吼了吗：镜头走得到它的站位，而且照轨道走过去，走到它的站位时吼叫正好播到一半。镜头已经过了的
   * 不补吼
   */
  private due(stop: Stop, track: Track, dolly: Dolly): boolean {
    const { slot, shown } = stop
    if (!slot || !shown?.roar || slot.origin > dolly.reach) return false
    const left = this.secondsTo(slot.origin, track, dolly)
    return left >= 0 && left <= shown.roar.seconds / 2
  }

  /**
   * 照镜头现在的速度走到 `to` 要多久：轨道上的时间，加上镜头现在比轨道慢的话（刚起步、刚接着走）把速度提上来
   * 差的那一点。匀加速提到轨道的速度，比一路按轨道的速度走多出来 (差的速度)² / (3 · 轨道速度²)
   */
  private secondsTo(to: number, track: Track, dolly: Dolly): number {
    const want = track.speedAt(dolly.x)
    const short = Math.max(0, want - dolly.v)
    return track.secondsBetween(dolly.x, to) + (short * short) / (3 * want * want)
  }

  /** 已经过了该起吼的那一点多久（模型构建出来晚了）：这么久之后才轮到它吼的，从动作里对应的那一点接着吼 */
  private lateBy(stop: Stop, track: Track, dolly: Dolly): number {
    const shown = stop.shown
    if (!shown?.roar || !stop.slot) return 0
    const late = shown.roar.seconds / 2 - this.secondsTo(stop.slot.origin, track, dolly)
    return late > 0.05 ? Math.min(late, shown.roar.seconds / 2) : 0
  }

  /** 吼起来；`into` 大于 0 就不从动作的头儿起，从第 `into` 秒起 */
  private start(row: Row, stop: Stop, into: number): void {
    if (this.hail >= 0 && row.at(this.hail) === stop) this.hail = -1
    const shown = stop.shown
    if (!shown?.roar) return
    const { anim } = shown.mounted
    anim.looping = false
    anim.playClipBlended(shown.roar.clip, ROAR_IN)
    if (into > 0) anim.seek(into)
    this.roaring.add(stop)
    for (const fn of this.startListeners) fn(stop)
  }
}
