// 中转本身，拿本机的假上游试：认口令、只转名单里的路径、按顺序试号、失败了换号、全失败把报错原样交回去。
import { request, type ServerResponse } from 'node:http'
import { gzipSync } from 'node:zlib'
import { assert, test } from 'orca/testing'
import type { ProxyLogEntry, SwitchEvent } from './protocol'
import { isAllowed, startProxy, type Candidate, type ProxyOptions } from './proxy'
import type { Outcome } from './selector'
import { byKey, closeServer, echoUpstream, failUpstreamWith, fakeUpstream, type Responder, type Seen } from './test-helpers'

const KEYS = { a: 'key-of-a', b: 'key-of-b', c: 'key-of-c' }
const CANDIDATES: Candidate[] = [
  { id: 'a', name: '账号 1', key: KEYS.a },
  { id: 'b', name: '账号 2', key: KEYS.b },
  { id: 'c', name: '账号 3', key: KEYS.c }
]
const TOKEN = 'local-token'
const MESSAGES = '/api/anthropic/v1/messages?beta=true'
/** 智谱那种 429 的返回体，测试里原样比。 */
const errorBody = (code: string): string =>
  JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', code, message: `[${code}][测试用的报错]` }, request_id: 'req-1' })

/** 收下请求以后一直不回答，留到测试结束再收掉。 */
const HANGING: ServerResponse[] = []
const hang: Responder = (res) => {
  HANGING.push(res)
}

function call(
  port: number,
  init: { path?: string; method?: string; body?: string; headers?: Record<string, string>; token?: string; signal?: AbortSignal } = {}
): Promise<Response> {
  const method = init.method ?? 'POST'
  return fetch(`http://127.0.0.1:${port}${init.path ?? MESSAGES}`, {
    method,
    headers: {
      authorization: `Bearer ${init.token ?? TOKEN}`,
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...(init.headers ?? {})
    },
    body: method === 'GET' ? undefined : (init.body ?? '{"model":"m"}'),
    signal: init.signal,
    redirect: 'manual'
  })
}

const settle = (ms = 80): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type Report = { id: string; outcome: Outcome }
/** 一个跑起来的中转，连同它的假上游和记下来的东西。 */
type Harness = { port: number; seen: Seen[]; /** 假上游的端口。 */
  seenPort: number; entries: ProxyLogEntry[]; switches: SwitchEvent[]; reports: Report[] }

async function withProxy(respond: Responder, run: (h: Harness) => Promise<void>, overrides: Partial<ProxyOptions> = {}): Promise<void> {
  const fake = await fakeUpstream(respond)
  const entries: ProxyLogEntry[] = []
  const switches: SwitchEvent[] = []
  const reports: Report[] = []
  const proxy = await startProxy({
    port: 0,
    localToken: async () => TOKEN,
    pick: async () => CANDIDATES,
    report: (id, outcome) => {
      reports.push({ id, outcome })
      return { moveOn: outcome.kind === 'rate' || outcome.kind === 'quota' || outcome.kind === 'fault', changed: false }
    },
    onDone: (entry) => entries.push(entry),
    onSwitch: (event) => switches.push(event),
    send: (options, onResponse) => request({ ...options, host: '127.0.0.1', port: fake.port }, onResponse),
    ...overrides
  })
  try {
    HANGING.length = 0
    await run({ port: (proxy.address() as { port: number }).port, seen: fake.seen, seenPort: fake.port, entries, switches, reports })
  } finally {
    for (const res of HANGING) res.destroy()
    await closeServer(proxy)
    await closeServer(fake.server)
  }
}

const kinds = (h: Harness): string[] => h.reports.map((report) => `${report.id}:${report.outcome.kind}`)
/** 每个请求记录的样子：状态码、用的号、试了几个号。 */
const logLines = (h: Harness): (string | number | null)[][] => h.entries.map((entry) => [entry.status, entry.account, entry.attempts])

test('口令不对回 401，请求不会转到上游', async () => {
  await withProxy(echoUpstream, async (h) => {
    const res = await call(h.port, { token: 'wrong' })
    assert.equal(res.status, 401)
    assert.equal(h.seen.length, 0)
    await settle()
    assert.deepEqual(logLines(h), [[401, null, 0]])
  })
})

