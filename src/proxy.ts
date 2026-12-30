// 中转：认本地口令，按选号给出的顺序试，失败了换下一个号，把智谱的回答原样回给客户端。
// 挑哪个号、出错以后怎么处置不在这里，在 selector.ts。
import { createServer, type ClientRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib'
import type { ProxyLogEntry, SwitchEvent } from './protocol'
import { classify, errorExcerpt, reasonText, type Outcome, type Verdict } from './selector'

const UPSTREAM_HOST = 'open.bigmodel.cn'

/**
 * 只转这些路径，别的路径带着口令也不转。
 * Claude Code 用 /api/anthropic/ 下的模型接口；视觉理解 MCP 用 /api/paas/v4/chat/completions；
 * 联网搜索、网页读取、ZRead 三个 MCP 在 /api/mcp/ 下；最后两条是查额度和重置卡。
 */
const ALLOWED_PATHS = ['/api/anthropic/', '/api/paas/', '/api/mcp/', '/api/monitor/usage/quota/limit', '/api/biz/customer-package-reset/']

/** 等智谱回响应头最多等多久。 */
const HEADERS_TIMEOUT_MS = 120_000
/** 流式回答等第一块数据最多等多久，等不到也照样交给客户端。 */
const FIRST_CHUNK_TIMEOUT_MS = 60_000
/** 请求体整个读进内存才好换号重发，给它一个上限。 */
const BODY_LIMIT = 128 * 1024 * 1024
const ERROR_BODY_LIMIT = 1024 * 1024
const ERROR_BODY_TIMEOUT_MS = 10_000

export interface Candidate {
  id: string
  name: string
  key: string
}

/** 发往上游的那一下。 */
export type Send = (
  options: { host: string; port: number; method: string; path: string; headers: Record<string, string> },
  onResponse: (response: IncomingMessage) => void
) => ClientRequest

export type ProxyOptions = {
  /** 0 表示让系统随便挑一个端口。 */
  port: number
  /** 本地口令。请求带来的 Authorization 必须是 `Bearer <口令>`。 */
  localToken: () => Promise<string>
  /** 按尝试顺序排好的号，都带着 key。 */
  pick: () => Promise<Candidate[]>
  /** 一个请求在某个号上试完了。回 moveOn 就换下一个号。 */
  report: (id: string, outcome: Outcome) => Verdict
  /** 每个请求结束时调用一次。 */
  onDone?: (entry: ProxyLogEntry) => void
  /** 每换一次号调用一次。 */
  onSwitch?: (event: SwitchEvent) => void
  /** 监听成功以后，服务器自己再出错走这里。 */
  onError?: (error: Error) => void
  /** 发往上游的那一下。测试里换成打到本机的假上游。 */
  send?: Send
  /** 测试时调短。 */
  headersTimeoutMs?: number
  firstChunkTimeoutMs?: number
}

/** 逐跳的首部，两个方向都不转。 */
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade'
])
/** 请求里会被替换掉的两项，外加 host。 */
const NOT_FORWARDED = new Set([...HOP_BY_HOP, 'host', 'authorization', 'x-api-key'])

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function errorBody(type: string, text: string): string {
  return JSON.stringify({ type: 'error', error: { type, message: text } })
}

function replyJson(res: ServerResponse, status: number, type: string, text: string): void {
  if (res.headersSent || res.writableEnded) return
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  res.end(errorBody(type, text))
}

/** 把一个请求或响应的首部抄成能用的样子。 */
function copyHeaders(headers: IncomingMessage['headers'], skip: Set<string>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || skip.has(name)) continue
    out[name] = Array.isArray(value) ? value.join(', ') : value
  }
  return out
}

/** 这个路径让不让转。带 .. 的不让，免得绕过名单。 */
export function isAllowed(path: string): boolean {
  if (/\/\.{1,2}(\/|$)/.test(path)) return false
  return ALLOWED_PATHS.some((allowed) => (allowed.endsWith('/') ? path.startsWith(allowed) : path === allowed))
}

