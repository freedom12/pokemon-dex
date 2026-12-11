// ─── 离线导出：把大小对比的画面渲染成视频（页内硬件编码 + 断点续跑 + 时间轴清单） ───
//
// 用法（在 web/ 下）：
//   pnpm exec tsx scripts/render-size-video.ts --at=start --seconds=60
//
// 流程：起一个无头 Chrome（本机 GPU 的 WebGL2）打开 `/dev/size?export=1`，把场景切成"定步长"模式，
// 一帧一帧地推（每帧 1/fps 秒）。画面留在页面里：`new VideoFrame(canvas)` 交给 **WebCodecs 的 VideoEncoder**
// 用硬件 H.264 编码，只把压缩后的几 KB 传出来 —— 不再每帧截一张 PNG 再经调试协议搬运（那是最慢的一步）。
//
// 分段：每 `--segment` 秒（默认 10）编码成一段独立的 H.264（每段以关键帧开头），
//   1) 断点：已经是完整一段的就不重跑；镜头用"只推状态不渲染"的快进补到断点，步长和抓帧时一样，画面没有接缝；
//   2) 拼接：最后把所有分段拼成一条，再按定质量（CRF 18）重编码一遍。
//
// 输出：一次导出放进 `G:\tmp\pokemon-size(年-月-日-时-分)`（目录名用短横线，Windows 文件名不能有冒号）：
//   video.mp4   成片
//   video.json  格式参数和这次导出的设置（帧率、码率、时长、帧数、起点…）
//   video.csv   时间轴清单：第几帧 / 什么时间哪只宝可梦到画面正中（超极巨化写在名字里，不单列）
// 中间分段放在 `G:\tmp\pokemon-size-work\<参数>` 下：换个时间重跑，已经完整的段照样复用。
//
// 参数：
//   --at=start|giant|gmax|<序号>  从哪儿开始（默认 gmax）
//   --seconds=10                  片长（秒）      --fps=30       帧率
//   --speed=1                     播放速度倍率    --width / --height   分辨率
//   --segment=10                  每段多少秒
//   --work=G:\tmp\pokemon-size-work  中间分段放这儿（按参数分目录，重跑能复用）
//   --out-root=G:\tmp             成片目录的父目录（建成 pokemon-size(时间)/）
//   --url=...                     页面地址        --chrome=...   Chrome 路径
//   --ffmpeg=ffmpeg               ffmpeg 路径     --port=9333    调试端口
//   --port-upload=9334            收分段用的本地端口
//   --crf=18                      成片质量（转码那一步）  --keep-intermediate  保留拼接后的中间文件
//   --restart                     不续跑，清掉旧分段从头来

import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'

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
const segmentSeconds = Number(args.get('segment') ?? 10)
const segmentFrames = Math.max(1, Math.round(segmentSeconds * fps))
const bitrate = Number(args.get('bitrate') ?? 20000000)
const crf = args.get('crf') ?? '18'
const workRoot = args.get('work') ?? 'G:\\tmp\\pokemon-size-work'
const outRoot = args.get('out-root') ?? 'G:\\tmp'
const url =
  args.get('url') ?? `http://127.0.0.1:5199/pokedex/dev/size?export=1${args.has('enhanced') ? '&enhanced=1' : ''}`
