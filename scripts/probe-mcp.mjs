// 复现 2026-12-30 接管后联网搜索 MCP 接口的两次 500。只用不计额度的请求：握手（initialize）、
// 通知（notifications/initialized）、列工具（tools/list），不调用工具。
// 四个账号的 key 从 CC Switch 的库里只读出来，只放在请求头里；本地口令从插件取。都不打印。
// 用法：node --no-warnings probe-mcp.mjs
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SERVER = 'web_search_prime'
const DIRECT = `https://open.bigmodel.cn/api/mcp/${SERVER}/mcp`
const PROXY = `http://127.0.0.1:15730/api/mcp/${SERVER}/mcp`
const CLIENT = { name: 'claude-code', version: '2.1.358' }
const secrets = []

const sh = (command) => {
  const result = spawnSync(command, { encoding: 'utf8', shell: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] })
  return { status: result.status, out: result.stdout ?? '' }
}
/** 插件里账号的存储顺序，用来给账号起名（账号 1、账号 2……），不看名字。 */
const order = (() => {
  const result = sh('orca plugin dev request local.glm-quota-switch state.get --json')
  try {
    const box = JSON.parse(result.out)
    const one = box.result
    const state = one && 'result' in one ? one.result : one
    return state.accounts.map((account, index) => ({ name: account.name, label: `账号${index + 1}`, rank: account.rank }))
  } catch {
    return []
  }
})()
const token = (() => {
  const result = sh('orca plugin dev request local.glm-quota-switch proxy.token --json')
  try {
    const box = JSON.parse(result.out)
    return String(box.result.result.token)
  } catch {
    return ''
  }
})()
if (token) secrets.push(token)

const accounts = (() => {
  const db = new DatabaseSync(join(homedir(), '.cc-switch', 'cc-switch.db'), { readOnly: true })
  try {
    const rows = db.prepare("SELECT name, settings_config FROM providers WHERE app_type = 'claude' ORDER BY sort_index").all()
    const out = []
    rows.forEach((row, index) => {
      let config
      try {
        config = JSON.parse(String(row.settings_config ?? '{}'))
      } catch {
        return
      }
      const key = String(config?.env?.ANTHROPIC_AUTH_TOKEN ?? '').trim()
      if (!key || !String(config?.env?.ANTHROPIC_BASE_URL ?? '').includes('bigmodel.cn')) return
      secrets.push(key)
      const known = order.find((item) => item.name === String(row.name))
      out.push({ key, label: known?.label ?? `CC Switch 里第 ${index + 1} 个`, rank: known?.rank ?? null })
    })
    return out
  } finally {
    db.close()
  }
})()
if (accounts.length === 0 || !token) {
  console.log(`没取到账号或口令（账号 ${accounts.length} 个，口令${token ? '有' : '没有'}），停`)
  process.exit(1)
}
console.log(`账号 ${accounts.length} 个；按插件里的使用顺序排：${accounts
  .slice()
  .sort((left, right) => (left.rank ?? 99) - (right.rank ?? 99))
  .map((account) => account.label)
  .join('、')}`)

const redact = (text) => {
  let out = String(text ?? '')
  for (const secret of secrets) out = out.split(secret).join('<密钥>')
  return out.replace(/[A-Za-z0-9._-]{24,}/g, '<长串>').replace(/\d{7,}/g, '<数字串>').replace(/\s+/g, ' ').slice(0, 170)
}

/** 发一个 MCP 请求。走中转时 Authorization 带本地口令，直连时带某个账号的 key。 */
async function call({ via, account = null, method, params = null, sessionId = null, protocol = null, id = 1, label }) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'user-agent': 'claude-cli/2.1.358 (external, cli)'
  }
  headers.authorization = `Bearer ${via === 'proxy' ? token : account.key}`
  if (sessionId) headers['mcp-session-id'] = sessionId
  if (protocol) headers['mcp-protocol-version'] = protocol
  const body = { jsonrpc: '2.0', method }
  if (id !== null) body.id = id
  if (params !== null) body.params = params
  const started = Date.now()
  let status = '连不上'
  let text = ''
  let sessionIdBack = null
  let contentType = ''
  try {
    const response = await fetch(via === 'proxy' ? PROXY : DIRECT, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) })
    status = response.status
    contentType = response.headers.get('content-type') ?? ''
    sessionIdBack = response.headers.get('mcp-session-id')
    text = await response.text()
  } catch (error) {
    text = `没拿到回应：${String(error?.cause?.code ?? error?.name ?? error).slice(0, 60)}`
  }
  let parsed = null
  try {
    parsed = contentType.includes('event-stream') ? JSON.parse((text.split('\n').find((line) => line.startsWith('data:')) ?? 'null').slice(5)) : JSON.parse(text)
  } catch {
    parsed = null
  }
  const result = parsed?.result ?? null
  const rpcError = parsed?.error ?? null
  const summary =
    status >= 400 || rpcError
      ? `返回体：${parsed ? JSON.stringify(rpcError ?? parsed) : text.trim() === '' ? '（空的）' : text}`
      : method === 'initialize'
        ? `服务端 ${result?.serverInfo?.name ?? '?'}，协议 ${result?.protocolVersion ?? '?'}`
        : method === 'tools/list'
          ? `工具：${(result?.tools ?? []).map((tool) => tool.name).join('、') || '没有'}`
          : '成功'
  console.log(`${label.padEnd(34)} ${account?.label ?? (via === 'proxy' ? '经中转' : '    ').padEnd(6)} ${method.padEnd(24)} ${String(status).padEnd(4)} ${String(Date.now() - started).padStart(5)} 毫秒  会话${sessionIdBack ? '回来了新的' : sessionId ? '带着原来的' : '没带'}  ${redact(summary)}`)
  return { status, sessionId: sessionIdBack, protocol: result?.protocolVersion ?? null, tools: result?.tools ?? [] }
}
const initialize = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: CLIENT }