/** 模型接口的回答要等第一块数据到了再交给客户端，这之前出错还能换号。MCP 接口有的开了流就一直不发东西，不等。 */
const waitsForFirstChunk = (method: string, path: string): boolean => method === 'POST' && (path.startsWith('/api/anthropic/') || path.startsWith('/api/paas/'))

class TooLarge extends Error {}

/** 把请求体整个读进来。换号重发要原样再发一遍，流只能读一次。 */
async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const part = chunk as Buffer
    size += part.length
    if (size > limit) throw new TooLarge()
    chunks.push(part)
  }
  return Buffer.concat(chunks)
}

/** 错误返回体要是压缩过的，解开再找错误码。解不开就照原样用。 */
function decode(body: Buffer, encoding: unknown): Buffer {
  const kind = String(encoding ?? '').trim().toLowerCase()
  try {
    if (kind === 'gzip') return gunzipSync(body)
    if (kind === 'br') return brotliDecompressSync(body)
    if (kind === 'deflate') return inflateSync(body)
  } catch {
    return body
  }
  return body
}

function parseJson(body: Buffer): unknown {
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
}

/** 上游回的错误响应，整个读完留着的。全失败时原样交给客户端。 */
interface ErrorResponse {
  status: number
  headers: IncomingMessage['headers']
  body: Buffer
  /** 读到一半超时或太长被截断了，回给客户端时 content-length 要改。 */
  truncated: boolean
}

type Attempt =
  | { kind: 'ok'; response: IncomingMessage; first: Buffer | null }
  | { kind: 'failed'; outcome: Outcome; response: ErrorResponse | null }

/** 把错误响应整段读完。读一半断了或者超时，读到多少算多少。 */
function readErrorBody(up: IncomingMessage): Promise<{ body: Buffer; truncated: boolean }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = []
    let size = 0
    let settled = false
    const done = (truncated: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ body: Buffer.concat(chunks), truncated })
    }
    const timer = setTimeout(() => {
      up.destroy()
      done(true)
    }, ERROR_BODY_TIMEOUT_MS)
    timer.unref()
    up.on('data', (chunk: Buffer) => {
      size += chunk.length
      chunks.push(chunk)
      if (size > ERROR_BODY_LIMIT) {
        up.destroy()
        done(true)
      }
    })
    up.on('end', () => done(false))
    up.on('error', () => done(true))
    up.on('aborted', () => done(true))
  })
}

/**
 * 用一个号发一次。成功时上游的回答已经准备好交给客户端：流式的等到了第一块数据，流被按住暂停。
 * 失败时带回原因，由调用的人决定换不换号。
 */
function attempt(context: {
  req: IncomingMessage
  method: string
  /** 带查询串的路径，原样转出去。 */
  url: string
  body: Buffer
  options: ProxyOptions
  candidate: Candidate
  /** 记下正在进行的上游请求，客户端断开时好停掉它。 */
  track: (upstream: ClientRequest) => void
}): Promise<Attempt> {
  const { req, method, url, body, options, candidate, track } = context
  return new Promise<Attempt>((resolve) => {
    let settled = false
    const finish = (value: Attempt): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const fail = (outcome: Outcome, response: ErrorResponse | null = null): void => finish({ kind: 'failed', outcome, response })

    const headers = copyHeaders(req.headers, NOT_FORWARDED)
    headers.authorization = `Bearer ${candidate.key}`
    if (body.length > 0) headers['content-length'] = String(body.length)

    const headersTimeoutMs = options.headersTimeoutMs ?? HEADERS_TIMEOUT_MS
    const timer = setTimeout(() => upstream.destroy(new Error(TIMEOUT)), headersTimeoutMs)
    timer.unref()

    let upstream: ClientRequest
    try {
      upstream = (options.send ?? httpsRequest)({ host: UPSTREAM_HOST, port: 443, method, path: url, headers }, (up) => {
        clearTimeout(timer)
        const status = up.statusCode ?? 502
        if (status >= 400) {
          // 错误响应整段读完，看清错误码再决定换不换号。
          void readErrorBody(up).then(({ body: error, truncated }) => {
            const decoded = decode(error, up.headers['content-encoding'])
            // 上游的原话跟着换号原因走。里面要是带着这个号的 key，换掉。
            const plain = decoded.toString('utf8').split(candidate.key).join('<key>')
            fail(classify(status, parseJson(decoded), errorExcerpt(plain)), { status, headers: up.headers, body: error, truncated })
          })
          return
        }
        if (!waitsForFirstChunk(method, url.split('?')[0] ?? url)) {
          finish({ kind: 'ok', response: up, first: null })
          return
        }
        waitForFirst(
          up,
          options.firstChunkTimeoutMs ?? FIRST_CHUNK_TIMEOUT_MS,
          (first) => finish({ kind: 'ok', response: up, first }),
          (why) => fail({ kind: 'fault', detail: why })
        )
      })
    } catch (error) {
      fail({ kind: 'fault', detail: `请求发送失败：${message(error).split('\n')[0]}` })
      return
    }
    track(upstream)
    upstream.on('error', (error: Error) => {
      const detail = error.message === TIMEOUT ? `等待智谱响应超过 ${Math.round(headersTimeoutMs / 1000)} 秒` : `无法连接智谱：${message(error).split('\n')[0]}`
      fail({ kind: 'fault', detail })
    })
    upstream.end(body)
  })
}

