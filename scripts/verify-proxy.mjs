// 用真实的小请求验证中转：查一次额度，经过中转发几个请求，再查一次额度对比。
// 会花当前账号的额度，2026-12-28 量到很小的请求一次也要十几积分。不改任何配置文件，不打印任何密钥。
//
//   node --no-warnings scripts/verify-proxy.mjs               发 5 个小请求
//   node --no-warnings scripts/verify-proxy.mjs 流式           只发名字带“流式”的；前面加 ^ 表示跳过这些。不写就 5 个都发
//   node --no-warnings scripts/verify-proxy.mjs --cost 不带    同样的请求体换请求头各发一个，比扣费；后面可以加筛选
//   node --no-warnings scripts/verify-proxy.mjs --quota-settled  只查额度，等记账稳定了再报
//   node --no-warnings scripts/verify-proxy.mjs --burst 16     同时发 16 个很小的请求，看并发到多高被拒
//
// 前提：插件已经用 orca plugin dev load 加载，中转在 127.0.0.1:15730。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const BASE = 'http://127.0.0.1:15730'
// 配置里写的是 glm-5.4[1m]。[1m] 是 Claude Code 自己的标记，智谱只认去掉它的名字。
const MODEL = 'glm-5.4'
const [first, second] = process.argv.slice(2)
const mode = first?.startsWith('--') ? first : undefined
// 以 -- 开头的是模式，否则是筛选：只发名字带这个字样的请求，前面加 ^ 表示跳过这些。
const filter = mode ? second : first
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/** 请后台程序回答一个请求，和面板的 plugin.request 一样。 */
function devRequest(name) {
  const out = execFileSync('orca', ['plugin', 'dev', 'request', 'local.glm-quota-switch', name, '--json'], {
    encoding: 'utf8',
    shell: true,
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  return JSON.parse(out).result.result
}

const settings = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'))
const key = String(settings.env.ANTHROPIC_AUTH_TOKEN).trim()
const token = devRequest('proxy.token').token
console.log(`本地口令 ${token.length} 位，key ${key.length} 位`)

// 团队组织 ID 和项目 ID：只读 CC Switch 的数据库，按 key 找到对应的供应商。
let org = '', project = ''
{
  const db = new DatabaseSync(join(homedir(), '.cc-switch', 'cc-switch.db'), { readOnly: true })
  const rows = db.prepare("SELECT settings_config, meta FROM providers WHERE app_type = 'claude'").all()
  db.close()
  for (const row of rows) {
    let config, meta
    try {
      config = JSON.parse(row.settings_config)
      meta = JSON.parse(row.meta)
    } catch {
      continue
    }
    if (String(config?.env?.ANTHROPIC_AUTH_TOKEN ?? '').trim() === key) {
      org = String(meta?.usage_script?.teamOrganizationId ?? '')
      project = String(meta?.usage_script?.teamProjectId ?? '')
      break
    }
  }
}

async function quota() {
  const res = await fetch('https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2', {
    headers: { authorization: key, 'bigmodel-organization': org, 'bigmodel-project': project },
    signal: AbortSignal.timeout(15000)
  })
  const json = await res.json()
  if (!json.success) throw new Error(`额度接口失败：HTTP ${res.status} code ${json.code} ${json.msg}`)
  const limits = {}
  for (const limit of json.data.limits) {
    if (limit.unit === 3) limits.fiveHour = limit
    else if (limit.unit === 6) limits.week = limit
  }
  const line = (limit) =>
    `总量 ${limit.usage}，已用 ${limit.currentValue}，剩 ${limit.remaining}（${limit.percentage}%）` +
    (limit.nextResetTime ? `，重置于 ${new Date(limit.nextResetTime).toLocaleString('zh-CN', { hour12: false })}` : '，还没开始计时')
  return {
    five: Number(limits.fiveHour.currentValue),
    week: Number(limits.week.currentValue),
    text: `5 小时额度：${line(limits.fiveHour)}\n周额度：${line(limits.week)}`
  }
}

const used = (q) => `${q.five}/${q.week}`

/** 记账有延迟，而且会分几次到账。等到连续 20 秒读数不变再返回，最多等 100 秒。 */
async function settledQuota(label) {
  let same = 0
  let last = await quota()
  for (let i = 0; i < 20 && same < 4; i += 1) {
    await sleep(5000)
    const now = await quota()
    if (now.five === last.five && now.week === last.week) same += 1
    else {
      console.log(`  （${label}：记账还在变，${used(last)} → ${used(now)}）`)
      same = 0
    }
    last = now
  }
  return last
}

if (mode === '--quota-only' || mode === '--quota-settled') {
  console.log((mode === '--quota-settled' ? await settledQuota('现在') : await quota()).text)
  process.exit(0)
}

// 并发测试：同时发一批很小的流式请求，看智谱在并发多高时开始拒绝、拒绝时返回什么。小请求几乎不花额度。
if (mode === '--burst') {
  const count = Number(filter ?? 8)
  const body = { model: MODEL, max_tokens: 16, stream: true, messages: [{ role: 'user', content: '只回复：好' }] }
  const started = performance.now()
  const answers = await Promise.all(
    Array.from({ length: count }, async () => {
      const res = await fetch(`${BASE}/api/anthropic/v1/messages`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(120000)
      })
      return { status: res.status, text: await res.text() }
    })
  )
  const byStatus = new Map()
  for (const answer of answers) byStatus.set(answer.status, (byStatus.get(answer.status) ?? 0) + 1)
  console.log(`同时发 ${count} 个：${[...byStatus].map(([status, n]) => `HTTP ${status} × ${n}`).join('，')}，一共 ${Math.round(performance.now() - started)}ms`)
  const seen = new Set()
  for (const answer of answers) {
    if (answer.status !== 200 && !seen.has(answer.text)) {
      seen.add(answer.text)
      console.log(`  HTTP ${answer.status} 的返回体：${answer.text.slice(0, 500)}`)
    }
  }
  process.exit(0)
}

/** 像 Claude Code 那样带上的请求头。 */
const claudeCodeHeaders = {
  'user-agent': 'claude-cli/2.1.358 (external, cli)',
  'x-app': 'cli',
  'anthropic-beta': 'claude-code-20250219'
}

async function post(body, headers = {}) {
  const started = performance.now()
  const res = await fetch(`${BASE}/api/anthropic/v1/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01', ...headers },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000)
  })
  const headersAt = performance.now()
  const text = await res.text()
  const ended = performance.now()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = { raw: text.slice(0, 300) }
  }
  return { res, text, json, headersMs: Math.round(headersAt - started), totalMs: Math.round(ended - started) }
}

// 对照实验：同样的请求体，换不同的请求头各发一个，等记账稳定了看各扣多少。
if (mode === '--cost') {
  const sets = [
    ['不带', {}],
    ['只带 user-agent', { 'user-agent': claudeCodeHeaders['user-agent'] }],
    ['只带 anthropic-beta', { 'anthropic-beta': claudeCodeHeaders['anthropic-beta'] }],
    ['只带 x-app', { 'x-app': claudeCodeHeaders['x-app'] }],
    ['三个都带', claudeCodeHeaders]
  ].filter(([name]) => !filter || (filter.startsWith('^') ? !name.includes(filter.slice(1)) : name.includes(filter)))
  const body = { model: MODEL, max_tokens: 600, messages: [{ role: 'user', content: '只回复两个字：收到' }] }
  // 先说要发什么，再花额度。
  console.log(`\n这次要发：${sets.map(([name]) => name).join('、')}`)
  for (const [name, headers] of sets) {
    const before = await settledQuota(name)
    const { res, json } = await post(body, headers)
    const after = await settledQuota(name)
    console.log(
      `【${name}】HTTP ${res.status}，输入 ${json.usage?.input_tokens} 输出 ${json.usage?.output_tokens}，` +
        `5 小时额度 +${after.five - before.five}，周额度 +${after.week - before.week}（现在 ${used(after)}）`
    )
  }
  process.exit(0)
}

const prompt = '只回复两个字：收到'
const tool = {
  name: 'get_weather',
  description: '查询指定城市的天气',
  input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
}
const askWeather = { role: 'user', content: '帮我查一下杭州的天气' }
const cases = [
  {
    name: '非流式（不带 Claude Code 的请求头）',
    headers: {},
    body: { model: MODEL, max_tokens: 600, messages: [{ role: 'user', content: prompt }] }
  },
  { name: '流式', headers: claudeCodeHeaders, body: { model: MODEL, max_tokens: 600, stream: true, messages: [{ role: 'user', content: prompt }] } },
  {
    name: '思考（非流式）',
    headers: claudeCodeHeaders,
    body: {
      model: MODEL,
      max_tokens: 2048,
      thinking: { type: 'enabled', budget_tokens: 1024 },
      messages: [{ role: 'user', content: '9.11 和 9.9 哪个大？只回答那个数。' }]
    }
  },
  { name: '工具调用', headers: claudeCodeHeaders, body: { model: MODEL, max_tokens: 1024, tools: [tool], messages: [askWeather] } }
]

function parseSse(text) {
  const events = []
  for (const block of text.split(/\r?\n\r?\n/)) {
    const event = block.match(/^event: (.*)$/m)?.[1]
    const data = block.match(/^data: (.*)$/m)?.[1]
    if (event || data) events.push({ event, data: data ? JSON.parse(data) : null })
  }
  return events
}

/** 把一次回答的要点摘出来，不看全文。 */
function describe(text, streamed) {
  let blocks, stopReason, usage
  if (streamed) {
    const events = parseSse(text)
    const of = (type) => events.filter((e) => e.event === 'content_block_delta' && e.data.delta.type === type)
    blocks = events.filter((e) => e.event === 'content_block_start').map((e) => e.data.content_block.type)
    stopReason = events.find((e) => e.event === 'message_delta')?.data.delta?.stop_reason
    usage = { ...events.find((e) => e.event === 'message_start')?.data.message?.usage, ...events.find((e) => e.event === 'message_delta')?.data.usage }
    return {
      stop_reason: stopReason,
      blocks,
      text: of('text_delta').map((e) => e.data.delta.text).join('').slice(0, 80),
      thinkingChars: of('thinking_delta').map((e) => e.data.delta.thinking).join('').length,
      signatureChars: of('signature_delta')[0]?.data.delta.signature.length ?? 0,
      toolInput: of('input_json_delta').map((e) => e.data.delta.partial_json).join('').slice(0, 120),
      usage,
      events: [...new Set(events.map((e) => e.event))],
      eventCount: events.length
    }
  }
  const json = JSON.parse(text)
  const content = json.content ?? []
  const thinking = content.find((block) => block.type === 'thinking')
  return {
    model: json.model,
    stop_reason: json.stop_reason,
    blocks: content.map((block) => block.type),
    text: (content.find((block) => block.type === 'text')?.text ?? '').slice(0, 80),
    thinkingChars: thinking?.thinking.length ?? 0,
    signatureChars: thinking?.signature?.length ?? 0,
    toolInput: JSON.stringify(content.find((block) => block.type === 'tool_use')?.input ?? null),
    usage: json.usage
  }
}

async function send(item) {
  const { res, text, json, headersMs, totalMs } = await post(item.body, item.headers)
  console.log(`\n【${item.name}】HTTP ${res.status}，响应头 ${headersMs}ms，全部 ${totalMs}ms`)
  console.log(`  响应头：${res.headers.get('content-type')}；request-id ${res.headers.get('request-id') ?? '无'}`)
  if (res.status !== 200) console.log('  返回体：', JSON.stringify(json).slice(0, 400))
  else console.log('  ', JSON.stringify(describe(text, item.body.stream === true)))
  return { status: res.status, json }
}

console.log('\n=== 发请求前的额度')
const before = await settledQuota('发之前')
console.log(before.text)

const answers = {}
const picked = cases.filter((item) => !filter || (filter.startsWith('^') ? !item.name.includes(filter.slice(1)) : item.name.includes(filter)))
// 先说要发什么，再花额度。
console.log(`\n这次要发：${picked.map((item) => item.name).join('、')}${picked.some((item) => item.name === '工具调用') ? '、工具结果回填' : ''}`)
for (const item of picked) answers[item.name] = await send(item)

// 把上一轮的工具调用和编好的工具结果带回去，看模型能不能接着答。
const toolCall = answers['工具调用']
const toolUse = toolCall?.json.content?.find((block) => block.type === 'tool_use')
if (toolUse) {
  await send({
    name: '工具结果回填',
    headers: claudeCodeHeaders,
    body: {
      model: MODEL,
      max_tokens: 1024,
      tools: [tool],
      messages: [askWeather, { role: 'assistant', content: toolCall.json.content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: '杭州：晴，12 摄氏度' }] }]
    }
  })
}

console.log('\n=== 发请求后的额度')
const after = await settledQuota('发之后')
console.log(after.text)
console.log(`这几轮一共：5 小时额度 +${after.five - before.five}，周额度 +${after.week - before.week}`)

console.log('\n=== 中转自己的记录')
for (const entry of devRequest('proxy.log').entries.slice(-8)) {
  console.log(`  ${new Date(entry.at).toLocaleTimeString('zh-CN', { hour12: false })} ${entry.method} ${entry.path} → ${entry.status} ${entry.ms}ms`)
}
