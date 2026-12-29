// 测试共用的小工具。只在测试里用。
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import type { JsonValue } from 'orca'
import type { AccountView, QuotaSnapshot, ResetCard, State, Takeover } from './protocol'
import type { StoreHost } from './store'

/** 一个存在内存里的假存储，代替 Orca 给后台程序的存储和加密存储。 */
export function fakeStoreHost(): { host: StoreHost; storage: Record<string, unknown>; secrets: Record<string, string> } {
  const storage: Record<string, unknown> = {}
  const secrets: Record<string, string> = {}
  const host: StoreHost = {
    storage: {
      get: async (key) => (storage[key] ?? null) as JsonValue | null,
      set: async (key, value) => {
        storage[key] = value
      },
      delete: async (key) => {
        delete storage[key]
      },
      keys: async () => Object.keys(storage),
      onDidChange: () => ({ dispose: () => undefined })
    },
    secrets: {
      get: async (key) => secrets[key] ?? null,
      set: async (key, value) => {
        secrets[key] = value
      },
      delete: async (key) => {
        delete secrets[key]
      }
    }
  }
  return { host, storage, secrets }
}

/** 智谱额度接口的一份真实返回（2026-12-28 抓的，数字改小了）。 */
export function quotaBody(used5Hour = 8000, usedWeek = 12000, resets5Hour: number | null = 1798478015099): unknown {
  return {
    code: 200,
    msg: '操作成功',
    data: {
      limits: [
        {
          type: 'CREDIT_LIMIT',
          unit: 3,
          number: 5,
          usage: 15000,
          currentValue: used5Hour,
          remaining: Math.max(0, 15000 - used5Hour),
          percentage: Math.round((used5Hour / 15000) * 100),
          ...(resets5Hour === null ? {} : { nextResetTime: resets5Hour })
        },
        {
          type: 'CREDIT_LIMIT',
          unit: 6,
          number: 1,
          usage: 66000,
          currentValue: usedWeek,
          remaining: Math.max(0, 66000 - usedWeek),
          percentage: Math.round((usedWeek / 66000) * 100),
          nextResetTime: 1798720489998
        }
      ],
      level: 'pro'
    },
    success: true
  }
}

/**
 * 把全局的 fetch 换成一个假的，记下每次调用的地址、方法、请求头和请求体。用完要 restore。
 * 第三个参数是这一次请求带的 signal：要试超时，就等它中止了再拒绝。
 */
export function stubFetch(
  respond: (url: string, headers: Record<string, string>, signal?: AbortSignal | null) => Response | Promise<Response> | never
): {
  calls: { url: string; method: string; headers: Record<string, string>; body: string }[]
  restore: () => void
} {
  const original = globalThis.fetch
  const calls: { url: string; method: string; headers: Record<string, string>; body: string }[] = []
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    const headers = (init?.headers ?? {}) as Record<string, string>
    calls.push({ url, method: String(init?.method ?? 'GET').toUpperCase(), headers, body: typeof init?.body === 'string' ? init.body : '' })
    return respond(url, headers, init?.signal)
  }) as typeof fetch
  return { calls, restore: () => void (globalThis.fetch = original) }
}

/** 面板上看到的一个号，测试里随手造一个。 */
export function accountView(id: string, overrides: Partial<AccountView> = {}): AccountView {
  return {
    id,
    name: `账号 ${id}`,
    orgId: 'org-1',
    projectId: 'proj-1',
    hasKey: true,
    inUse: false,
    next: false,
    skipped: null,
    rank: 0,
    quota: null,
    ...overrides
  }
}

/**
 * 一份查到了的额度。默认是团队版 15000 / 66000，5 小时档用了 used5。
 * 5 小时档 at 之后 2 小时重置，每周档 at 之后 3 天重置。重置卡默认一张都没有。
 */
export function okQuota(used5 = 8000, usedWeek = 12000, at = Date.now()): QuotaSnapshot {
  return {
    at,
    ok: true,
    error: null,
    fiveHour: { usage: 15000, used: used5, left: (15000 - used5) / 15000, resetsAt: at + 2 * 3600_000 },
    week: { usage: 66000, used: usedWeek, left: (66000 - usedWeek) / 66000, resetsAt: at + 3 * 24 * 3600_000 },
    failures: 0,
    minutesLeft: null,
    cards: [],
    cardsError: null
  }
}

/**
 * 一张还能用的重置卡。到期时刻默认是 at 之后 days 天。
 * 编号默认拿档位和到期时刻拼，同一个列表里有同档又同到期时刻的两张时，第四个参数另外给。
 */
