// 在真的智谱上试一次中转换号。会花一点额度，发之前先想清楚。
//
//   node --no-warnings scripts/verify-switch-live.mjs           发 1 个流式请求、10 个同时发的小请求，等 75 秒再发 1 个
//   node --no-warnings scripts/verify-switch-live.mjs --count 14 同时发 14 个（10 个没被限速就多试几个）
//   node --no-warnings scripts/verify-switch-live.mjs --no-stream 只发同时的那一批
//
// 前提：插件已经加载进 Orca（orca plugin dev load .），列表里有够线的号。
// 它不改任何配置，不打印密钥和组织、项目 ID。
// 2026-12-29 第一次跑的结果：10 个里 1 个被限速（429 1302），中转换到下一个号重发成功，客户端 10 个都是 200。
import { execFileSync } from 'node:child_process'

const PLUGIN = 'local.glm-quota-switch'
const MODEL = 'glm-5.4'
const exe = process.env.ORCA_CLI_COMMAND || 'orca'

const args = process.argv.slice(2)
const count = Number(args[args.indexOf('--count') + 1]) || 10
const withStream = !args.includes('--no-stream')
if (!Number.isInteger(count) || count < 1 || count > 30) {
  console.log('--count 要是 1 到 30 之间的整数')
  process.exit(1)
}

/** 像面板那样问后台程序一件事。 */
function ask(name) {
  const out = execFileSync(exe, ['plugin', 'dev', 'request', PLUGIN, name, '--json'], { encoding: 'utf8', shell: true, timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] })
  return JSON.parse(out).result.result
}

// 账号名字默认用 CC Switch 里的，里面带手机号。打印以前把 7 位以上的数字串换掉。
const rawLog = console.log.bind(console)
console.log = (...parts) => rawLog(...parts.map((part) => (typeof part === 'string' ? part.replace(/\d{7,}/g, '<数字串>') : part)))

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const time = (ms) => new Date(ms).toLocaleTimeString('zh-CN', { hour12: false })
const tinyBody = JSON.stringify({ model: MODEL, max_tokens: 16, stream: true, messages: [{ role: 'user', content: '只回复：好' }] })

const brief = (state) =>
  state.accounts.map((account) => `${account.name}${account.inUse ? '(在用)' : ''}${account.next ? '(下一个用)' : ''}${account.skipped ? `(不选：${account.skipped.kind})` : ''}`).join('，')

const { port, listening, error } = ask('proxy.info')
if (!listening) {
  console.log(`中转没在听：${error ?? '原因未知'}`)
  process.exit(1)
}
const { token } = ask('proxy.token')
const url = `http://127.0.0.1:${port}/api/anthropic/v1/messages`
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' }

const before = ask('state.get')
const usable = before.accounts.filter((account) => account.next || (!account.skipped && account.hasKey))
if (usable.length < 2) {
  console.log(`列表里够线的号不到两个，换不了号：${brief(before)}`)
  process.exit(1)
}
console.log(`开始前 ${time(Date.now())}：${brief(before)}`)
console.log(`这次要发：${withStream ? '1 个流式请求，' : ''}${count} 个同时发的小请求，过 75 秒再发 1 个。`)
for (const account of before.accounts) console.log(`  ${account.name}：5 小时已用 ${account.quota?.fiveHour?.used ?? '?'}，每周已用 ${account.quota?.week?.used ?? '?'}`)

const printLog = (entries) => {
  for (const entry of entries) console.log(`    ${entry.status} ${entry.path}，用的 ${entry.account ?? '没有号'}，试了 ${entry.attempts} 个号，${entry.ms} 毫秒`)
}
const printSwitches = (events) => {
  const counted = new Map()
  for (const event of events) {
    const key = `${time(event.at)} ${event.from} → ${event.to}，${event.reason}`
    counted.set(key, (counted.get(key) ?? 0) + 1)
  }
  for (const [key, times] of counted) console.log(`    ${key}${times > 1 ? `（${times} 次）` : ''}`)
}