const TIMEOUT = '__proxy_headers_timeout__'
const OK: Outcome = { kind: 'ok', detail: '' }

/**
 * 等上游的第一块数据。等到了就把流按住（剩下的交给 pipe），回第一块；
 * 这之前断了就报错；一直等不到也照样放行。
 */
function waitForFirst(up: IncomingMessage, limit: number, ok: (first: Buffer | null) => void, fail: (why: string) => void): void {
  let settled = false
  let first: Buffer | null = null
  let timer: ReturnType<typeof setTimeout> | undefined
  const settle = (run: () => void): void => {
    if (settled) return
    settled = true
    clearTimeout(timer)
    up.off('data', onData)
    up.off('end', onEnd)
    up.off('error', onBroken)
    up.off('aborted', onBroken)
    run()
  }
  timer = setTimeout(() => settle(() => ok(null)), limit)
  timer.unref()
  const onData = (chunk: Buffer): void => {
    if (settled) return
    first = chunk
    // 先把流按住，免得交给 pipe 之前漏掉数据。
    up.pause()
    settle(() => ok(first))
  }
  const onEnd = (): void => settle(() => ok(null))
  const onBroken = (): void => settle(() => fail('智谱在开始响应后中断了连接'))
  up.on('data', onData)
  up.on('end', onEnd)
  up.on('error', onBroken)
  up.on('aborted', onBroken)
}

/** 上游的回答原样回给客户端。回到一半上游断了，就掐断客户端的连接，不让它干等。 */
function relay(res: ServerResponse, up: IncomingMessage, first: Buffer | null): void {
  res.writeHead(up.statusCode ?? 502, copyHeaders(up.headers, HOP_BY_HOP))
  if (first?.length) res.write(first)
  // 还没有数据时也要把响应头发出去。writeHead 只是把头准备好，不主动发。
  else res.flushHeaders()
  const cut = (): void => {
    if (!res.writableEnded) res.destroy()
  }
  up.on('error', cut)
  up.on('aborted', cut)
  up.on('close', () => {
    if (!up.complete) cut()
  })
  up.pipe(res)
}

/** 全失败时把最后的报错原样交给客户端。智谱连响应都没给，就回 502 和最后一次的原因。 */
function relayFailure(res: ServerResponse, failure: Attempt & { kind: 'failed' }): number {
  const response = failure.response
  if (response) {
    const headers = copyHeaders(response.headers, HOP_BY_HOP)
    if (response.truncated) headers['content-length'] = String(response.body.length)
    res.writeHead(response.status, headers)
    res.end(response.body)
    return response.status
  }
  replyJson(res, 502, 'api_error', `已尝试所有可用账号，均未成功。最后一次：${failure.outcome.detail}`)
  return 502
}