export function resetCard(tier: ResetCard['tier'], days = 3, at = Date.now(), recordId: string | number | null = `${tier}-${at + days * 24 * 3600_000}`): ResetCard {
  return { tier, expiresAt: at + days * 24 * 3600_000, recordId, grantType: 'DIRECT' }
}

/**
 * 智谱重置卡列表接口的一份成功回答，卡片照给的来（都还能用）。
 * 到期时间写成不带时区的字符串：拿列表里第一张带到期时刻的卡的时刻，原样转回去，这样查回来的卡和给的一样。
 */
export function cardsReply(cards: readonly ResetCard[]): unknown {
  const at = cards.find((card) => card.expiresAt !== null)?.expiresAt
  const beijing = (ms: number): string => new Date(ms + 8 * 3600_000).toISOString().slice(0, 19).replace('T', ' ')
  const row = (card: ResetCard) => ({ recordId: card.recordId, grantType: card.grantType, expireTime: at === undefined || at === null ? '2027-01-30 08:00:00' : beijing(at), available: true })
  return {
    code: 200,
    msg: '操作成功',
    data: {
      customerId: 'customer-1',
      targetType: 'TEAM',
      organizationId: 'org-1',
      projectId: 'proj-1',
      fiveHourResets: cards.filter((card) => card.tier === 'fiveHour').map(row),
      weekResets: cards.filter((card) => card.tier === 'week').map(row)
    },
    success: true
  }
}

/** 后台程序的一份完整状态，面板测试和渲染检查用它代替真的后台程序。 */
export function fakeState(overrides: Partial<State> = {}): State {
  return {
    accounts: [],
    settings: { thresholdPercent: 10, pollSeconds: 60 },
    proxy: {
      port: 15730,
      listening: true,
      error: null,
      upstream: 'https://open.bigmodel.cn',
      keySource: '插件管理的账号，按使用顺序选用首个额度充足的账号'
    },
    takeover: takeoverState(),
    switches: [],
    log: [],
    poll: { startedAt: Date.now() - 2000, finishedAt: Date.now() - 1000 },
    ...overrides
  }
}

/** 没接管时的接管状态，测试里随手改几项。 */
export function takeoverState(overrides: Partial<Takeover> = {}): Takeover {
  return { active: false, mode: 'off', pointsTo: 'zhipu', host: 'open.bigmodel.cn', strayMcps: [], note: null, ...overrides }
}

/** 测试用的假 key：三个账号的，和 ~/.claude/settings.json 里原来写的那个。 */
export const FAKE_KEYS = {
  a: 'fake-key-aaaaaaaaaaaaaaaa',
  b: 'fake-key-bbbbbbbbbbbbbbbb',
  c: 'fake-key-cccccccccccccccc',
  current: 'fake-key-current-in-settings'
} as const

/** ~/.claude/settings.json 的样子，照 2026-12-29 看到的真实结构写的，key 是假的。 */
export function settingsText(key: string, baseUrl = 'https://open.bigmodel.cn/api/anthropic'): string {
  return `${JSON.stringify(
    {
      env: { ANTHROPIC_AUTH_TOKEN: key, ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-x[1m]', API_TIMEOUT_MS: '600000' },
      includeCoAuthoredBy: false,
      permissions: { allow: ['Bash(npm run typecheck)'] }
    },
    null,
    2
  )}\n`
}

/** ~/.claude.json 里和插件有关的部分：智谱的三个 HTTP MCP、视觉理解 MCP，和一个不相干的 MCP。 */
export function claudeJsonText(key: string): string {
  return `${JSON.stringify(
    {
      numStartups: 12,
      mcpServers: {
        node_repl: { type: 'stdio', command: 'node', args: ['repl.js'], env: { NODE_ENV: 'test' } },
        zread: { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/zread/mcp', headers: { Authorization: `Bearer ${key}` } },
        'web-reader': { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/web_reader/mcp', headers: { Authorization: `Bearer ${key}` } },
        'web-search-prime': { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/web_search_prime/mcp', headers: { Authorization: `Bearer ${key}` } },
        'zai-mcp-server': { type: 'stdio', command: 'cmd', args: ['/c', 'npx', '-y', '@z_ai/mcp-server'], env: { Z_AI_API_KEY: key } }
      },
      projects: { 'C:\\code\\demo': { allowedTools: ['Read'], history: [{ display: '看一眼目录' }] } }
    },
    null,
    2
  )}\n`
}

/**
 * 一个临时目录当 home，里面放好 Claude Code 的两个配置文件（都是假 key）。
 * 测试让后台程序以为 home 在这儿，不碰真的配置。
 */