let state = before
if (withStream) {
  console.log('\n一、流式请求')
  const logBefore = state.log.length
  const body = JSON.stringify({ model: MODEL, max_tokens: 3000, stream: true, messages: [{ role: 'user', content: '从 1 数到 80，每个数字单独一行，只输出数字，不要别的话。' }] })
  const started = Date.now()
  const res = await fetch(url, { method: 'POST', headers: { ...headers, accept: 'text/event-stream' }, body })
  const headerAt = Date.now() - started
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  let raw = ''
  let chunks = 0
  let firstAt = null
  let lastAt = null
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    raw += decoder.decode(value, { stream: true })
    chunks += 1
    const now = Date.now() - started
    if (firstAt === null) firstAt = now
    lastAt = now
  }
  // 按 SSE 的块解析，每块是 event: … 换行 data: …
  const events = raw
    .split('\n\n')
    .map((block) => block.trim())
    .filter(Boolean)
    .map((block) => {
      const name = /^event:\s*(\S+)/.exec(block)?.[1] ?? '?'
      const data = block.split('\n').find((line) => line.startsWith('data:'))?.slice(5).trim() ?? ''
      try {
        return { name, json: JSON.parse(data) }
      } catch {
        return { name, json: null }
      }
    })
  const deltas = events.filter((event) => event.json?.type === 'content_block_delta').map((event) => event.json.delta)
  const text = deltas.filter((delta) => delta?.type === 'text_delta').map((delta) => delta.text).join('')
  const stop = events.find((event) => event.json?.type === 'message_delta')?.json.delta?.stop_reason
  console.log(`  HTTP ${res.status}，${res.headers.get('content-type')}。响应头第 ${headerAt} 毫秒到，第一块数据第 ${firstAt} 毫秒，最后一块第 ${lastAt} 毫秒，一共 ${chunks} 块`)
  console.log(`  最后一个事件 ${events.at(-1)?.name}，stop_reason ${stop}，回答里 ${text.split('\n').filter(Boolean).length} 行`)
  await sleep(600)
  state = ask('state.get')
  printLog(state.log.slice(logBefore))
}

console.log(`\n${withStream ? '二' : '一'}、同时发 ${count} 个很小的请求`)
const logBefore = state.log.length
const switchesBefore = state.switches.length
const burstStarted = Date.now()
const results = await Promise.all(
  Array.from({ length: count }, async (_, index) => {
    const at = Date.now()
    try {
      const res = await fetch(url, { method: 'POST', headers, body: tinyBody })
      const body = await res.text()
      return { index, status: res.status, ms: Date.now() - at, ok: res.status === 200 && body.includes('event: message_stop') }
    } catch (error) {
      return { index, status: 0, ms: Date.now() - at, ok: false, error: String(error.message).slice(0, 80) }
    }
  })
)
const good = results.filter((item) => item.ok).length
console.log(`  客户端收到 ${good}/${count} 个正常回答，一共用了 ${Date.now() - burstStarted} 毫秒。没成功的：${results.filter((item) => !item.ok).map((item) => `第 ${item.index + 1} 个 HTTP ${item.status}${item.error ? ` ${item.error}` : ''}`).join('；') || '无'}`)
await sleep(1000)
state = ask('state.get')
printLog(state.log.slice(logBefore))
const switched = state.log.slice(logBefore).filter((entry) => entry.attempts > 1).length
console.log(`  其中换了号的有 ${switched} 个。换号记录新增 ${state.switches.length - switchesBefore} 条：`)
printSwitches(state.switches.slice(switchesBefore))
console.log(`  发完以后：${brief(state)}`)

console.log('\n三、等 75 秒再发一个')
await sleep(75000)
const oneBefore = state.log.length
const one = await fetch(url, { method: 'POST', headers, body: tinyBody })
await one.text()
await sleep(800)
state = ask('state.get')
printLog(state.log.slice(oneBefore))
console.log(`  现在：${brief(state)}`)

console.log('\n四、额度（智谱记账有延迟，刚发完多半还看不出来）')
for (const account of state.accounts) {
  const old = before.accounts.find((item) => item.id === account.id)
  console.log(`  ${account.name}：5 小时已用 ${old?.quota?.fiveHour?.used ?? '?'} → ${account.quota?.fiveHour?.used ?? '?'}，每周已用 ${old?.quota?.week?.used ?? '?'} → ${account.quota?.week?.used ?? '?'}`)
}
