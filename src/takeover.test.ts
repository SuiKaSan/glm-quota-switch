// 接管时配置文件里的字段怎么改、怎么认出来文件指向谁。只测算的部分，不碰文件。
import { assert, test } from 'orca/testing'
import { FAKE_KEYS, claudeJsonText, settingsText } from './test-helpers'
import { managedMcps, mcpsAreDirect, strayMcps, takeOverMcps, takeOverSettings, tokenOf, whereSettingsPoint, writeDirectMcps, writeDirectSettings } from './takeover'

const PROXY = 'http://127.0.0.1:15730'
const PROXY_BASE = `${PROXY}/api/anthropic`
const DIRECT = 'https://open.bigmodel.cn/api/anthropic'
const TOKEN = 'local-token-for-tests'

const settings = (key: string = FAKE_KEYS.current, baseUrl = DIRECT): Record<string, unknown> => JSON.parse(settingsText(key, baseUrl)) as Record<string, unknown>
const envOf = (json: unknown): Record<string, unknown> => (json as { env: Record<string, unknown> }).env
type Server = { type?: string; url?: string; headers?: Record<string, string>; env?: Record<string, string> }
const servers = (json: unknown): Record<string, Server> => (json as { mcpServers: Record<string, Server> }).mcpServers

test('settings.json 的地址指向谁：中转、智谱直连、别家，没写地址算连 Anthropic 官方', () => {
  assert.deepEqual(whereSettingsPoint(settings(), PROXY), { pointsTo: 'zhipu', host: 'open.bigmodel.cn' })
  assert.deepEqual(whereSettingsPoint(settings(TOKEN, PROXY_BASE), PROXY), { pointsTo: 'proxy', host: '127.0.0.1:15730' })
  assert.deepEqual(whereSettingsPoint(settings(FAKE_KEYS.current, 'https://api.other-vendor.example/anthropic'), PROXY), {
    pointsTo: 'other',
    host: 'api.other-vendor.example'
  })
  assert.deepEqual(whereSettingsPoint({ env: { ANTHROPIC_AUTH_TOKEN: 'x' } }, PROXY), { pointsTo: 'other', host: 'Anthropic 官方（未填写地址）' })
  assert.deepEqual(whereSettingsPoint({ env: { ANTHROPIC_BASE_URL: '' } }, PROXY), { pointsTo: 'other', host: 'Anthropic 官方（未填写地址）' })
  // 地址写坏了、文件不是对象、根本没有 env：都算看不懂。
  assert.equal(whereSettingsPoint({ env: { ANTHROPIC_BASE_URL: '不是地址' } }, PROXY).pointsTo, 'unknown')
  assert.equal(whereSettingsPoint([], PROXY).pointsTo, 'unknown')
  assert.equal(whereSettingsPoint({}, PROXY).pointsTo, 'unknown')
  assert.equal(whereSettingsPoint(null, PROXY).pointsTo, 'unknown')
  // 智谱的地址大小写不同也算同一家。
  assert.equal(whereSettingsPoint({ env: { ANTHROPIC_BASE_URL: 'HTTPS://OPEN.BIGMODEL.CN/api/anthropic' } }, PROXY).pointsTo, 'zhipu')
})

test('接管时 settings.json 只动地址和 token，别的一个不碰，原来的对象也不改', () => {
  const original = settings()
  const before = JSON.stringify(original)
  const taken = takeOverSettings(original, PROXY, TOKEN)
  assert.equal(JSON.stringify(original), before)
  assert.deepEqual(envOf(taken), { ...envOf(original), ANTHROPIC_BASE_URL: PROXY_BASE, ANTHROPIC_AUTH_TOKEN: TOKEN })
  // settings.json 里和插件无关的部分照旧。
  const { env: _env, ...rest } = taken as { env: unknown }
  const { env: _originalEnv, ...originalRest } = original
  assert.deepEqual(rest, originalRest)
  assert.equal(tokenOf(taken), TOKEN)
  // 同时写了 ANTHROPIC_API_KEY 的话一起换掉，不然 Claude Code 还会带着原来的 key。
  const both = { ...original, env: { ...envOf(original), ANTHROPIC_API_KEY: FAKE_KEYS.current } }
  assert.equal((envOf(takeOverSettings(both, PROXY, TOKEN)).ANTHROPIC_API_KEY as string), TOKEN)
})