export function fakeHome(): { dir: string; settingsPath: string; claudeJsonPath: string; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'glm-quota-switch-home-'))
  mkdirSync(join(dir, '.claude'))
  const settingsPath = join(dir, '.claude', 'settings.json')
  const claudeJsonPath = join(dir, '.claude.json')
  writeFileSync(settingsPath, settingsText(FAKE_KEYS.current))
  writeFileSync(claudeJsonPath, claudeJsonText(FAKE_KEYS.current))
  return { dir, settingsPath, claudeJsonPath, close: () => rmSync(dir, { recursive: true, force: true }) }
}

/** CC Switch 的 providers 表里一行要填的东西，都按数据库里的原样给字符串。 */
export interface CcSwitchRow {
  id: string
  /** 在 CC Switch 里起的名字，默认和 id 一样。 */
  name?: string
  appType?: string
  sortIndex?: number
  /** settings_config 列的原样内容，默认是 `{}`。 */
  settingsConfig?: string
  /** meta 列的原样内容，默认是 `{}`。 */
  meta?: string
}

/** 现建一个临时数据库，providers 表的结构照 CC Switch 的抄。返回它的路径和清理函数。 */
export function makeCcSwitchDb(rows: CcSwitchRow[]): { file: string; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'glm-quota-switch-test-'))
  const file = join(dir, 'cc-switch.db')
  const db = new DatabaseSync(file)
  db.exec(`
    CREATE TABLE providers (
      id TEXT NOT NULL,
      app_type TEXT NOT NULL,
      name TEXT NOT NULL,
      settings_config TEXT NOT NULL,
      sort_index INTEGER,
      meta TEXT NOT NULL DEFAULT '{}',
      is_current BOOLEAN NOT NULL DEFAULT 0,
      PRIMARY KEY (id, app_type)
    )
  `)
  const insert = db.prepare('INSERT INTO providers (id, app_type, name, settings_config, sort_index, meta) VALUES (?, ?, ?, ?, ?, ?)')
  for (const row of rows) {
    insert.run(row.id, row.appType ?? 'claude', row.name ?? row.id, row.settingsConfig ?? '{}', row.sortIndex ?? 0, row.meta ?? '{}')
  }
  db.close()
  return { file, close: () => rmSync(dir, { recursive: true, force: true }) }
}

/** CC Switch 里一个智谱团队版供应商的 settings_config。 */
export function ccSwitchConfig(key: string, baseUrl = 'https://open.bigmodel.cn/api/anthropic'): string {
  return JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: key } })
}

/** 它的 meta：团队组织 ID 和团队项目 ID 在这里。 */
export function ccSwitchMeta(orgId: string, projectId: string): string {
  return JSON.stringify({ usage_script: { teamOrganizationId: orgId, teamProjectId: projectId } })
}

export type Seen = { headers: Record<string, string>; body: string; closed: boolean }
/** 假上游怎么回答：res 是要写的响应，key 是请求带来的 key（不带 Bearer）。 */
export type Responder = (res: ServerResponse, key: string) => void
export type FakeUpstream = { server: Server; port: number; seen: Seen[] }

/** 假的智谱：记下每个请求的头和请求体，怎么回答由调用的人定。 */
export async function fakeUpstream(respond: Responder): Promise<FakeUpstream> {
  const seen: Seen[] = []
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const item: Seen = { headers: req.headers as Record<string, string>, body: '', closed: false }
    seen.push(item)
    res.on('close', () => (item.closed = true))
    const chunks: Buffer[] = []
    req.on('data', (chunk: Buffer) => chunks.push(chunk))
    req.on('end', () => {
      // 按字节存，回头好和客户端发的原样比。
      item.body = Buffer.concat(chunks).toString('latin1')
      respond(res, String(req.headers.authorization ?? '').replace(/^Bearer /, ''))
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { server, port: portOf(server), seen }
}

/** 关掉一个测试用的服务器。 */
export async function closeServer(server: Server): Promise<void> {
  server.closeAllConnections?.()
  await new Promise<void>((resolve) => server.close(() => resolve()))
}

/** 正常回答：回 200，带上自己收到的 key。 */
export const echoUpstream: Responder = (res, key) => {
  res.writeHead(200, { 'content-type': 'application/json', 'x-upstream': 'yes' })
  res.end(JSON.stringify({ key }))
}

/** 照智谱的样子回一个错误。 */
export const failUpstreamWith =
  (status: number, code: string): Responder =>
  (res) => {
    res.writeHead(status, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', code, message: `[${code}][测试用的报错]` }, request_id: 'req-1' }))
  }

/** 只让表里的号出错，别的号照常回答。 */
export const byKey =
  (table: Record<string, Responder>, fallback: Responder = echoUpstream): Responder =>
  (res, key) =>
    (table[key] ?? fallback)(res, key)

function portOf(server: Server): number {
  return (server.address() as { port: number }).port
}
