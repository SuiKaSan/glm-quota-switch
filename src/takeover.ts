// 接管要改 Claude Code 配置文件里的哪几个字段，怎么看出来文件现在指向谁。
// 这里只算不写文件：给它一个解析好的对象，它返回改好的对象。写文件的事在 control.ts。

/** 智谱的接口地址。直连时用它。 */
export const ZHIPU_ORIGIN = 'https://open.bigmodel.cn'
/** Claude Code 发模型请求的路径前缀。 */
export const CLAUDE_PATH = '/api/anthropic'
/** 智谱 HTTP MCP 的路径前缀。 */
export const MCP_PREFIX = '/api/mcp/'
/** 视觉理解 MCP 调模型接口的前缀。它自己在后面接 chat/completions，所以结尾的斜杠要留着。 */
export const ZAI_PATH = '/api/paas/v4/'
/** npm 包 @z_ai/mcp-server，或者它带的可执行文件 zai-mcp-server。 */
const ZAI_PACKAGE = /@z_ai[\\/]mcp-server|zai-mcp-server/

export type PointsTo = 'proxy' | 'zhipu' | 'other' | 'unknown'
export type McpKind = 'http' | 'zai'

type Obj = Record<string, unknown>

function object(value: unknown): Obj | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Obj) : null
}

/** 一个地址的主机名（小写）和路径。看不懂返回 null。 */
function parts(url: unknown): { host: string; path: string; search: string } | null {
  if (typeof url !== 'string' || !url.trim()) return null
  try {
    const parsed = new URL(url.trim())
    return { host: parsed.host.toLowerCase(), path: parsed.pathname, search: parsed.search }
  } catch {
    return null
  }
}

function hostOf(origin: string): string {
  return parts(origin)?.host ?? ''
}

/** settings.json 里的 ANTHROPIC_AUTH_TOKEN。没有或者不是文字时是空串。 */
export function tokenOf(json: unknown): string {
  const token = object(object(json)?.env)?.ANTHROPIC_AUTH_TOKEN
  return typeof token === 'string' ? token.trim() : ''
}

/** settings.json 里的地址指向谁：中转、智谱直连、别家，或者看不懂。 */
export function whereSettingsPoint(json: unknown, proxyOrigin: string): { pointsTo: PointsTo; host: string } {
  const env = object(object(json)?.env)
  if (!env) return { pointsTo: 'unknown', host: '' }
  const base = env.ANTHROPIC_BASE_URL
  const url = parts(base)
  if (!url) {
    // 没写地址的话 Claude Code 去连 Anthropic 官方。
    return base === undefined || base === null || base === ''
      ? { pointsTo: 'other', host: 'Anthropic 官方（未填写地址）' }
      : { pointsTo: 'unknown', host: String(base).slice(0, 80) }
  }
  if (url.host && url.host === hostOf(proxyOrigin)) return { pointsTo: 'proxy', host: url.host }
  if (url.host === hostOf(ZHIPU_ORIGIN)) return { pointsTo: 'zhipu', host: url.host }
  return { pointsTo: 'other', host: url.host }
}

function withObject(json: unknown, label: string, change: (root: Obj, env: Obj) => void): unknown {
  const root = object(json)
  if (!root) throw new Error(`${label} 的内容不是 JSON 对象，未做修改`)
  const env = { ...(object(root.env) ?? {}) }
  change(root, env)
  return { ...root, env }
}