const chromePath = args.get('chrome') ?? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const ffmpegPath = args.get('ffmpeg') ?? 'ffmpeg'
const ffprobePath = args.get('ffprobe') ?? 'ffprobe'
const port = Number(args.get('port') ?? 9333)
const uploadPort = Number(args.get('port-upload') ?? 9334)
const restart = args.has('restart')
const stepSeconds = 1 / fps
const total = Math.round(seconds * fps)
const segmentCount = Math.ceil(total / segmentFrames)

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms))
const clock = (ms: number) => {
  const all = Math.round(ms / 1000)
  const h = Math.floor(all / 3600)
  const m = Math.floor((all % 3600) / 60)
  return h > 0 ? `${h} 小时 ${m} 分` : `${m} 分 ${all % 60} 秒`
}
/** 成片目录名用的时间戳：年-月-日-时-分（Windows 的文件名里不能有冒号） */
const stamp = (date = new Date()) => {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}-${pad(date.getMinutes())}`
}

const timecode = (seconds: number) => {
  const whole = Math.floor(seconds)
  const h = String(Math.floor(whole / 3600)).padStart(2, '0')
  const m = String(Math.floor((whole % 3600) / 60)).padStart(2, '0')
  const s = String(whole % 60).padStart(2, '0')
  const ms = String(Math.round((seconds - whole) * 1000)).padStart(3, '0')
  return `${h}:${m}:${s}.${ms}`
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

async function waitFor<T>(
  what: string,
  fn: () => Promise<T | null | undefined | false>,
  timeoutMs: number,
): Promise<T> {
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
    // 走 shell：Windows 上的 ffmpeg 可能是 .bat 包装（pyenv 的 shim）
    const child = spawn(command, commandArgs, { stdio: ['ignore', 'ignore', 'pipe'], shell: true })
    let stderr = ''
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('error', fail)
    child.on('close', (code) =>
      code === 0 ? done() : fail(new Error(`${command} 失败（退出码 ${code}）：${stderr.slice(-800)}`)),
    )
  })
}

/** 交给 shell 之前把 % 转义掉（否则 .bat 包装会把 %06d 当成自己的参数） */
const shellSafe = (value: string) => (process.platform === 'win32' ? value.replace(/%/g, '%%') : value)

/** 路径参数要加引号：成片目录名里带括号（pokemon-size(2026-…)），cmd 会把括号当分组 */
const quoted = (value: string) => `"${shellSafe(value)}"`

function runCapture(command: string, commandArgs: string[]): Promise<string> {
  return new Promise((done, fail) => {
    const child = spawn(command, commandArgs, { stdio: ['ignore', 'pipe', 'pipe'], shell: true })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => (stdout += String(chunk)))
    child.stderr.on('data', (chunk) => (stderr += String(chunk)))
    child.on('error', fail)
    child.on('close', (code) =>
      code === 0 ? done(stdout) : fail(new Error(`${command} 失败（${code}）：${stderr.slice(-400)}`)),
    )
  })
}

/** 读成片的真实格式（帧数、码率、像素格式这些以文件为准；读不到就用请求时的参数） */
async function probeVideo(
  file: string,
): Promise<{ streams?: Record<string, string>[]; format?: Record<string, string> }> {
  try {
    const output = await runCapture(ffprobePath, [
      '-v',
      'error',
      '-show_streams',
      '-show_format',
      '-of',
      'json',
      quoted(relative(process.cwd(), file)),
    ])
    return JSON.parse(output) as { streams?: Record<string, string>[]; format?: Record<string, string> }
  } catch {
    return {}
  }
}

interface TimelineEntry {
  index: number
  id: string
  name: string
  form: string
  female: boolean
  gigantamax: boolean
  height: string
  label: string
  seconds: number | null
}

// ─── 收分段用的本地小服务（页内编码完的字节 POST 过来，直接落盘） ─────────────

function startUploadServer(dir: string): Promise<{ close: () => void }> {
  const server = createServer((request, response) => {
    const headers = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, OPTIONS',
      'Access-Control-Allow-Headers': '*',
    }
    if (request.method === 'OPTIONS') {
      response.writeHead(204, headers)
      response.end()
      return
    }
    const match = /^\/seg\/(\d+)$/.exec(request.url ?? '')
    if (request.method !== 'POST' || !match) {
      response.writeHead(400, headers)
      response.end('bad request')
      return
    }
    const file = join(dir, `seg-${match[1].padStart(5, '0')}.h264`)
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      // 先写临时文件再改名：中途挂掉也不会留下半段
      writeFileSync(`${file}.tmp`, Buffer.concat(chunks))
      renameSync(`${file}.tmp`, file)
      response.writeHead(200, headers)
      response.end('ok')
    })
  })
  return new Promise((done) => server.listen(uploadPort, '127.0.0.1', () => done({ close: () => server.close() })))
}

// ─── 页内编码器：注入到页面里 ──────────────────────────────────────────────────

const encoderSource = `(() => {
  const canvas = document.querySelector('canvas')
  let encoder = null
  let chunks = []
  let pushed = 0
  let failed = null
  window.sizeEncoder = {
    supported: async () => {
      if (typeof VideoEncoder === 'undefined') return 'no VideoEncoder'
      const support = await VideoEncoder.isConfigSupported({
        codec: 'avc1.640028', width: ${width}, height: ${height}, bitrate: ${bitrate}, framerate: ${fps},
      })
      return support.supported ? 'ok' : 'H.264 not supported'
    },
    begin: () => {
      chunks = []
      pushed = 0
      failed = null
      encoder = new VideoEncoder({
        output: (chunk) => {
          const bytes = new Uint8Array(chunk.byteLength)
          chunk.copyTo(bytes)
          chunks.push(bytes)
        },
        error: (error) => { failed = String(error) },
      })
      encoder.configure({
        codec: 'avc1.640028',
        width: ${width},
        height: ${height},
        bitrate: ${bitrate},
        framerate: ${fps},
        bitrateMode: 'variable',
        latencyMode: 'quality',
        avc: { format: 'annexb' },
      })
      return true
    },
    push: (frame, keyFrame) => {
      if (!encoder) return false
      if (failed) throw new Error(failed)
      const videoFrame = new VideoFrame(canvas, {
        timestamp: Math.round((frame * 1000000) / ${fps}),
        duration: Math.round(1000000 / ${fps}),
      })
      encoder.encode(videoFrame, { keyFrame: !!keyFrame })
      videoFrame.close()
      pushed++
      return true
    },
    end: async (url) => {
      if (!encoder) return 0
      await encoder.flush()
      if (failed) throw new Error(failed)
      const size = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
      const all = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        all.set(chunk, offset)
        offset += chunk.byteLength
      }
      encoder.close()
      encoder = null
      chunks = []
      const response = await fetch(url, { method: 'POST', body: all })
      if (!response.ok) throw new Error('上传分段失败：' + response.status)
      return { bytes: size, pushed }
    },
  }
})()`

/** 推进 frameCount 帧、不画（续跑快进用） */
const pushExpression = (frameCount: number) => `(async () => {
  const s = window.sizeExport
  for (let n = 0; n < ${frameCount}; n++) {
    await s.settle()
    s.step(${stepSeconds}, false)
    await s.settle()
  }
  return true
})()`

// ─── 跑起来 ───────────────────────────────────────────────────────────────────

const jobStarted = Date.now()
const profile = join(tmpdir(), `size-export-${Date.now()}`)
let upload: { close: () => void } | null = null
let cdp: Cdp | null = null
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

try {
  // 等调试端口起来，连到那张空页面上
  const target = await waitFor(
    'Chrome 的调试端口',
    async () => {
      const res = await fetch(`http://127.0.0.1:${port}/json/list`).catch(() => null)
      if (!res?.ok) return null
      const list = (await res.json()) as { type: string; webSocketDebuggerUrl: string }[]
      return list.find((item) => item.type === 'page') ?? null
    },
    30000,
  )
  cdp = await Cdp.connect(target.webSocketDebuggerUrl)
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')
  await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
  console.log(`打开 ${url}`)
  await cdp.send('Page.navigate', { url })
  await waitFor(
    '页面里的导出接口',
    () => cdp!.evaluate<boolean>('!!(window.sizeExport && window.sizeExport.ready())'),
    180000,
  )

  const count = await cdp.evaluate<number>('window.sizeExport.count()')
  const gmaxStart = await cdp.evaluate<number>('window.sizeExport.gmaxStart()')
  const firstGmax = gmaxStart > 0 ? gmaxStart : count
  const index =
    at === 'start'
      ? 0
      : at === 'giant'
        ? Math.max(0, firstGmax - 1)
        : at === 'gmax'
          ? Math.min(count - 1, firstGmax + 2)
          : Number(at)
  if (!Number.isFinite(index) || index < 0 || index >= count) throw new Error(`--at=${at} 不对：队伍有 ${count} 只`)

  // 工作目录按参数分：同一组参数重跑就是续跑
  const key = `${String(index).padStart(4, '0')}_${speed}x_${width}x${height}_${fps}fps_${seconds}s`
  const workDir = join(workRoot, key)
  const segmentsDir = join(workDir, 'segments')
  const manifestPath = join(workDir, 'manifest.json')
  // 同一分钟跑两次时目录会撞名：后面加 -2、-3
  const base = join(outRoot, `pokemon-size(${stamp()})`)
  let outDir = resolve(base)
  for (let n = 2; existsSync(outDir); n++) outDir = resolve(`${base}-${n}`)
  const videoPath = join(outDir, 'video.mp4')
  const metaPath = join(outDir, 'video.json')
  const csvPath = join(outDir, 'video.csv')
  const config = {
    url,
    index,
    speed,
    fps,
    width,
    height,
    total,
    segmentFrames,
    encoder: 'webcodecs',
    createdAt: new Date().toISOString(),
  }
  mkdirSync(segmentsDir, { recursive: true })
  const previous = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as typeof config) : null
  const fields = ['url', 'index', 'speed', 'fps', 'width', 'height', 'total', 'segmentFrames', 'encoder'] as const
  const same = previous ? fields.every((field) => previous[field] === config[field]) : false
  if (previous && !same) {
    console.log('参数和上次不同，旧的中间文件作废')
    rmSync(segmentsDir, { recursive: true, force: true })
    mkdirSync(segmentsDir, { recursive: true })
  }
  writeFileSync(manifestPath, JSON.stringify(config, null, 2))

  /** 已经完整编好的分段数（分段文件是写完再改名，所以存在的一定完整） */
  const doneSegments = restart ? 0 : readdirSync(segmentsDir).filter((name) => /^seg-\d{5}\.h264$/.test(name)).length
  if (restart) rmSync(segmentsDir, { recursive: true, force: true })
  mkdirSync(segmentsDir, { recursive: true })

  upload = await startUploadServer(segmentsDir)
  const support = await (async () => {
    await cdp!.evaluate(encoderSource)
    return cdp!.evaluate<string>('window.sizeEncoder.supported()')
  })()
  if (support !== 'ok') throw new Error(`这个 Chrome 不能页内编码：${support}`)
  console.log(
    `队伍 ${count} 只，从第 ${index} 只开始（${speed} 倍速），${total} 帧 ${width}×${height}@${fps}，分 ${segmentCount} 段`,
  )
  console.log(`工作目录 ${workDir}`)
  if (doneSegments > 0) console.log(`续跑：前 ${doneSegments} 段（${doneSegments * segmentFrames} 帧）已经有了`)

  // 切到定步长模式，落到起点，拿时间轴清单
  await cdp.evaluate('window.sizeExport.manual(true)')
  await cdp.evaluate(`window.sizeExport.speed(${speed})`)
  await cdp.evaluate(at === 'start' ? 'window.sizeExport.seekStart()' : `window.sizeExport.seek(${index})`)
  await cdp.evaluate(
    '(async () => { const s = window.sizeExport; await s.settle(); s.step(0, true); await s.settle(); return true })()',
  )
  const timeline = await cdp.evaluate<TimelineEntry[]>('window.sizeExport.timeline()')

  // 续跑：把镜头按同样的步长快进到断点（只推状态不渲染）
  const doneFrames = Math.min(total, doneSegments * segmentFrames)
  if (doneFrames > 0) {
    const started = Date.now()
    const chunk = 1000
    for (let i = 0; i < doneFrames; i += chunk) {
      const step = Math.min(chunk, doneFrames - i)
      await cdp.evaluate(pushExpression(step))
      const spent = Date.now() - started
      const rate = (i + step) / Math.max(1, spent)
      process.stdout.write(`\r  快进 ${i + step}/${doneFrames}（还要 ${clock((doneFrames - i - step) / rate)}）   `)
    }
    process.stdout.write('\n')
    await cdp.evaluate(
      '(async () => { const s = window.sizeExport; await s.settle(); s.step(0, true); await s.settle(); return true })()',
    )
  }

  // 一段一段地推 + 页内编码
  const started = Date.now()
  let encoded = doneSegments
  for (let segment = doneSegments; segment < segmentCount; segment++) {
    const from = segment * segmentFrames
    const till = Math.min(total, from + segmentFrames)
    await cdp.evaluate('window.sizeEncoder.begin()')
    for (let frame = from; frame < till; frame++) {
      // 一帧一次往返：等模型到齐 → 推一帧并画出来 → 交给编码器（分段的第一帧是关键帧）
      await cdp.evaluate(`(async () => {
        const s = window.sizeExport
        await s.settle()
        s.step(${stepSeconds}, true)
        await s.settle()
        window.sizeEncoder.push(${frame}, ${frame === from})
        return true
      })()`)
    }
    const { bytes, pushed } = await cdp.evaluate<{ bytes: number; pushed: number }>(
      `window.sizeEncoder.end('http://127.0.0.1:${uploadPort}/seg/${segment}')`,
    )
    if (pushed !== till - from) throw new Error(`第 ${segment} 段只编进去 ${pushed}/${till - from} 帧`)
    encoded++
    const spent = Date.now() - started
    const rate = (encoded - doneSegments) / Math.max(1, spent)
    const left = (segmentCount - encoded) / Math.max(1e-6, rate)
    process.stdout.write(
      `\r  第 ${encoded}/${segmentCount} 段（${from + (till - from)}/${total} 帧，本段 ${(bytes / 1048576).toFixed(1)} MB）已用 ${clock(spent)} 还要 ${clock(left)}   `,
    )
  }
  const encodeDoneAt = Date.now()
  console.log('')

  // 拼接 + 按定质量重编码
  const segments = readdirSync(segmentsDir)
    .filter((name) => /^seg-\d{5}\.h264$/.test(name))
    .sort()
    .map((name) => join(segmentsDir, name))
  if (segments.length !== segmentCount) throw new Error(`分段数对不上：${segments.length}/${segmentCount}`)
  mkdirSync(outDir, { recursive: true })
  console.log('拼接 + 转码 mp4…')
  // 分段是裸 H.264（annexb）：用 concat 协议串起来，一次转成定质量的 mp4。
  // 别用 -c copy —— 裸流的帧率是猜的，直接复制会按错误的时间轴丢掉一部分帧
  const concatList = segments.map((file) => relative(process.cwd(), file)).join('|')
  await run(ffmpegPath, [
    '-y',
    '-f',
    'h264',
    '-r',
    String(fps),
    '-i',
    `"concat:${shellSafe(concatList)}"`,
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    crf,
    '-pix_fmt',
    'yuv420p',
    '-movflags',
    '+faststart',
    '-r',
    String(fps),
    quoted(relative(process.cwd(), videoPath)),
  ])

  // 时间轴清单：第几帧 / 什么时间 / 哪只到画面正中
  // 时间原点：从路线起点开始就是 0；落在某一只的正中时是它自己的时间
  const origin = at === 'start' ? 0 : (timeline[index]?.seconds ?? 0)
  const rows = timeline
    .map((entry) => {
      if (entry.seconds === null) return null
      const offset = entry.seconds - origin
      const frame = Math.round(offset * fps)
      if (frame < 0 || frame >= total) return null
      return { ...entry, frame, seconds: offset, timecode: timecode(Math.max(0, offset)) }
    })
    .filter((row): row is NonNullable<typeof row> => row !== null)
    .sort((a, b) => a.frame - b.frame)
  // 时间轴清单：超极巨化写在名字里，不单列
  const csv = [
    '帧,秒,时间码,图鉴条目,名字',
    ...rows.map((row) => `${row.frame},${row.seconds.toFixed(3)},${row.timecode},${row.id},${row.label}`),
  ]
  // 前面加 BOM：Excel 打开才认得出是 UTF-8
  writeFileSync(csvPath, '\ufeff' + csv.join('\n') + '\n')

  // 元数据：格式参数以文件为准（ffprobe 读出来的），再加上这次导出的设置
  const probe = await probeVideo(videoPath)
  const stream = (probe.streams ?? []).find((item) => item.codec_type === 'video') ?? {}
  const durationSeconds = Number(probe.format?.duration ?? seconds)
  const meta = {
    file: 'video.mp4',
    createdAt: new Date().toISOString(),
    createdLocal: stamp(),
    format: {
      container: 'mp4',
      codec: stream.codec_name ?? 'h264',
      profile: stream.profile ?? null,
      width: Number(stream.width ?? width),
      height: Number(stream.height ?? height),
      frameRate: stream.r_frame_rate ?? `${fps}/1`,
      pixelFormat: stream.pix_fmt ?? 'yuv420p',
      frames: Number(stream.nb_frames ?? total),
      durationSeconds,
      sizeBytes: statSync(videoPath).size,
      bitrate: Number(probe.format?.bit_rate ?? 0),
    },
    render: {
      encoder: 'WebCodecs VideoEncoder（页面内硬件 H.264）',
      speed,
      rangeSeconds: seconds,
      segmentSeconds,
      intermediateBitrate: bitrate,
      crf: Number(crf),
      startIndex: index,
      startLabel: timeline[index]?.label ?? '',
      renderSeconds: Number(((encodeDoneAt - started) / 1000).toFixed(1)),
      totalSeconds: Number(((Date.now() - jobStarted) / 1000).toFixed(1)),
    },
    source: { page: url, models: 'PocketMonsterViewer', entries: count },
    timeline: { file: 'video.csv', entries: rows.length },
  }
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n')

  console.log(`\n输出目录 ${outDir}`)
  console.log(
    `  video.mp4   ${(meta.format.sizeBytes / 1048576).toFixed(1)} MB，${meta.format.frames} 帧 ${meta.format.width}×${meta.format.height}@${fps}，${durationSeconds.toFixed(3)} 秒`,
  )
  console.log(`  video.json  格式参数和这次的导出设置`)
  console.log(`  video.csv   时间轴清单 ${rows.length} 条`)
  console.log(`分段留在 ${segmentsDir}：重跑同一组参数会跳过已经完整的段`)
} finally {
  cdp?.close()
  upload?.close()
  browser.kill()
  await delay(500)
  try {
    rmSync(profile, { recursive: true, force: true })
  } catch {
    // Chrome 还占着临时目录里的文件时删不掉，无所谓
  }
}