/** 开一个只监听本机的中转。 */
export function startProxy(options: ProxyOptions): Promise<Server> {
  const server = createServer((req, res) => {
    handle(req, res, options).catch((error: unknown) => {
      // 走到这里是中转自己出了错。接住它，不然会把后台程序带崩。
      replyJson(res, 500, 'api_error', `中转内部错误：${message(error)}`)
    })
  })
  // 请求体可能很大、流可能很长，时长交给客户端去管。
  server.requestTimeout = 0
  server.timeout = 0
  return new Promise((resolve, reject) => {
    let up = false
    // 监听成功之前出错是在启动，之后出错只是运行中的事。
    server.on('error', (error: Error) => {
      if (up) options.onError?.(error)
      else reject(error)
    })
    server.listen(options.port, '127.0.0.1', () => {
      up = true
      resolve(server)
    })
  })
}

async function handle(req: IncomingMessage, res: ServerResponse, options: ProxyOptions): Promise<void> {
  const url = req.url ?? '/'
  const method = req.method ?? 'GET'
  const path = url.split('?')[0] ?? url
  const started = Date.now()
  let attempts = 0
  let used: string | null = null
  let done = false
  let active: ClientRequest | undefined
  const finish = (status: number): void => {
    if (done) return
    done = true
    options.onDone?.({ at: started, method, path, status, ms: Date.now() - started, account: used, attempts })
  }
  const refuse = (status: number, type: string, text: string): void => {
    replyJson(res, status, type, text)
    finish(status)
  }
  // 客户端先断了就记一笔，正在进行的上游请求也停掉。
  res.on('close', () => {
    finish(res.headersSent ? (res.statusCode ?? 0) : 0)
    active?.destroy()
  })

  if (url === '/_ping') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' })
    res.end('pong')
    return
  }
  // 以 /_ 开头的是中转自己的路径，不往外转。
  if (url.startsWith('/_')) {
    refuse(404, 'not_found_error', '路径不存在')
    return
  }

  const token = await options.localToken()
  if (!token || req.headers.authorization !== `Bearer ${token}`) {
    refuse(401, 'authentication_error', '中转仅接受本插件签发的本地口令')
    return
  }
  if (!isAllowed(path)) {
    refuse(404, 'not_found_error', '中转仅转发智谱的模型接口、MCP 接口和额度接口')
    return
  }

  let body: Buffer
  try {
    body = await readBody(req, BODY_LIMIT)
  } catch (error) {
    if (error instanceof TooLarge) refuse(413, 'request_too_large', '请求体过大，中转不予转发')
    // 客户端读到一半断了。连接已经没了，没什么可回的。
    else finish(0)
    return
  }

  const candidates = (await options.pick()).filter((candidate) => candidate.key)
  if (candidates.length === 0) {
    refuse(503, 'api_error', '中转当前没有可用账号')
    return
  }

  let last: (Attempt & { kind: 'failed' }) | null = null
  let lastTried: Candidate | null = null
  for (const [index, candidate] of candidates.entries()) {
    // 客户端在两次尝试之间断开了，就不用再试了。
    if (res.destroyed) return
    attempts += 1
    lastTried = candidate
    const result = await attempt({ req, method, url, body, options, candidate, track: (upstream) => (active = upstream) })
    if (res.writableEnded || res.destroyed) return
    if (result.kind === 'ok') {
      used = candidate.name
      // 成功了也要说一声：选号的靠它解除这个号的停用、把连续出错的数清零。
      options.report(candidate.id, OK)
      relay(res, result.response, result.first)
      return
    }
    last = result
    const outcome = result.outcome
    if (!options.report(candidate.id, outcome).moveOn) break
    if (outcome.kind !== 'rate' && outcome.kind !== 'quota' && outcome.kind !== 'fault') break
    const next = candidates[index + 1]
    if (next) options.onSwitch?.({ at: Date.now(), from: candidate.name, to: next.name, reason: reasonText(outcome), kind: outcome.kind, path })
  }
  if (res.writableEnded || res.destroyed) return
  // 报错是智谱回的，说明这个号确实用上了，请求记录里写上它。连智谱都没连上的不算。
  if (last?.response && lastTried) used = lastTried.name
  finish(last ? relayFailure(res, last) : 502)
}