test('名单外的路径带着口令也不转', async () => {
  // fetch 发请求前会把 .. 抹平，所以 .. 的情况直接试判断函数。
  for (const path of ['/api/anthropic/../paas/v4/x', '/api/anthropic/./v1', '/api/anthropic/v1/..']) assert.equal(isAllowed(path), false, path)
  for (const path of ['/_x', '/api/other', '/', '/api/anthropic', '/api', '/api/monitor/usage/quota/limitx']) assert.equal(isAllowed(path), false, path)
  await withProxy(echoUpstream, async (h) => {
    for (const path of ['/_x', '/api/other', '/', '/api/anthropic']) {
      const res = await call(h.port, { path })
      assert.equal(res.status, 404, path)
    }
    assert.equal(h.seen.length, 0)
    await settle()
    assert.deepEqual(logLines(h), [[404, null, 0], [404, null, 0], [404, null, 0], [404, null, 0]])
  })
})

test('名单里的路径都转，用的都是排在最前面的那个号的 key', async () => {
  await withProxy(echoUpstream, async (h) => {
    const readOnly = (path: string): boolean => path.includes('quota') || path.includes('customer')
    for (const path of [
      MESSAGES,
      '/api/anthropic/v1/messages/count_tokens',
      '/api/paas/v4/chat/completions',
      '/api/mcp/web_reader/mcp',
      '/api/monitor/usage/quota/limit?type=2',
      '/api/biz/customer-package-reset/list?targetType=TEAM'
    ]) {
      const res = await call(h.port, { path, method: readOnly(path) ? 'GET' : 'POST' })
      assert.equal(res.status, 200, path)
      assert.deepEqual(await res.json(), { key: KEYS.a }, path)
    }
    assert.equal(h.seen.length, 6)
  })
})

test('用排在最前面的号转出去，请求头和请求体原样带到，上游的回答原样回来', async () => {
  await withProxy(echoUpstream, async (h) => {
    const res = await call(h.port, { headers: { 'anthropic-beta': 'claude-code-20250219', 'x-api-key': 'client-own-key' } })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('x-upstream'), 'yes')
    assert.deepEqual(await res.json(), { key: KEYS.a })
    assert.equal(h.seen.length, 1)
    const seen = h.seen[0]
    assert.ok(seen)
    assert.equal(seen.headers.authorization, `Bearer ${KEYS.a}`)
    assert.equal(seen.headers['anthropic-version'], '2023-06-01')
    assert.equal(seen.headers['anthropic-beta'], 'claude-code-20250219')
    assert.equal(seen.body, '{"model":"m"}')
    assert.equal(seen.headers['content-length'], '13')
    // 客户端的口令和它自己带的 x-api-key 不往外漏。客户端发的 host 也不带，host 是发往上游时按上游的地址重新写的。
    assert.equal(JSON.stringify(seen.headers).includes(TOKEN), false)
    assert.equal('x-api-key' in seen.headers, false)
    assert.equal(seen.headers.host, `127.0.0.1:${h.seenPort}`)
    await settle()
    assert.deepEqual(logLines(h), [[200, '账号 1', 1]])
    assert.equal(h.entries[0]?.path, '/api/anthropic/v1/messages')
    assert.deepEqual(kinds(h), ['a:ok'])
    assert.deepEqual(h.switches, [])
  })
})

test('不常见的状态码和跳转也原样回，不当成出错', async () => {
  const redirect: Responder = (res) => {
    res.writeHead(302, { location: '/somewhere', 'x-upstream': 'yes' })
    res.end()
  }
  await withProxy(redirect, async (h) => {
    const res = await call(h.port)
    assert.equal(res.status, 302)
    assert.equal(res.headers.get('location'), '/somewhere')
    assert.equal(h.seen.length, 1)
    assert.deepEqual(kinds(h), ['a:ok'])
    await settle()
    assert.deepEqual(logLines(h), [[302, '账号 1', 1]])
  })
})

