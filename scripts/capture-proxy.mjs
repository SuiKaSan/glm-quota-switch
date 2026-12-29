// 夹在 Claude Code 和插件中转之间的一层，用来在开发时看 Claude Code 实际发了什么。
// 它记下每个请求的头和请求体的结构（模型名、是否流式、带没带思考参数、有几个工具），再原样转给中转。
// 不记对话内容，不打印密钥。出错时的返回体很短、也没有对话内容，会原样记下前 600 字。它只监听本机，用完就关。
//
//   node --no-warnings scripts/capture-proxy.mjs            单独跑，记录打到标准输出
// 也可以 import { startCapture }，由别的脚本启动，通过 log 回调收记录。
import { execFileSync } from 'node:child_process'
import { createServer, request as httpRequest } from 'node:http'
import { fileURLToPath } from 'node:url'

/** 取中转认的本地口令。夹层把客户端带来的口令换成它，所以客户端随便填什么都能过。 */
export function localToken() {
  const out = execFileSync('orca', ['plugin', 'dev', 'request', 'local.glm-quota-switch', 'proxy.token', '--json'], {
    encoding: 'utf8',
    shell: true,
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  return JSON.parse(out).result.result.token
}

const SHOWN_HEADERS = ['anthropic-version', 'anthropic-beta', 'user-agent', 'x-app', 'accept', 'accept-encoding', 'content-type']

function summarizeHeaders(headers) {
  const names = Object.keys(headers).filter((name) => name !== 'x-stainless-retry-count')
  const shown = SHOWN_HEADERS.filter((name) => headers[name] !== undefined).map((name) => `${name}=${JSON.stringify(headers[name])}`)
  const auth = headers.authorization ? `authorization=带(${String(headers.authorization).split(' ')[0]}，${String(headers.authorization).length} 位)` : 'authorization=不带'
  const apiKey = headers['x-api-key'] ? `x-api-key=带(${String(headers['x-api-key']).length} 位)` : 'x-api-key=不带'
  return `请求头 ${names.length + 1} 个：${names.join(' ')}；${auth}；${apiKey}；${shown.join('；')}`
}

/** 只看请求体的结构，不看内容。 */
function summarizeBody(body) {
  let json
  try {
    json = JSON.parse(body.toString('utf8'))
  } catch {
    return `请求体 ${body.length} 字节，不是 JSON`
  }
  const parts = []
  for (const [name, value] of Object.entries(json)) {
    const size = JSON.stringify(value).length
    if (name === 'model') parts.push(`model=${value}`)
    else if (name === 'stream') parts.push(`stream=${value}`)
    else if (name === 'max_tokens') parts.push(`max_tokens=${value}`)
    else if (name === 'thinking') parts.push(`thinking=${JSON.stringify(value)}`)
    else if (name === 'tools' && Array.isArray(value)) parts.push(`tools=${value.length} 个 [${value.map((tool) => tool.name ?? tool.type).join(',')}]`)
    else if (name === 'system') {
      const blocks = Array.isArray(value) ? value : [value]
      parts.push(`system=${blocks.length} 块共 ${blocks.reduce((sum, block) => sum + String(typeof block === 'string' ? block : block.text).length, 0)} 字`)
    } else if (name === 'messages' && Array.isArray(value)) {
      parts.push(`messages=${value.length} 条 [${value.map((message) => message.role).join(',')}] 共 ${size} 字`)
    } else parts.push(`${name}(${size} 字)`)
  }
  return `请求体 ${body.length} 字节：${parts.join('；')}`
}

/** 开一个夹层。返回它监听的端口和关闭函数。 */
export async function startCapture({ port = 15731, upstreamPort = 15730, log = console.log } = {}) {
  const token = localToken()
  let count = 0
  let lastSummary = ''
  let repeats = 0
  const server = createServer((req, res) => {
    const id = ++count
    const started = performance.now()
    const elapsed = () => `${Math.round(performance.now() - started)}ms`
    const chunks = []
    let clientGone = false
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('error', () => {
      clientGone = true
    })
    req.on('close', () => {
      if (!req.complete) clientGone = true
    })
    req.on('end', () => {
      if (clientGone) {
        log(`#${id} 客户端在请求体发完之前就断了`)
        return
      }
      const body = Buffer.concat(chunks)
      const summary = `${req.method} ${req.url}；${summarizeHeaders(req.headers)}；${summarizeBody(body)}`
      // Claude Code 重试时会一字不差地再发一遍，这种只记一笔。
      if (summary === lastSummary) repeats += 1
      else {
        lastSummary = summary
        repeats = 0
      }
      log(repeats ? `#${id} → 和上一个请求一字不差（第 ${repeats + 1} 次）` : `#${id} → ${summary}`)
      const headers = { ...req.headers, authorization: `Bearer ${token}`, 'content-length': String(body.length) }
      delete headers.host
      delete headers['x-api-key']
      delete headers.connection
      const up = httpRequest({ host: '127.0.0.1', port: upstreamPort, method: req.method, path: req.url, headers }, (answer) => {
        let ended = false
        answer.on('end', () => {
          ended = true
        })
        res.on('close', () => {
          // 出错的回答已经在上面连返回体一起记过了，这里不重复。
          if (answer.statusCode < 400) log(`#${id} ${ended ? '回完了' : '没回完就断了'}，${elapsed()}`)
          // 客户端先走了就告诉中转别再等。
          if (!ended) up.destroy()
        })
        // 中转这边回了一半断掉（比如后台程序重启）时，管道不会替我们结束给客户端的响应，得自己掐断，
        // 不然客户端会一直挂着。这一点和中转 src/proxy.ts 里的处理是一回事。
        let failed = false
        const fail = () => {
          if (failed) return
          failed = true
          log(`#${id} 中转的连接回了一半就断了，掐断客户端这一侧，${elapsed()}`)
          res.destroy()
        }
        answer.on('error', fail)
        answer.on('aborted', fail)
        answer.on('close', () => {
          if (!answer.complete) fail()
        })
        if (answer.statusCode >= 400) {
          // 出错的回答很短，也没有对话内容，等它回完再一起记。
          const errorChunks = []
          answer.on('data', (chunk) => errorChunks.push(chunk))
          answer.on('end', () => {
            const retryAfter = answer.headers['retry-after'] ? `，retry-after=${answer.headers['retry-after']}` : ''
            log(`#${id} ← HTTP ${answer.statusCode}${retryAfter}，${elapsed()}：${errorChunks.join('').slice(0, 600)}`)
          })
        } else log(`#${id} ← HTTP ${answer.statusCode}，响应头 ${elapsed()}`)
        res.writeHead(answer.statusCode, answer.headers)
        answer.pipe(res)
      })
      up.on('error', (error) => {
        log(`#${id} 连不上中转：${error.message}，${elapsed()}`)
        if (res.headersSent) res.destroy()
        else {
          res.writeHead(502)
          res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: '中转没在听' } }))
        }
      })
      up.end(body)
    })
  })
  await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve))
  log(`夹层在 127.0.0.1:${port}，转给 127.0.0.1:${upstreamPort}`)
  return {
    port,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.()
        server.close(() => resolve())
      })
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const capture = await startCapture()
  console.log('按 Ctrl-C 停')
  process.on('SIGINT', () => {
    void capture.close().then(() => process.exit(0))
  })
}