// 一、每个账号各走一遍握手和列工具。
const sessions = []
for (const account of accounts) {
  const first = await call({ account, method: 'initialize', params: initialize, id: 0, label: '一、握手' })
  const sessionId = first.sessionId
  if (sessionId) await call({ account, method: 'notifications/initialized', params: null, id: null, sessionId, protocol: first.protocol ?? '2025-06-18', label: '一、通知已初始化' })
  const list = sessionId ? await call({ account, method: 'tools/list', sessionId, protocol: first.protocol ?? '2025-06-18', label: '一、列工具' }) : null
  sessions.push({ account, sessionId, protocol: first.protocol ?? '2025-06-18', tools: list?.tools ?? [] })
}

// 二、会话是哪个账号建的，换一个账号接着用行不行。
const [one, two] = accounts
if (sessions[0]?.sessionId && sessions[1]?.sessionId) {
  await call({ account: two, method: 'tools/list', sessionId: sessions[0].sessionId, protocol: sessions[0].protocol, label: '二、别的账号用它的会话' })
  await call({ account: one, method: 'tools/list', sessionId: sessions[1].sessionId, protocol: sessions[1].protocol, label: '二、别的账号用它的会话' })
}

// 三、同一个账号已经有会话了，再握手一次。
if (sessions[0]?.sessionId) {
  const again = await call({ account: one, method: 'initialize', params: initialize, id: 0, label: '三、有会话时再握手' })
  console.log(`   两次握手给的会话是不是同一个：${again.sessionId === sessions[0].sessionId ? '是' : '不是'}`)
}

// 四、带着认不出的会话号、或者不带会话号去列工具。
if (sessions[0]?.sessionId) {
  await call({ account: one, method: 'tools/list', sessionId: randomUUID(), protocol: sessions[0].protocol, label: '四、带认不出的会话号' })
  await call({ account: one, method: 'tools/list', protocol: sessions[0].protocol, label: '四、不带会话号' })
}

// 五、经过中转走一遍：中转按它自己的顺序选账号。
const viaProxy = await call({ via: 'proxy', method: 'initialize', params: initialize, id: 0, label: '五、经中转握手' })
if (viaProxy.sessionId) {
  await call({ via: 'proxy', method: 'notifications/initialized', params: null, id: null, sessionId: viaProxy.sessionId, protocol: viaProxy.protocol ?? '2025-06-18', label: '五、经中转通知已初始化' })
  await call({ via: 'proxy', method: 'tools/list', sessionId: viaProxy.sessionId, protocol: viaProxy.protocol ?? '2025-06-18', label: '五、经中转列工具' })
}

// 六、中转里因为这次探测新添的换号记录。
const after = sh('orca plugin dev request local.glm-quota-switch state.get --json')
try {
  const box = JSON.parse(after.out)
  const state = box.result.result
  const mine = state.switches.filter((event) => String(event.path ?? '').includes(`/api/mcp/${SERVER}/`))
  console.log(`六、中转里联网搜索接口的换号记录：${mine.length} 条`)
  const names = state.accounts.map((account) => account.name).filter(Boolean)
  for (const event of mine.slice(-6)) {
    let reason = String(event.reason ?? '')
    names.forEach((name, index) => (reason = reason.split(name).join(`账号${index + 1}`)))
    console.log(`   ${new Date(event.at).toISOString().slice(11, 19)} ${event.kind} ${redact(reason)}`)
  }
} catch {
  console.log('六、没读到中转的状态')
}