test('429 1302 是限速：这个请求换下一个号，换号记一笔', async () => {
  await withProxy(byKey({ [KEYS.a]: failUpstreamWith(429, '1302') }), async (h) => {
    const res = await call(h.port)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { key: KEYS.b })
    assert.deepEqual(h.seen.map((item) => item.headers.authorization), [`Bearer ${KEYS.a}`, `Bearer ${KEYS.b}`])
    assert.deepEqual(kinds(h), ['a:rate', 'b:ok'])
    assert.equal(h.switches.length, 1)
    const event = h.switches[0]
    assert.ok(event)
    assert.equal(typeof event.at, 'number')
    assert.deepEqual([event.from, event.to, event.reason, event.kind, event.path], ['账号 1', '账号 2', '触发限速（HTTP 429 1302）', 'rate', '/api/anthropic/v1/messages'])
    await settle()
    assert.deepEqual(logLines(h), [[200, '账号 2', 2]])
  })
})

test('429 1308 是额度用完；没见过的 429 当限速；5xx 也换号', async () => {
  await withProxy(byKey({ [KEYS.a]: failUpstreamWith(429, '1308'), [KEYS.b]: failUpstreamWith(429, '1305'), [KEYS.c]: failUpstreamWith(503, '500') }), async (h) => {
    const res = await call(h.port)
    assert.equal(res.status, 503)
    assert.equal(await res.text(), errorBody('500'))
    assert.deepEqual(kinds(h), ['a:quota', 'b:rate', 'c:fault'])
    assert.deepEqual(h.switches.map((event) => [event.from, event.to, event.kind, event.reason]), [
      ['账号 1', '账号 2', 'quota', '额度已用完（HTTP 429 1308）'],
      ['账号 2', '账号 3', 'rate', '触发限速（HTTP 429 1305）']
    ])
  })
})

test('5xx 的返回体里没有数字错误码时，换号原因带上上游的原话；原话里带着 key 就换掉', async () => {
  const say: Responder = (res, key) => {
    res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: `内部错误，收到的是 ${key}`, data: {} } }))
  }
  await withProxy(byKey({ [KEYS.a]: say }), async (h) => {
    const res = await call(h.port, { path: '/api/mcp/web_search_prime/mcp' })
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { key: KEYS.b })
    assert.deepEqual(kinds(h), ['a:fault', 'b:ok'])
    assert.deepEqual(h.reports[0]?.outcome, { kind: 'fault', detail: 'HTTP 500', said: '内部错误，收到的是 <key>' })
    assert.equal(h.switches[0]?.reason, '请求异常（HTTP 500）：内部错误，收到的是 <key>')
  })
  // 有数字错误码的还是只写代码。
  await withProxy(byKey({ [KEYS.a]: failUpstreamWith(503, '500') }), async (h) => {
    assert.equal((await call(h.port)).status, 200)
    assert.equal(h.switches[0]?.reason, '请求异常（HTTP 503 500）')
  })
})

test('400 这类请求本身的错不换号，报错原样交给客户端', async () => {
  await withProxy(byKey({ [KEYS.a]: failUpstreamWith(400, '1211') }), async (h) => {
    const res = await call(h.port)
    assert.equal(res.status, 400)
    assert.equal(await res.text(), errorBody('1211'))
    assert.equal(h.seen.length, 1)
    assert.deepEqual(kinds(h), ['a:bad'])
    assert.deepEqual(h.switches, [])
    await settle()
    // 报错是智谱回的，这个请求确实用上了账号 1。
    assert.deepEqual(logLines(h), [[400, '账号 1', 1]])
  })
})

test('全失败时把最后的报错原样交给客户端', async () => {
  await withProxy(byKey({ [KEYS.a]: failUpstreamWith(429, '1308'), [KEYS.b]: failUpstreamWith(401, '1000'), [KEYS.c]: failUpstreamWith(503, '500') }), async (h) => {
    const res = await call(h.port)
    assert.equal(res.status, 503)
    assert.equal(res.headers.get('content-type'), 'application/json')
    assert.equal(await res.text(), errorBody('500'))
    assert.equal(h.seen.length, 3)
    assert.equal(h.switches.length, 2)
    await settle()
    assert.deepEqual(logLines(h), [[503, '账号 3', 3]])
  })
})