/** 接管时 settings.json 要变成的样子：地址指向中转，口令换成插件的本地口令。 */
export function takeOverSettings(json: unknown, proxyOrigin: string, token: string): unknown {
  return withObject(json, '~/.claude/settings.json', (_root, env) => {
    env.ANTHROPIC_BASE_URL = proxyOrigin + CLAUDE_PATH
    env.ANTHROPIC_AUTH_TOKEN = token
    // 两个地方都写了 key 的话 Claude Code 两个都带，所以一起换。
    if (typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = token
  })
}

/** 暂停时 settings.json 要变成的样子：地址写回直连，口令换成那个号的 key。 */
export function writeDirectSettings(json: unknown, baseUrl: string, apiKey: string): unknown {
  return withObject(json, '~/.claude/settings.json', (_root, env) => {
    env.ANTHROPIC_BASE_URL = baseUrl
    env.ANTHROPIC_AUTH_TOKEN = apiKey
    if (typeof env.ANTHROPIC_API_KEY === 'string' && env.ANTHROPIC_API_KEY) env.ANTHROPIC_API_KEY = apiKey
  })
}

function kindOf(name: string, server: Obj | null, proxyOrigin: string): McpKind | null {
  if (!server) return null
  const command = typeof server.command === 'string' ? server.command : ''
  const args = Array.isArray(server.args) ? server.args.filter((arg) => typeof arg === 'string') : []
  if (ZAI_PACKAGE.test(command) || args.some((arg) => ZAI_PACKAGE.test(arg))) return 'zai'
  const url = parts(server.url)
  if (url && url.path.startsWith(MCP_PREFIX) && (url.host === hostOf(ZHIPU_ORIGIN) || url.host === hostOf(proxyOrigin))) return 'http'
  return null
}

/** ~/.claude.json 里归插件管的 MCP：智谱的 HTTP MCP，和视觉理解 MCP。别的不碰。 */
export function managedMcps(claudeJson: unknown, proxyOrigin: string): { name: string; kind: McpKind; server: Obj }[] {
  const servers = object(object(claudeJson)?.mcpServers)
  if (!servers) return []
  const out: { name: string; kind: McpKind; server: Obj }[] = []
  for (const [name, value] of Object.entries(servers)) {
    const server = object(value)
    const kind = kindOf(name, server, proxyOrigin)
    if (server && kind) out.push({ name, kind, server })
  }
  return out
}

function viaProxy(kind: McpKind, server: Obj, proxyOrigin: string, token: string): boolean {
  if (kind === 'http') {
    const url = parts(server.url)
    return url?.host === hostOf(proxyOrigin) && url.path.startsWith(MCP_PREFIX) && object(server.headers)?.Authorization === `Bearer ${token}`
  }
  const env = object(server.env)
  return env?.Z_AI_BASE_URL === proxyOrigin + ZAI_PATH && env.Z_AI_API_KEY === token
}

/** 归插件管的 MCP 里，哪些没走中转。 */
export function strayMcps(claudeJson: unknown, proxyOrigin: string, token: string): string[] {
  return managedMcps(claudeJson, proxyOrigin)
    .filter(({ kind, server }) => !viaProxy(kind, server, proxyOrigin, token))
    .map(({ name }) => name)
}

/** 暂停以后要核对的事：归插件管的 MCP 都不走中转了，认证是那个号的 key。 */
export function mcpsAreDirect(claudeJson: unknown, proxyOrigin: string, apiKey: string): boolean {
  const proxyHost = hostOf(proxyOrigin)
  return managedMcps(claudeJson, proxyOrigin).every(({ kind, server }) => {
    if (kind === 'http') return parts(server.url)?.host !== proxyHost && object(server.headers)?.Authorization === `Bearer ${apiKey}`
    const env = object(server.env)
    return env?.Z_AI_BASE_URL !== proxyOrigin + ZAI_PATH && env?.Z_AI_API_KEY === apiKey
  })
}

/** originals 是备份文件解析出来的整个对象，只看它的 mcpServers。 */
function editMcps(
  claudeJson: unknown,
  proxyOrigin: string,
  edit: (kind: McpKind, server: Obj, original: Obj | null) => Obj,
  originals: unknown
): { json: unknown; changed: string[] } {
  const root = object(claudeJson)
  if (!root) throw new Error('~/.claude.json 里的内容不是一个 JSON 对象，没有动它')
  const servers = { ...(object(root.mcpServers) ?? {}) }
  const originalServers = object(originals)
  const changed: string[] = []
  for (const { name, kind, server } of managedMcps(claudeJson, proxyOrigin)) {
    const next = edit(kind, server, (originalServers && object(originalServers[name])) || null)
    if (JSON.stringify(next) !== JSON.stringify(server)) {
      servers[name] = next
      changed.push(name)
    }
  }
  return changed.length === 0 ? { json: claudeJson, changed } : { json: { ...root, mcpServers: servers }, changed }
}

/** 把归插件管的 MCP 都改成走中转。返回改完的对象，和动了哪几个。 */
export function takeOverMcps(claudeJson: unknown, proxyOrigin: string, token: string): { json: unknown; changed: string[] } {
  return editMcps(
    claudeJson,
    proxyOrigin,
    (kind, server) => {
      if (kind === 'http') {
        const url = parts(server.url)
        if (!url) return server
        return { ...server, url: proxyOrigin + url.path + url.search, headers: { ...(object(server.headers) ?? {}), Authorization: `Bearer ${token}` } }
      }
      return { ...server, env: { ...(object(server.env) ?? {}), Z_AI_BASE_URL: proxyOrigin + ZAI_PATH, Z_AI_API_KEY: token } }
    },
    null
  )
}

/**
 * 把归插件管的 MCP 写回直连，认证换成 key。
 * originals 是备份里的 ~/.claude.json 的 mcpServers：原来写的地址从它那儿取，没有就按智谱的标准地址写。
 */
export function writeDirectMcps(
  claudeJson: unknown,
  proxyOrigin: string,
  apiKey: string,
  originals: unknown
): { json: unknown; changed: string[] } {
  const proxyHost = hostOf(proxyOrigin)
  return editMcps(
    claudeJson,
    proxyOrigin,
    (kind, server, original) => {
      if (kind === 'http') {
        const saved = parts(original?.url)
        const url = parts(server.url)
        // 备份里存着接管以前的地址就用它；没有备份，就把中转的主机名换成智谱的。
        const direct = original && saved && saved.host !== proxyHost ? String(original.url).trim() : ZHIPU_ORIGIN + (url?.path ?? '') + (url?.search ?? '')
        return { ...server, url: direct, headers: { ...(object(server.headers) ?? {}), Authorization: `Bearer ${apiKey}` } }
      }
      const env = { ...(object(server.env) ?? {}) }
      if (typeof original?.Z_AI_BASE_URL === 'string') env.Z_AI_BASE_URL = original.Z_AI_BASE_URL
      else delete env.Z_AI_BASE_URL
      return { ...server, env: { ...env, Z_AI_API_KEY: apiKey } }
    },
    object(originals)?.mcpServers
  )
}
