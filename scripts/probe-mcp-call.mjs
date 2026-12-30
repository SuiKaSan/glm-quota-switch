// 复现 500 的第二步：真的各调一次联网搜索（会计额度）。每个账号直连调一次，再经过中转调一次。
// 四个账号的 key 从 CC Switch 的库里只读出来，只放在请求头里；本地口令从插件取。都不打印。
// 用法：node --no-warnings probe-mcp-call.mjs
import { spawnSync } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const SERVER = 'web_search_prime'
const DIRECT = `https://open.bigmodel.cn/api/mcp/${SERVER}/mcp`
const PROXY = `http://127.0.0.1:15730/api/mcp/${SERVER}/mcp`
const QUERY = '智谱 GLM'
const secrets = []

const sh = (command) => {
  const result = spawnSync(command, { encoding: 'utf8', shell: true, timeout: 60000, stdio: ['ignore', 'pipe', 'pipe'] })
  return result.stdout ?? ''
}
const unwrap = (text) => {
  try {
    const box = JSON.parse(text)
    const one = box.result
    return one && 'result' in one ? one.result : one
  } catch {
    return null
  }
}
const before = unwrap(sh('orca plugin dev request local.glm-quota-switch state.get --json'))
const token = String(unwrap(sh('orca plugin dev request local.glm-quota-switch proxy.token --json'))?.token ?? '')
if (token) secrets.push(token)
const names = (before?.accounts ?? []).map((account) => account.name).filter(Boolean)

const accounts = (() => {
  const db = new DatabaseSync(join(homedir(), '.cc-switch', 'cc-switch.db'), { readOnly: true })
  try {
    const out = []
    db.prepare("SELECT name, settings_config FROM providers WHERE app_type = 'claude' ORDER BY sort_index").all().forEach((row, index) => {
      let config
      try {
        config = JSON.parse(String(row.settings_config ?? '{}'))
      } catch {
        return
      }
      const key = String(config?.env?.ANTHROPIC_AUTH_TOKEN ?? '').trim()
      if (!key || !String(config?.env?.ANTHROPIC_BASE_URL ?? '').includes('bigmodel.cn')) return
      secrets.push(key)
      const known = (before?.accounts ?? []).find((account) => account.name === String(row.name))
      out.push({ key, label: known ? `账号${(before.accounts.indexOf(known) ?? 0) + 1}` : `CC Switch 里第 ${index + 1} 个` })
    })
    return out
  } finally {
    db.close()
  }
})()
if (accounts.length === 0 || !token) {
  console.log('没取到账号或口令，停')
  process.exit(1)
}
const redact = (text) => {
  let out = String(text ?? '')
  for (const secret of secrets) out = out.split(secret).join('<密钥>')
  names.forEach((name, index) => (out = out.split(name).join(`账号${index + 1}`)))
  return out.replace(/[A-Za-z0-9._-]{24,}/g, '<长串>').replace(/\d{7,}/g, '<数字串>').replace(/\s+/g, ' ').slice(0, 220)
}
const parse = async (response) => {
  const text = await response.text()
  const line = text.split('\n').find((item) => item.startsWith('data:'))
  try {
    return JSON.parse(line ? line.slice(5) : text)
  } catch {
    return { raw: text }
  }
}
const post = async (url, authorization, body, sessionId = null) => {
  const headers = { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${authorization}`, 'user-agent': 'claude-cli/2.1.358 (external, cli)' }
  if (sessionId) headers['mcp-session-id'] = sessionId
  const started = Date.now()
  try {
    const response = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) })
    return { status: response.status, ms: Date.now() - started, sessionId: response.headers.get('mcp-session-id'), answer: await parse(response) }
  } catch (error) {
    return { status: '连不上', ms: Date.now() - started, sessionId: null, answer: { raw: `没拿到回应：${String(error?.cause?.code ?? error?.name ?? error).slice(0, 60)}` } }
  }
}

async function search(label, url, authorization) {
  const first = await post(url, authorization, { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.358' } } })
  if (first.status !== 200) {
    console.log(`${label.padEnd(16)} 握手就没成：${first.status}，${redact(JSON.stringify(first.answer))}`)
    return
  }
  const called = await post(
    url,
    authorization,
    { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: SERVER, arguments: { search_query: QUERY } } },
    first.sessionId
  )
  const result = called.answer?.result
  const text = typeof result?.content?.[0]?.text === 'string' ? result.content[0].text : ''
  let count = '认不出'
  try {
    const parsed = JSON.parse(text)
    if (Array.isArray(parsed)) count = `${parsed.length} 条`
    else if (Array.isArray(parsed?.search_result)) count = `${parsed.search_result.length} 条`
    else if (Array.isArray(parsed?.results)) count = `${parsed.results.length} 条`
  } catch {
    // 不是 JSON，下面原样给一小段。
  }
  const said = called.status === 200 && result && !result.isError && !called.answer?.error ? `成功，${count}，内容 ${text.length} 个字` : `没成：${redact(JSON.stringify(called.answer?.error ?? called.answer ?? {}))}`
  console.log(`${label.padEnd(16)} 联网搜索 → ${String(called.status).padEnd(4)} ${String(called.ms).padStart(6)} 毫秒  ${said}`)
}

console.log(`每个账号各搜一次“${QUERY}”，共 ${accounts.length} 次；再经过中转搜 1 次`)
for (const account of accounts) await search(account.label, DIRECT, account.key)
await search('经中转', PROXY, token)

const after = unwrap(sh('orca plugin dev request local.glm-quota-switch state.get --json'))
if (after) {
  const mine = after.switches.filter((event) => String(event.path ?? '').includes(`/api/mcp/${SERVER}/`))
  console.log(`中转里联网搜索接口的换号记录：${mine.length} 条`)
  for (const event of mine.slice(-6)) console.log(`   ${new Date(event.at).toISOString().slice(11, 19)} ${event.kind} ${redact(event.reason)}`)
  const entries = after.log.filter((entry) => String(entry.path ?? '').includes(`/api/mcp/${SERVER}/`))
  for (const entry of entries.slice(-4)) console.log(`   请求记录：${new Date(entry.at).toISOString().slice(11, 19)} 回给客户端 ${entry.status}，${entry.ms} 毫秒，试了 ${entry.attempts} 次`)
}
