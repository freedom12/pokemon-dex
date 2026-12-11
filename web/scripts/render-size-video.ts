// ─── 离线导出：把大小对比的画面渲染成视频（支持断点续跑） ─────────────────────
//
// 用法（在 web/ 下）：
//   pnpm exec tsx scripts/render-size-video.ts --at=gmax --seconds=60 --out=G:\tmp\size-demo.mp4
//
// 做法：起一个无头 Chrome（用本机 GPU 的 WebGL2）打开 `/dev/size?export=1`，把场景切成"定步长"模式，
// 一帧一帧地推（每帧 1/fps 秒），推一帧存一张 PNG，最后交给 ffmpeg 封装成 H.264。
//
// 断点续跑：中间帧按"工作目录 + 参数"存放（默认 G:\tmp\size-export\<参数>\frames），每帧先写临时文件再改名，
// 所以任何时刻被打断，磁盘上的帧都是完整的。重跑同样的参数时，已经抓好的帧直接跳过，镜头用"只推状态不渲染"
// 的快进补到断点，接着往下抓 —— 不重跑、不出接缝（快进走的步长和抓帧时完全一样，动画和吼叫的时机也一致）。
//
// 参数：
//   --at=start|giant|gmax|<序号>  从哪儿开始（默认 gmax：超极巨化那一段里）
//   --seconds=10                  片长（秒）
//   --fps=30                      帧率
//   --speed=1                     播放速度倍率
//   --width=1920 --height=1080    分辨率
//   --work=G:\tmp\size-export     中间帧和清单放这儿（同一组参数共用一个目录）
//   --out=<work>/video.mp4        成片输出（默认放工作目录里）
//   --url=...                     页面地址（默认 http://127.0.0.1:5199/pokedex/dev/size?export=1）
//   --chrome=...                  Chrome 路径
//   --ffmpeg=ffmpeg               ffmpeg 路径
//   --port=9333                   调试端口
//   --restart                     不续跑，清掉旧帧从头来

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'

