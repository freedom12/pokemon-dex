// ─── 大小对比的模型来源：后台线程池 ────────────────────────────────────────────
//
// 解码一个模型要 100–700 ms，放在主线程上做会让运镜一顿一顿。构建和量包围盒都在 buildWorker.ts 里做，这里
// 只管派活：同时构建的个数是线程数，排队的请求按紧急程度出队，同一个模型名同时只构建一次。

import type { BuiltModel } from '../types'

/** 一个范围：包围盒的两个角，模型根节点空间，米 */
export interface ModelExtent {
  min: [number, number, number]
  max: [number, number, number]
}

/** 大小对比用到的一个模型：构建好的数据，和待机、吼叫两个动作全程的包围盒 */
export interface LineupModelData {
  name: string
  built: BuiltModel
  /** 默认动作（待机）全程的包围盒 */
  idle: ModelExtent
  /**
   * 吼叫动作：它在模型动作里的序号和全程的包围盒；模型没有吼叫动作时改用特殊攻击的动作，它的包围盒不量
   * （extent 为 null）；两个都没有时为 null
   */
  roar: { clip: number; extent: ModelExtent | null } | null
  defaultClip: number
}

/** 主线程交给后台线程的消息：构建一个模型，或放弃一次构建 */
export type BuildRequest = { id: number; name: string; baseUrl?: string } | { id: number; abort: true }
/** 后台线程的回复：构建并量好的模型，或失败的原因 */
export type BuildReply = { id: number; data: LineupModelData } | { id: number; error: string }

interface Job {
  id: number
  name: string
  /** 所有等这个模型的地方拿到的是同一个 Promise；模型不再需要时它以 null 结束 */
  promise: Promise<LineupModelData | null>
  resolve: (data: LineupModelData | null) => void
  reject: (error: Error) => void
}

interface WorkerSlot {
  worker: Worker
  /** 线程正在构建的活；空转时为 null */
  job: Job | null
}

function workerCount(): number {
  return Math.min(4, Math.max(1, (navigator.hardwareConcurrency || 4) - 1))
}

export class ModelSource {
  private readonly baseUrl?: string
  private readonly workers: WorkerSlot[] = []
  /** 等着线程的活，最急的在前 */
  private readonly queue: Job[] = []
  /** 排队的和正在构建的活，按模型名 */
  private readonly jobs = new Map<string, Job>()
  private nextId = 1
  private disposed = false

  constructor(baseUrl?: string, count = workerCount()) {
    this.baseUrl = baseUrl
    for (let i = 0; i < count; i++) {
      const worker = new Worker(new URL('./buildWorker.ts', import.meta.url), { type: 'module' })
      const slot: WorkerSlot = { worker, job: null }
      worker.addEventListener('message', (e: MessageEvent<BuildReply>) => this.onReply(slot, e.data))
      worker.addEventListener('error', (e) => this.onCrash(slot, e.message || '后台线程出错'))
      this.workers.push(slot)
    }
  }

  /** 构建一个模型；同一个模型名还在构建时，后来的调用等同一个结果 */
  load(name: string): Promise<LineupModelData | null> {
    if (this.disposed) return Promise.resolve(null)
    let job = this.jobs.get(name)
    if (!job) {
      let resolve: Job['resolve'] = () => {}
      let reject: Job['reject'] = () => {}
      const promise = new Promise<LineupModelData | null>((res, rej) => {
        resolve = res
        reject = rej
      })
      job = { id: this.nextId++, name, promise, resolve, reject }
      this.jobs.set(name, job)
      this.queue.push(job)
      this.pump()
    }
    return job.promise
  }

  /** 不再需要这个模型：排队的撤下，正在构建的放弃，等它的 Promise 以 null 结束 */
  cancel(name: string): void {
    const job = this.jobs.get(name)
    if (!job) return
    this.jobs.delete(name)
    const queued = this.queue.indexOf(job)
    if (queued >= 0) this.queue.splice(queued, 1)
    else this.workers.find((slot) => slot.job === job)?.worker.postMessage({ id: job.id, abort: true })
    job.resolve(null)
  }

  cancelAll(): void {
    for (const name of [...this.jobs.keys()]) this.cancel(name)
  }

  /** 调整还在排队的顺序：`first` 里的模型名排到最前，按给出的先后 */
  prioritize(first: readonly string[]): void {
    const rank = new Map(first.map((name, i) => [name, i]))
    const place = (job: Job) => {
      const r = rank.get(job.name)
      return r === undefined ? first.length : r
    }
    this.queue.sort((a, b) => place(a) - place(b))
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.cancelAll()
    for (const { worker } of this.workers) worker.terminate()
    this.workers.length = 0
  }

  /** 有空转的线程就把最急的活派给它 */
  private pump(): void {
    for (const slot of this.workers) {
      if (slot.job) continue
      const job = this.queue.shift()
      if (!job) return
      slot.job = job
      slot.worker.postMessage({ id: job.id, name: job.name, baseUrl: this.baseUrl } satisfies BuildRequest)
    }
  }

  private onReply(slot: WorkerSlot, reply: BuildReply): void {
    const job = slot.job
    slot.job = null
    if (job && job.id === reply.id) {
      // 放弃过的活已经结束过了，这时只是线程空出来
      if (this.jobs.get(job.name) === job) {
        this.jobs.delete(job.name)
        if ('error' in reply) job.reject(new Error(`${job.name}: ${reply.error}`))
        else job.resolve(reply.data)
      }
    }
    this.pump()
  }

  /** 线程没起来或崩了：它手上的活按失败结束，别的线程接着做剩下的 */
  private onCrash(slot: WorkerSlot, message: string): void {
    const job = slot.job
    slot.job = null
    if (job && this.jobs.get(job.name) === job) {
      this.jobs.delete(job.name)
      job.reject(new Error(`${job.name}: ${message}`))
    }
    this.pump()
  }
}
