// ─── 镜头车：沿着轨道走的那台车子 ────────────────────────────────────────────
//
// 它只认位置：走到哪儿该多快、画面该多高、镜头该往前让多少，都问轨道（track.ts）。自己只管三件事：
//
//   追速度   目标是轨道上的速度曲线，加减速有上限，所以起停、变速都没有顿挫
//   停线    暂停、前面还没排好、到了队尾，都是在前方一条线上减速停住。停在半道的，走不到的那几只就不吼（见 reach）
//   滑动    上一只 / 下一只：从当时的速度接着滑过去，收尾的速度和加速度都是 0
//
// 画面高度和让路各是一根临界阻尼的弹簧，跟着轨道上的目标走。

import { ACCEL, DEFAULT_HEIGHT, springRate, type Spring, stepSpring, type Track } from './track'

/** 加减速按眼前较快的那个速度的这么多倍算：快的时候约三分之二秒换到另一个速度 */
const SHIFT = 1.5

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi)

/** 起止的速度和加速度都是 0：起步和停下都没有顿挫 */
function smootherstep(t: number): number {
  const x = clamp(t, 0, 1)
  return x * x * x * (x * (x * 6 - 15) + 10)
}

export class Dolly {
  /** 在队伍上的位置（米）和横移速度（米/秒） */
  x = 0
  v = 0
  /** 画面能看到多高（米），和为了不钻进朝镜头挪过来的模型、镜头再让出的距离 */
  readonly height: Spring = { value: DEFAULT_HEIGHT, vel: 0 }
  readonly push: Spring = { value: 0, vel: 0 }
  private glide: { from: number; to: number; v0: number; elapsed: number; duration: number } | null = null
  /** 上一次走一帧时在不在走、停线在哪儿 */
  private going = false
  private line: number | null = null

  /** 直接放到 `x`，画面高度落到位、不推拉。跳转时用 */
  placeAt(x: number, track: Track): void {
    this.x = x
    this.v = 0
    this.glide = null
    this.height.value = track.heightAt(x)
    this.height.vel = 0
    this.push.value = track.pushAt(x)
    this.push.vel = 0
  }

  /** 上一只 / 下一只：滑到 `to`，起滑时接着当时的速度。`frameWidth` 是现在的画面宽，滑过一个画面宽用 1.2 秒 */
  glideTo(to: number, frameWidth: number): void {
    const from = this.x
    this.glide = {
      from,
      to,
      v0: this.v,
      elapsed: 0,
      duration: clamp(0.6 + (1.2 * Math.abs(to - from)) / frameWidth, 0.6, 2.4),
    }
  }

  get gliding(): boolean {
    return this.glide !== null
  }

  /**
   * 走一帧。`moving` 为 false 就减速停住；`halt` 是前方要停下的那条线（没有就 null），挨着它正好停下
   */
  advance(dt: number, track: Track, halt: number | null, moving: boolean): void {
    this.going = moving
    this.line = halt
    const glide = this.glide
    if (glide) {
      glide.elapsed += dt
      const t = clamp(glide.elapsed / glide.duration, 0, 1)
      const rest = 1 - t
      // 正在走着时按一下，从当时的速度接着滑，不先停死：多走的 t(1 − t)³(1 + 3t) 这一段起头正是那个速度，
      // 起头的加速度和收尾的速度、加速度都是 0
      const carry = glide.v0 * glide.duration * t * rest * rest * rest * (1 + 3 * t)
      const span = glide.to - glide.from
      this.x = glide.from + span * smootherstep(t) + carry
      this.v = (span * 30 * t * t * rest * rest) / glide.duration + glide.v0 * rest * rest * (1 + 2 * t - 15 * t * t)
      if (t >= 1) this.glide = null
    } else {
      // 目标速度取在走完这一帧的位置上：取在原地的话每段刹车都晚一帧，车速高的时候这一帧就占掉不少刹车距离
      const ahead = this.x + this.v * dt
      const cruise = moving ? track.speedAt(ahead) : 0
      // 按这一段速度里较快的那个加减速：轨道画斜坡用的是同一个式子，镜头车才追得上
      const accel = Math.max(ACCEL, SHIFT * Math.max(moving ? track.paceAt(ahead) : 0, this.v))
      // 按匀减速算出来的限速：按走完这一帧之后还剩的路解出来，走到线跟前速度正好是 0，不会冲过去
      let want = cruise
      if (halt !== null) {
        const step = accel * dt
        want = Math.min(want, halt > this.x ? Math.sqrt(2 * accel * (halt - this.x) + step * step) - step : 0)
      }
      this.v += clamp(want - this.v, -accel * dt, accel * dt)
      this.x += this.v * dt
    }
    const height = track.heightAt(this.x)
    const push = track.pushAt(this.x)
    stepSpring(this.height, height, dt, springRate(Math.max(height, this.height.value) / DEFAULT_HEIGHT))
    stepSpring(this.push, push, dt, springRate(1 + Math.max(push, this.push.value) / DEFAULT_HEIGHT))
  }

  /** 镜头最远会走到哪儿：在走就是停线（没有停线就一直到队尾）；停下来了就是惯性滑到的地方 */
  get reach(): number {
    if (this.going) return this.line ?? Infinity
    // 停下来时减速度按眼前速度的 SHIFT 倍算，慢到 ACCEL 以下才是匀减速
    const knee = ACCEL / SHIFT
    return this.v > knee
      ? this.x + (this.v - knee) / SHIFT + (knee * knee) / (2 * ACCEL)
      : this.x + (this.v * this.v) / (2 * ACCEL)
  }
}