test('上游连不上：每个号都试一遍，最后回 502 和原因', async () => {
  const dead = await fakeUpstream(echoUpstream)
  const deadPort = dead.port
  await closeServer(dead.server)
  await withProxy(
    echoUpstream,
    async (h) => {
      const res = await call(h.port)
      assert.equal(res.status, 502)
      const body = (await res.json()) as { error: { message: string } }
      assert.equal(body.error.message, '已尝试所有可用账号，均未成功。最后一次：无法连接智谱：connect ECONNREFUSED 127.0.0.1:' + deadPort)
      assert.deepEqual(kinds(h), ['a:fault', 'b:fault', 'c:fault'])
      await settle()
      assert.deepEqual(logLines(h), [[502, null, 3]])
    },
    { send: (options, onResponse) => request({ ...options, host: '127.0.0.1', port: deadPort }, onResponse) }
  )
})

test('一个能用的号都没有时回 503，不去连上游', async () => {
  await withProxy(
    echoUpstream,
    async (h) => {
      const res = await call(h.port)
      assert.equal(res.status, 503)
      assert.match(((await res.json()) as { error: { message: string } }).error.message, /没有可用账号/)
      assert.equal(h.seen.length, 0)
      await settle()
      assert.deepEqual(logLines(h), [[503, null, 0]])
    },
    { pick: async () => [{ id: 'x', name: '没有 key 的号', key: '' }] }
  )
})

test('选号的说不换，就不换，报错原样交给客户端', async () => {
  await withProxy(
    byKey({ [KEYS.a]: failUpstreamWith(503, '500') }),
    async (h) => {
      const res = await call(h.port)
      assert.equal(res.status, 503)
      assert.equal(h.seen.length, 1)
      assert.deepEqual(h.switches, [])
      await settle()
      assert.deepEqual(logLines(h), [[503, '账号 1', 1]])
    },
    { report: () => ({ moveOn: false, changed: false }) }
  )
})

test('流式回答：响应头到了、数据还没来就断了，换下一个号，客户端完整收到第二个号的回答', async () => {
  const beforeData: Responder = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    setTimeout(() => res.destroy(), 30)
  }
  const stream: Responder = (res, key) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    let n = 0
    const tick = (): void => {
      n += 1
      if (n < 4) {
        res.write(`event: ${n}\n\n`)
        setTimeout(tick, 20)
      } else res.end(`done ${key}\n\n`)
    }
    tick()
  }
  await withProxy(byKey({ [KEYS.a]: beforeData, [KEYS.b]: stream }), async (h) => {
    const res = await call(h.port)
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('content-type'), 'text/event-stream')
    assert.equal(await res.text(), 'event: 1\n\nevent: 2\n\nevent: 3\n\ndone key-of-b\n\n')
    assert.equal(h.seen.length, 2)
    assert.deepEqual(kinds(h), ['a:fault', 'b:ok'])
    assert.equal(h.switches[0]?.reason, '请求异常（智谱在开始响应后中断了连接）')
    await settle(120)
    assert.deepEqual(logLines(h), [[200, '账号 2', 2]])
  })
})

test('流式回答：数据开始回以后上游断了，不换号，中转掐断客户端的连接', async () => {
  const cutHalfway: Responder = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('event: message_start\n\n')
    setTimeout(() => res.destroy(), 50)
  }
  await withProxy(cutHalfway, async (h) => {
    // 不掐断的话客户端会一直挂着，所以加个 3 秒的限，挂着也算失败。
    const outcome = await Promise.race([
      call(h.port)
        .then((res) => res.text())
        .then(
          () => '回完了',
          () => '被掐断了'
        ),
      new Promise((resolve) => setTimeout(() => resolve('一直挂着'), 3000))
    ])
    assert.equal(outcome, '被掐断了')
    assert.equal(h.seen.length, 1)
    assert.deepEqual(h.switches, [])
    await settle(120)
    assert.deepEqual(logLines(h), [[200, '账号 1', 1]])
  })
})

test('响应头等太久算超时，换下一个号', async () => {
  await withProxy(byKey({ [KEYS.a]: hang }), async (h) => {
    const res = await call(h.port)
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { key: KEYS.b })
    assert.deepEqual(kinds(h), ['a:fault', 'b:ok'])
    assert.equal(h.switches[0]?.reason, '请求异常（等待智谱响应超过 0 秒）')
  }, { headersTimeoutMs: 200 })
})