test('settings.json 的内容不是对象时，改不了就报错，不去猜', () => {
  assert.throws(() => takeOverSettings([], PROXY, TOKEN), /不是 JSON 对象/)
  assert.throws(() => writeDirectSettings('文字', DIRECT, FAKE_KEYS.a), /不是 JSON 对象/)
})

test('归插件管的 MCP：智谱的 HTTP MCP 和视觉理解 MCP，别的不碰', () => {
  const found = managedMcps(JSON.parse(claudeJsonText(FAKE_KEYS.current)), PROXY)
  assert.deepEqual(
    found.map(({ name, kind }) => [name, kind]),
    [
      ['zread', 'http'],
      ['web-reader', 'http'],
      ['web-search-prime', 'http'],
      ['zai-mcp-server', 'zai']
    ]
  )
  const mixed = {
    mcpServers: {
      filesystem: { type: 'stdio', command: 'npx', args: ['-y', '@modelcontextprotocol/server-filesystem', '.'] },
      github: { type: 'http', url: 'https://api.githubcopilot.com/mcp/' },
      docs: { type: 'http', url: 'https://example.com/api/mcp/looks-like-zhipu/mcp' },
      'zai-mcp-server': { type: 'stdio', command: 'C:/npm/zai-mcp-server.cmd', args: [] },
      'other-name': { type: 'stdio', command: 'npx', args: ['-y', '@z_ai/mcp-server'] },
      custom: { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/custom/mcp' }
    }
  }
  assert.deepEqual(
    managedMcps(mixed, PROXY).map(({ name, kind }) => [name, kind]),
    [
      ['zai-mcp-server', 'zai'],
      ['other-name', 'zai'],
      ['custom', 'http']
    ]
  )
  // 没有 mcpServers，或者它不是对象：一个都没有。
  assert.deepEqual(managedMcps({}, PROXY), [])
  assert.deepEqual(managedMcps({ mcpServers: [] }, PROXY), [])
})

test('把 MCP 改成走中转：地址换成插件的，认证换成本地口令；改过一次再改就不动了', () => {
  const original = JSON.parse(claudeJsonText(FAKE_KEYS.current))
  const before = JSON.stringify(original)
  const first = takeOverMcps(original, PROXY, TOKEN)
  assert.equal(JSON.stringify(original), before)
  assert.deepEqual(first.changed.sort(), ['web-reader', 'web-search-prime', 'zai-mcp-server', 'zread'])
  const after = servers(first.json)
  assert.equal(after.zread?.url, `${PROXY}/api/mcp/zread/mcp`)
  assert.equal(after['web-reader']?.url, `${PROXY}/api/mcp/web_reader/mcp`)
  assert.equal(after['web-search-prime']?.url, `${PROXY}/api/mcp/web_search_prime/mcp`)
  assert.equal(after.zread?.headers?.Authorization, `Bearer ${TOKEN}`)
  assert.deepEqual(after['zai-mcp-server']?.env, { Z_AI_API_KEY: TOKEN, Z_AI_BASE_URL: `${PROXY}/api/paas/v4/` })
  // 不相干的 MCP 原样，projects 那一大段也原样。
  assert.deepEqual(after.node_repl, servers(original).node_repl)
  assert.deepEqual((first.json as { projects: unknown }).projects, original.projects)
  assert.deepEqual(strayMcps(first.json, PROXY, TOKEN), [])
  const again = takeOverMcps(first.json, PROXY, TOKEN)
  assert.equal(again.json, first.json)
  assert.deepEqual(again.changed, [])
  // 改了以后文件里不再有账号的 key。
  assert.equal(JSON.stringify(first.json).includes(FAKE_KEYS.current), false)
})

test('哪些 MCP 没走中转：地址被改回去的、口令不对的、加了别的内容的', () => {
  const taken = takeOverMcps(JSON.parse(claudeJsonText(FAKE_KEYS.current)), PROXY, TOKEN).json
  const edited = JSON.parse(JSON.stringify(taken)) as { mcpServers: Record<string, Server> }
  edited.mcpServers.zread = { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/zread/mcp', headers: { Authorization: `Bearer ${FAKE_KEYS.a}` } }
  edited.mcpServers['web-reader'] = { ...edited.mcpServers['web-reader']!, headers: { Authorization: `Bearer ${FAKE_KEYS.a}` } }
  edited.mcpServers['zai-mcp-server'] = { ...edited.mcpServers['zai-mcp-server']!, env: { Z_AI_API_KEY: TOKEN } }
  assert.deepEqual(strayMcps(edited, PROXY, TOKEN), ['zread', 'web-reader', 'zai-mcp-server'])
  // 口令换了（比如用户清了插件的存储、重新生成了本地口令）：四个都算没走中转，会被改回新的口令。
  assert.deepEqual(strayMcps(taken, PROXY, '另一个口令'), ['zread', 'web-reader', 'web-search-prime', 'zai-mcp-server'])
})

test('暂停时把 MCP 写回直连：地址用备份里原来的，认证换成那个号的 key，Z_AI_BASE_URL 去掉', () => {
  const originalJson = JSON.parse(claudeJsonText(FAKE_KEYS.current))
  const taken = takeOverMcps(originalJson, PROXY, TOKEN).json
  const written = writeDirectMcps(taken, PROXY, FAKE_KEYS.a, originalJson)
  const after = servers(written.json)
  assert.equal(after.zread?.url, 'https://open.bigmodel.cn/api/mcp/zread/mcp')
  assert.equal(after['web-reader']?.url, 'https://open.bigmodel.cn/api/mcp/web_reader/mcp')
  assert.equal(after['web-search-prime']?.url, 'https://open.bigmodel.cn/api/mcp/web_search_prime/mcp')
  for (const name of ['zread', 'web-reader', 'web-search-prime']) assert.equal(after[name]?.headers?.Authorization, `Bearer ${FAKE_KEYS.a}`)
  assert.deepEqual(after['zai-mcp-server']?.env, { Z_AI_API_KEY: FAKE_KEYS.a })
  assert.deepEqual(after.node_repl, servers(originalJson).node_repl)
  assert.equal(JSON.stringify(written.json).includes(TOKEN), false)
  assert.equal(mcpsAreDirect(written.json, PROXY, FAKE_KEYS.a), true)
  assert.equal(mcpsAreDirect(taken, PROXY, FAKE_KEYS.a), false)
  assert.equal(written.changed.sort().join(), 'web-reader,web-search-prime,zai-mcp-server,zread')
})

test('暂停时没有备份：地址按智谱的标准地址写回；带查询串的地址查询串也留着', () => {
  const originalJson = JSON.parse(claudeJsonText(FAKE_KEYS.current)) as { mcpServers: Record<string, Server> }
  originalJson.mcpServers.zread = { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/zread/mcp?x=1', headers: {} }
  const taken = takeOverMcps(originalJson, PROXY, TOKEN).json
  assert.equal(servers(taken).zread?.url, `${PROXY}/api/mcp/zread/mcp?x=1`)
  const noBackup = servers(writeDirectMcps(taken, PROXY, FAKE_KEYS.a, null).json)
  assert.equal(noBackup.zread?.url, 'https://open.bigmodel.cn/api/mcp/zread/mcp?x=1')
  assert.equal(noBackup.zread?.headers?.Authorization, `Bearer ${FAKE_KEYS.a}`)
  assert.deepEqual(noBackup['zai-mcp-server']?.env, { Z_AI_API_KEY: FAKE_KEYS.a })
  // 地址不在我这儿、也不在智谱那儿的 MCP（比如走了别的网关）从头就不归插件管。
  const gateway = {
    mcpServers: {
      ...originalJson.mcpServers,
      docs: { type: 'http', url: 'https://gateway.example.com/api/mcp/docs/mcp', headers: {} }
    }
  }
  assert.equal(JSON.stringify(takeOverMcps(gateway, PROXY, TOKEN).json).includes('gateway.example.com/api/mcp/docs/mcp'), true)
  assert.equal(strayMcps(gateway, PROXY, TOKEN).includes('docs'), false)
})

test('暂停时 settings.json 的地址和 token 换回去', () => {
  const taken = takeOverSettings(settings(), PROXY, TOKEN)
  const back = writeDirectSettings(taken, DIRECT, FAKE_KEYS.a)
  assert.deepEqual(envOf(back), envOf(settings(FAKE_KEYS.a)))
  assert.equal(tokenOf(back), FAKE_KEYS.a)
})