const args = new Map<string, string>()
for (const arg of process.argv.slice(2)) {
  const match = /^--([^=]+)(?:=(.*))?$/.exec(arg)
  if (match) args.set(match[1], match[2] ?? 'true')
}
const at = args.get('at') ?? 'gmax'
const seconds = Number(args.get('seconds') ?? 10)
const fps = Number(args.get('fps') ?? 30)
const speed = Number(args.get('speed') ?? 1)
const width = Number(args.get('width') ?? 1920)
const height = Number(args.get('height') ?? 1080)
const workRoot = args.get('work') ?? 'G:\\tmp\\size-export'
const url = args.get('url') ?? 'http://127.0.0.1:5199/pokedex/dev/size?export=1'
const chromePath = args.get('chrome') ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ffmpegPath = args.get('ffmpeg') ?? 'ffmpeg'
const port = Number(args.get('port') ?? 9333)
const restart = args.has('restart')
const stepSeconds = 1 / fps
const total = Math.round(seconds * fps)

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))
const clock = (ms: number) => {
  const all = Math.round(ms / 1000)
  const h = Math.floor(all / 3600)
  const m = Math.floor((all % 3600) / 60)
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分 ${all % 60} 秒`
}

// ─── 极简 CDP 客户端（Node 自带 WebSocket，不装依赖） ─────────────────────────

interface CdpReply {
  id: number
  result?: Record<string, unknown>
  error?: { message: string }
}

class Cdp {
  private next = 1
  private readonly waiting = new Map<number, { resolve: (v: never) => void; reject: (e: Error) => void }>()

  private constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const reply = JSON.parse(String(event.data)) as CdpReply
      if (typeof reply.id !== 'number') return
      const waiter = this.waiting.get(reply.id)
      if (!waiter) return
      this.waiting.delete(reply.id)
      if (reply.error) waiter.reject(new Error(reply.error.message))
      else waiter.resolve((reply.result ?? {}) as never)
    })
  }

  static connect(wsUrl: string): Promise<Cdp> {
    return new Promise((done, fail) => {
      const socket = new WebSocket(wsUrl)
      socket.addEventListener('open', () => done(new Cdp(socket)))
      socket.addEventListener('error', () => fail(new Error('连不上 Chrome 的调试端口')))
    })
  }

  send<T = Record<string, unknown>>(method: string, params?: Record<string, unknown>): Promise<T> {
    const id = this.next++
    return new Promise<T>((done, fail) => {
      this.waiting.set(id, { resolve: done as never, reject: fail })
      this.socket.send(JSON.stringify({ id, method, params }))
    })
  }

  /** 在页面里跑一段表达式，取值回来（Promise 会等到 resolve） */
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const reply = await this.send<{ result: { value: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    })
    if (reply.exceptionDetails) throw new Error(`页面里报错：${reply.exceptionDetails.text}`)
    return reply.result.value
  }

  close(): void {
    this.socket.close()
  }
}

async function waitFor<T>(what: string, fn: () => Promise<T | null | undefined | false>, timeoutMs: number): Promise<T> {
  const start = Date.now()
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() - start > timeoutMs) throw new Error(`等 ${what} 超时（${timeoutMs / 1000} 秒）`)
    await delay(100)
  }
}

function run(command: string, commandArgs: string[]): Promise<void> {
  return new Promise((done, fail) => {
    // 走 shell：Windows 上的 ffmpeg 可能是 .bat 包装（pyenv 的 shim）。代价是 % 会被 shell 吃掉，
    // 交给调用的地方先转义（见 shellSafe）
    const child = spawn(command, commandArgs, { stdio: ['ignore', 'ignore', 'pipe'], shell: true })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('error', fail)
    child.on('close', (code) => (code === 0 ? done() : fail(new Error(`${command} 失败（退出码 ${code}）：${stderr.slice(-600)}`))))
  })
}

/** 交给 shell 之前把 % 转义掉（否则 .bat 包装会把 %06d 当成自己的参数） */
function shellSafe(value: string): string {
  return process.platform === 'win32' ? value.replace(/%/g, '%%') : value
}

function pngSize(file: string): { width: number; height: number } | null {
  try {
    const head = readFileSync(file).subarray(0, 24)
    if (head.length < 24) return null
    return { width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
  } catch {
    return null
  }
}

/** 这一帧的路径：六位数补零，按顺序排 */
const framePath = (framesDir: string, index: number) => join(framesDir, `${String(index).padStart(6, '0')}.png`)

/** 已经抓好多少帧：从 0 开始数到第一个缺口（每帧都是写完再改名，所以存在的帧一定完整） */
function countFrames(framesDir: string, width: number, height: number): number {
  const first = existsSync(framePath(framesDir, 0)) ? pngSize(framePath(framesDir, 0)) : null
  if (!first || first.width !== width || first.height !== height) return 0
  let done = 0
  while (done < total && existsSync(framePath(framesDir, done))) done++
  return done
}

/** 在页面里推进 frameCount 帧：先等模型到齐，再推步长，再等等（和抓帧时完全一样的步长和节奏） */
function pushExpression(frameCount: number, draw: boolean): string {
  return `(async () => {
    const s = window.sizeExport
    for (let n = 0; n < ${frameCount}; n++) {
      await s.settle()
      s.step(${stepSeconds}, ${draw})
      await s.settle()
    }
    return true
  })()`
}

// ─── 跑起来 ───────────────────────────────────────────────────────────────────

const profile = join(tmpdir(), `size-export-${Date.now()}`)
const browser = spawn(
  chromePath,
  [
    '--headless=new',
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profile}`,
    `--window-size=${width},${height}`,
    '--force-device-scale-factor=1',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-timer-throttling',
    '--disable-renderer-backgrounding',
    '--disable-backgrounding-occluded-windows',
    '--mute-audio',
    'about:blank',
  ],
  { stdio: 'ignore' },
)