test('MCP 接口不等第一块数据：响应头一到就交给客户端', async () => {
  const slowBody: Responder = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    setTimeout(() => res.end('late'), 300)
  }
  await withProxy(slowBody, async (h) => {
    const started = Date.now()
    const res = await call(h.port, { path: '/api/mcp/web_reader/mcp', body: '{"jsonrpc":"2.0"}' })
    const waited = Date.now() - started
    assert.equal(res.status, 200)
    assert.ok(waited < 200, `响应头等了 ${waited} 毫秒`)
    assert.equal(await res.text(), 'late')
    assert.equal(h.seen.length, 1)
    assert.deepEqual(kinds(h), ['a:ok'])
  }, { firstChunkTimeoutMs: 5000 })
})

test('模型接口的第一块数据等得太久，也照样交给客户端', async () => {
  const slowStart: Responder = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    setTimeout(() => res.end('slow start'), 250)
  }
  await withProxy(slowStart, async (h) => {
    const started = Date.now()
    const res = await call(h.port)
    assert.ok(Date.now() - started < 200, '应该没等到数据就交给客户端了')
    assert.equal(res.status, 200)
    assert.equal(await res.text(), 'slow start')
    assert.equal(h.seen.length, 1)
    assert.deepEqual(kinds(h), ['a:ok'])
  }, { firstChunkTimeoutMs: 100 })
})

test('模型接口要等第一块数据到了才把响应头交给客户端', async () => {
  const slowStart: Responder = (res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.flushHeaders()
    setTimeout(() => res.write('first'), 250)
    setTimeout(() => res.end(' then rest'), 400)
  }
  await withProxy(slowStart, async (h) => {
    const started = Date.now()
    const res = await call(h.port)
    const waited = Date.now() - started
    assert.ok(waited >= 200, `响应头只等了 ${waited} 毫秒`)
    assert.equal(await res.text(), 'first then rest')
  }, { firstChunkTimeoutMs: 5000 })
})

test('换号重发时请求体一字不差，每个号收到的都一样', async () => {
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'x'.repeat(300000) }] })
  await withProxy(byKey({ [KEYS.a]: failUpstreamWith(429, '1302'), [KEYS.b]: failUpstreamWith(503, '500') }), async (h) => {
    const res = await call(h.port, { body })
    assert.deepEqual(await res.json(), { key: KEYS.c })
    assert.equal(h.seen.length, 3)
    for (const seen of h.seen) {
      assert.equal(seen.body, body)
      assert.equal(seen.headers['content-length'], String(Buffer.byteLength(body)))
    }
  })
})

test('客户端先断开：正在进行的上游请求跟着停，记一笔“没回”', async () => {
  await withProxy(hang, async (h) => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 50)
    await call(h.port, { signal: controller.signal }).catch(() => null)
    await settle()
    assert.equal(h.seen.length, 1)
    assert.equal(h.seen[0]?.closed, true)
    assert.deepEqual(logLines(h), [[0, null, 1]])
  })
})

test('错误返回体是压缩过的，也认得出错误码', async () => {
  const compressed: Responder = (res) => {
    res.writeHead(429, { 'content-type': 'application/json', 'content-encoding': 'gzip' })
    res.end(gzipSync(errorBody('1308')))
  }
  await withProxy(byKey({ [KEYS.a]: compressed }), async (h) => {
    const res = await call(h.port)
    assert.deepEqual(await res.json(), { key: KEYS.b })
    assert.deepEqual(kinds(h), ['a:quota', 'b:ok'])
    assert.equal(h.switches[0]?.reason, '额度已用完（HTTP 429 1308）')
  })
})

test('服务器已经在听的时候出错，不会把后台程序带崩', async () => {
  const errors: Error[] = []
  const proxy = await startProxy({
    port: 0,
    localToken: async () => TOKEN,
    pick: async () => [],
    report: () => ({ moveOn: false, changed: false }),
    onError: (error) => errors.push(error)
  })
  try {
    proxy.emit('error', new Error('测试用的运行期错误'))
    assert.deepEqual(errors.map((error) => error.message), ['测试用的运行期错误'])
  } finally {
    await closeServer(proxy)
  }
})