let cdp: Cdp | null = null
try {
  // 等调试端口起来，连到那张空页面上
  const target = await waitFor('Chrome 的调试端口', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => null)
    if (!res?.ok) return null
    const list = (await res.json()) as { type: string; webSocketDebuggerUrl: string }[]
    return list.find((item) => item.type === 'page') ?? null
  }, 30000)
  cdp = await Cdp.connect(target.webSocketDebuggerUrl)

  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  console.log(`打开 ${url}`)
  await cdp.send('Page.navigate', { url })

  // 等页面和画面都挂好
  await waitFor('页面里的导出接口', () => cdp!.evaluate<boolean>('!!(window.sizeExport && window.sizeExport.ready())'), 180000)
  const count = await cdp.evaluate<number>('window.sizeExport.count()')
  const gmaxStart = await cdp.evaluate<number>('window.sizeExport.gmaxStart()')
  const firstGmax = gmaxStart > 0 ? gmaxStart : count
  const index =
    at === 'start' ? 0 : at === 'giant' ? Math.max(0, firstGmax - 1) : at === 'gmax' ? Math.min(count - 1, firstGmax + 2) : Number(at)
  if (!Number.isFinite(index) || index < 0 || index >= count) throw new Error(`--at=${at} 不对：队伍有 ${count} 只`)

  // 工作目录按参数分：同一组参数重跑就是续跑
  const key = `${String(index).padStart(4, '0')}_${speed}x_${width}x${height}_${fps}fps_${seconds}s`
  const workDir = join(workRoot, key)
  const framesDir = join(workDir, 'frames')
  const manifestPath = join(workDir, 'manifest.json')
  const out = resolve(args.get('out') ?? join(workDir, 'video.mp4'))
  const manifest = { url, index, speed, fps, width, height, total, createdAt: new Date().toISOString() }
  mkdirSync(workDir, { recursive: true })
  if (restart) rmSync(framesDir, { recursive: true, force: true })
  const previous = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof manifest) : null
  const fields = ['url', 'index', 'speed', 'fps', 'width', 'height', 'total'] as const
  const same = previous ? fields.every((field) => previous[field] === manifest[field]) : false
  if (previous && !same) {
    console.log('参数和上次不同，旧的中间帧作废')
    rmSync(framesDir, { recursive: true, force: true })
  }
  mkdirSync(framesDir, { recursive: true })
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2))

  const done = same && !restart ? countFrames(framesDir, width, height) : 0
  console.log(`队伍 ${count} 只，从第 ${index} 只开始（${speed} 倍速），${total} 帧 ${width}×${height}@${fps}`)
  console.log(`工作目录 ${workDir}`)
  if (done > 0) console.log(`续跑：前 ${done} 帧已经有了，接着抓第 ${done + 1} 帧（快进镜头中）`)

  // 切到定步长模式，落到起点
  await cdp.evaluate('window.sizeExport.manual(true)')
  await cdp.evaluate(`window.sizeExport.speed(${speed})`)
  await cdp.evaluate(at === 'start' ? 'window.sizeExport.seekStart()' : `window.sizeExport.seek(${index})`)
  await cdp.evaluate('(async () => { const s = window.sizeExport; await s.settle(); s.step(0, true); await s.settle(); return true })()')

  // 续跑：把镜头按同样的步长快进到断点（只推状态不渲染）
  if (done > 0) {
    const started = Date.now()
    const chunk = 1000
    for (let i = 0; i < done; i += chunk) {
      const count = Math.min(chunk, done - i)
      await cdp.evaluate(pushExpression(count, false))
      const spent = Date.now() - started
      const rate = (i + count) / Math.max(1, spent)
      process.stdout.write(`\r  快进 ${i + count}/${done}（还要 ${clock((done - i - count) / rate)}）`)
    }
    process.stdout.write('\n')
    await cdp.evaluate('(async () => { const s = window.sizeExport; await s.settle(); s.step(0, true); await s.settle(); return true })()')
  }

  // 一帧一帧推：先等模型到齐，再推步长并画出来（新到位的模型这一帧就直接画进去了），存成 PNG
  const started = Date.now()
  for (let i = done; i < total; i++) {
    const shot = await cdp.send<{ data: string }>('Page.captureScreenshot', { format: 'png', fromSurface: true })
    const file = framePath(framesDir, i)
    writeFileSync(`${file}.tmp`, Buffer.from(shot.data, 'base64'))
    renameSync(`${file}.tmp`, file)
    if (i + 1 < total) await cdp.evaluate(pushExpression(1, true))
    if ((i + 1) % 30 === 0 || i + 1 === total) {
      const spent = Date.now() - started
      const rate = (i + 1 - done) / Math.max(1, spent)
      process.stdout.write(`\r  帧 ${i + 1}/${total}  已用 ${clock(spent)}  还要 ${clock((total - i - 1) / rate)}   `)
    }
  }
  console.log('')

  const first = pngSize(framePath(framesDir, 0))
  if (!first || first.width !== width || first.height !== height) {
    throw new Error(`抓到的帧不对：${JSON.stringify(first)}，应该是 ${width}×${height}`)
  }

  // 封装成 H.264：yuv420p + faststart，播放器和网页都能直接读
  mkdirSync(dirname(out), { recursive: true })
  // ffmpeg 走 shell，用相对路径（工作目录是 web/，路径里没有空格）
  const input = shellSafe(relative(process.cwd(), join(framesDir, '%06d.png')))
  const output = shellSafe(relative(process.cwd(), out))
  console.log('编码 mp4…')
  await run(ffmpegPath, [
    '-y',
    '-framerate', String(fps),
    '-i', input,
    '-c:v', 'libx264',
    '-preset', 'medium',
    '-crf', '18',
    '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart',
    '-r', String(fps),
    output,
  ])
  const bytes = statSync(out).size
  console.log(`\n成片 ${out}（${(bytes / 1048576).toFixed(1)} MB，${total} 帧 / ${width}×${height}@${fps}）`)
  console.log(`中间帧留在 ${framesDir}：重跑同一组参数会跳过已抓好的部分`)
} finally {
  cdp?.close()
  browser.kill()
  await delay(500)
  // Chrome 退出时可能还占着 profile 里的文件：删不掉就算了，临时目录
  try {
    rmSync(profile, { recursive: true, force: true })
  } catch {
    // ignore
  }
}
