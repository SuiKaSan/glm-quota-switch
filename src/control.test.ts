// 接管的流程：接管、暂停、盯着文件。配置文件用临时目录里真的文件，中转在不在听、有没有号这些用假的。
import { chmodSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { assert, test } from 'orca/testing'
import { BACKUP_SUFFIX } from './configfiles'
import { Control } from './control'
import type { Takeover } from './protocol'
import type { TakeoverMode } from './store'
import { FAKE_KEYS, claudeJsonText, fakeHome, settingsText } from './test-helpers'

const PROXY = 'http://127.0.0.1:15730'
const PROXY_HOST = '127.0.0.1:15730'
const TOKEN = 'local-token-for-tests'
const DIRECT = 'https://open.bigmodel.cn/api/anthropic'
const OTHER = 'https://api.other-vendor.example/anthropic'
const RETAKEN = '配置已恢复为直连，插件已重新接管。'

const TAKEN: Takeover = { active: true, mode: 'on', pointsTo: 'proxy', host: PROXY_HOST, strayMcps: [], note: null }
const PAUSED: Takeover = { active: false, mode: 'paused', pointsTo: 'zhipu', host: 'open.bigmodel.cn', strayMcps: [], note: null }

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type Server = { type?: string; url?: string; headers?: Record<string, string>; env?: Record<string, string> }
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))
const envOf = (path: string): Record<string, string> => (readJson(path) as { env: Record<string, string> }).env
const mcps = (path: string): Record<string, Server> => (readJson(path) as { mcpServers: Record<string, Server> }).mcpServers

/** 一套测试环境：临时 home 里有两个配置文件，一个接上了假条件的 Control。restart 再造一个 Control，文件和存下来的模式照旧，相当于后台程序重启了一次。 */
function rig(options: { origin?: string } = {}) {
  const home = fakeHome()
  const world = { listening: true, account: true, mode: 'off' as TakeoverMode }
  const notes: string[] = []
  const logs: string[] = []
  const make = (): Control =>
    new Control({
      settingsPath: home.settingsPath,
      claudeJsonPath: home.claudeJsonPath,
      proxyOrigin: () => options.origin ?? PROXY,
      listening: () => world.listening,
      hasAccount: async () => world.account,
      token: async () => TOKEN,
      directKey: async () => (world.account ? FAKE_KEYS.a : null),
      loadMode: async () => world.mode,
      saveMode: async (mode) => {
        world.mode = mode
      },
      notify: (body) => {
        notes.push(body)
      },
      log: (line) => {
        logs.push(line)
      }
    })
  return { ...home, world, notes, logs, control: make(), restart: make }
}

test('接管：两个文件改成走中转，原文件旁边各留一份原样备份', async () => {
  const r = rig()
  try {
    const before = { settings: readFileSync(r.settingsPath, 'utf8'), claude: readFileSync(r.claudeJsonPath, 'utf8') }
    await r.control.init()
    assert.deepEqual(r.control.status(), { ...PAUSED, mode: 'off' })
    assert.deepEqual(await r.control.start(), TAKEN)
    assert.equal(r.world.mode, 'on')
    assert.equal(envOf(r.settingsPath).ANTHROPIC_BASE_URL, `${PROXY}/api/anthropic`)
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, TOKEN)
    assert.equal(envOf(r.settingsPath).ANTHROPIC_DEFAULT_SONNET_MODEL, 'glm-x[1m]')
    const servers = mcps(r.claudeJsonPath)
    assert.equal(servers.zread?.url, `${PROXY}/api/mcp/zread/mcp`)
    assert.equal(servers.zread?.headers?.Authorization, `Bearer ${TOKEN}`)
    assert.equal(servers['web-reader']?.url, `${PROXY}/api/mcp/web_reader/mcp`)
    assert.equal(servers['web-search-prime']?.url, `${PROXY}/api/mcp/web_search_prime/mcp`)
    assert.equal(servers['zai-mcp-server']?.env?.Z_AI_BASE_URL, `${PROXY}/api/paas/v4/`)
    assert.equal(servers['zai-mcp-server']?.env?.Z_AI_API_KEY, TOKEN)
    // 备份是原样。
    assert.equal(readFileSync(r.settingsPath + BACKUP_SUFFIX, 'utf8'), before.settings)
    assert.equal(readFileSync(r.claudeJsonPath + BACKUP_SUFFIX, 'utf8'), before.claude)
    // 已经接管了再点一次：什么都不写，文件的时间不变。
    await sleep(20)
    const written = statSync(r.settingsPath).mtimeMs
    assert.deepEqual(await r.control.start(), TAKEN)
    assert.equal(statSync(r.settingsPath).mtimeMs, written)
    // 配置被改回直连以后再接管：备份还是最早那一份。
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.c))
    assert.deepEqual(await r.control.start(), TAKEN)
    assert.equal(readFileSync(r.settingsPath + BACKUP_SUFFIX, 'utf8'), before.settings)
    // 给面板的状态里不带口令。
    assert.equal(JSON.stringify(r.control.status()).includes(TOKEN), false)
    // 中转地址结尾多写了斜杠也不要紧。
    const sloppy = rig({ origin: `${PROXY}///` })
    await sloppy.control.start()
    assert.equal(envOf(sloppy.settingsPath).ANTHROPIC_BASE_URL, `${PROXY}/api/anthropic`)
    assert.equal(mcps(sloppy.claudeJsonPath).zread?.url, `${PROXY}/api/mcp/zread/mcp`)
    assert.deepEqual(sloppy.control.status(), TAKEN)
    await sloppy.control.pause()
  } finally {
    r.close()
  }
})

test('这几种情况不接管：中转没在听、没有带 key 的号、settings.json 指向别家、文件读不了', async () => {
  const r = rig()
  try {
    await r.control.init()
    r.world.listening = false
    await assert.rejects(r.control.start(), /^Error: 中转尚未运行，请先排除故障后再接管$/)
    r.world.listening = true
    r.world.account = false
    await assert.rejects(r.control.start(), /请先添加账号/)
    r.world.account = true
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.current, OTHER))
    await assert.rejects(r.control.start(), /~\/\.claude\/settings\.json 当前指向 api\.other-vendor\.example，并非智谱。请先将 Claude Code 切回智谱后再接管/)
    // 文件不是 JSON：错里说清是哪个文件、哪里坏了，不带文件里的内容。
    const broken = '{"env": {"ANTHROPIC_AUTH_TOKEN": "SECRET-WORD-123", }}'
    writeFileSync(r.settingsPath, broken)
    await assert.rejects(r.control.start(), (error: unknown) => {
      const text = (error as Error).message
      assert.match(text, /settings\.json 的内容不是合法的 JSON/)
      assert.equal(text.includes('SECRET-WORD-123'), false)
      return true
    })
    // 内容是 JSON 但不是对象：看不出地址指向谁，不接管。
    writeFileSync(r.settingsPath, '[]')
    await assert.rejects(r.control.start(), /无法识别 ~\/\.claude\/settings\.json 中的 ANTHROPIC_BASE_URL，未接管/)
    rmSync(r.settingsPath)
    await assert.rejects(r.control.start(), /~\/\.claude\/settings\.json 不存在，未接管/)
    // 哪一次都没动文件，没留备份，也没接管。
    assert.equal(r.world.mode, 'off')
    assert.equal(existsSync(r.settingsPath + BACKUP_SUFFIX), false)
    assert.equal(existsSync(r.claudeJsonPath + BACKUP_SUFFIX), false)
    assert.deepEqual(r.notes, [])
  } finally {
    r.close()
  }
})

test('~/.claude.json 读不了：settings.json 照样接管，MCP 那边不动，原因挂在面板上', async () => {
  const r = rig()
  try {
    writeFileSync(r.claudeJsonPath, '{"mcpServers": {"zread": {"key": "SECRET-WORD-123"')
    const result = await r.control.start()
    assert.equal(result.active, true)
    assert.equal(result.mode, 'on')
    assert.equal(result.note?.tone, 'danger')
    assert.equal(result.note?.text, '模型请求已经过中转，但 MCP 仍直连智谱（.claude.json 的内容不是合法的 JSON，第 1 行附近）')
    assert.equal(result.note?.text.includes('SECRET-WORD-123'), false)
    assert.ok(r.logs.some((line) => line.includes('MCP 配置未修改')))
    // 坏文件原样，settings.json 里已经没有账号的 key。
    assert.equal(readFileSync(r.claudeJsonPath, 'utf8'), '{"mcpServers": {"zread": {"key": "SECRET-WORD-123"')
    assert.equal(readFileSync(r.settingsPath, 'utf8').includes(FAKE_KEYS.current), false)
  } finally {
    r.close()
  }
  const missing = rig()
  try {
    // 根本没有 ~/.claude.json：也只影响 MCP。
    rmSync(missing.claudeJsonPath)
    const result = await missing.control.start()
    assert.equal(result.note?.text, '模型请求已经过中转，但 MCP 仍直连智谱（~/.claude.json 不存在）')
    assert.equal(existsSync(missing.claudeJsonPath), false)
  } finally {
    missing.close()
  }
})

test('暂停：两个文件写回直连，key 用排头那个号的；备份还是接管以前那一份', async () => {
  const r = rig()
  try {
    await r.control.start()
    assert.deepEqual(await r.control.pause(), PAUSED)
    assert.equal(r.world.mode, 'paused')
    assert.equal(envOf(r.settingsPath).ANTHROPIC_BASE_URL, DIRECT)
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, FAKE_KEYS.a)
    // 文件的顶层还是原来那几个键，只是里面的内容换了。
    assert.deepEqual(
      Object.keys(readJson(r.claudeJsonPath) as object),
      Object.keys(JSON.parse(claudeJsonText(FAKE_KEYS.current)) as object)
    )
    const servers = mcps(r.claudeJsonPath)
    assert.equal(servers.zread?.url, 'https://open.bigmodel.cn/api/mcp/zread/mcp')
    assert.equal(servers['web-reader']?.url, 'https://open.bigmodel.cn/api/mcp/web_reader/mcp')
    assert.equal(servers['web-search-prime']?.url, 'https://open.bigmodel.cn/api/mcp/web_search_prime/mcp')
    for (const name of ['zread', 'web-reader', 'web-search-prime']) assert.equal(servers[name]?.headers?.Authorization, `Bearer ${FAKE_KEYS.a}`)
    assert.deepEqual(servers['zai-mcp-server']?.env, { Z_AI_API_KEY: FAKE_KEYS.a })
    assert.equal(readFileSync(r.settingsPath, 'utf8'), settingsText(FAKE_KEYS.a))
    assert.equal(readFileSync(r.claudeJsonPath, 'utf8').includes(TOKEN), false)
    assert.equal(readFileSync(r.settingsPath + BACKUP_SUFFIX, 'utf8'), settingsText(FAKE_KEYS.current))
    assert.equal(readFileSync(r.claudeJsonPath + BACKUP_SUFFIX, 'utf8'), claudeJsonText(FAKE_KEYS.current))
    // 暂停以后再接管、再暂停，结果一样。
    await r.control.start()
    assert.deepEqual(await r.control.pause(), PAUSED)
    assert.equal(readFileSync(r.settingsPath, 'utf8'), settingsText(FAKE_KEYS.a))
  } finally {
    r.close()
  }
})

test('暂停时列表里没有带 key 的号：用备份里原来的 key；连备份也没有就停下来，让人先处理', async () => {
  const r = rig()
  try {
    await r.control.start()
    r.world.account = false
    assert.deepEqual(await r.control.pause(), PAUSED)
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, FAKE_KEYS.current)
    r.world.account = true
    await r.control.start()
    r.world.account = false
    rmSync(r.settingsPath + BACKUP_SUFFIX)
    await assert.rejects(r.control.pause(), /列表中没有已配置 API Key 的账号，无法确定写回配置的 API Key。请先添加账号再暂停/)
    // 还在接管中，文件没动。
    assert.equal(r.world.mode, 'on')
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, TOKEN)
  } finally {
    r.close()
  }
})

test('配置被切到别家以后点暂停：文件不动，只是不再管它', async () => {
  const r = rig()
  try {
    await r.control.start()
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.c, OTHER))
    const claudeBefore = readFileSync(r.claudeJsonPath, 'utf8')
    assert.deepEqual(await r.control.pause(), { ...PAUSED, pointsTo: 'other', host: 'api.other-vendor.example' })
    assert.equal(readFileSync(r.settingsPath, 'utf8'), settingsText(FAKE_KEYS.c, OTHER))
    assert.equal(readFileSync(r.claudeJsonPath, 'utf8'), claudeBefore)
    assert.equal(r.world.mode, 'paused')
  } finally {
    r.close()
  }
})

test('没接管、或者暂停着的时候，文件怎么变都不动它', async () => {
  const r = rig()
  try {
    await r.control.init()
    // 没接管过就点暂停：不算出错，也没什么可暂停的。
    assert.deepEqual(await r.control.pause(), PAUSED)
    assert.equal(readFileSync(r.settingsPath, 'utf8'), settingsText(FAKE_KEYS.current))
    assert.equal(existsSync(r.settingsPath + BACKUP_SUFFIX), false)
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.a))
    assert.equal(await r.control.tick(), false)
    assert.equal(readFileSync(r.settingsPath, 'utf8'), settingsText(FAKE_KEYS.a))
    await r.control.start()
    await r.control.pause()
    // 暂停期间有人把 settings.json 改了：不重新接管。
    await sleep(20)
    const written = statSync(r.settingsPath).mtimeMs
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.c))
    assert.equal(await r.control.tick(), false)
    assert.equal(readFileSync(r.settingsPath, 'utf8'), settingsText(FAKE_KEYS.c))
    assert.equal(r.world.mode, 'paused')
    // 再点接管才管。
    assert.deepEqual(await r.control.start(), TAKEN)
    assert.equal(r.world.mode, 'on')
    assert.ok(statSync(r.settingsPath).mtimeMs >= written)
    assert.deepEqual(r.notes, [])
  } finally {
    r.close()
  }
})

test('接管期间 settings.json 被改回直连：自动重新接管，弹一次提醒', async () => {
  const r = rig()
  try {
    await r.control.start()
    // 用户在 CC Switch 里切了号：settings.json 被写成直连，带别的 key。
    await sleep(20)
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.c))
    assert.equal(await r.control.tick(), true)
    assert.deepEqual(r.control.status(), { ...TAKEN, note: { tone: 'info', text: RETAKEN } })
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, TOKEN)
    assert.equal(envOf(r.settingsPath).ANTHROPIC_BASE_URL, `${PROXY}/api/anthropic`)
    assert.deepEqual(r.notes, [RETAKEN])
    // 文件没再变：下一轮什么都不做。
    assert.equal(await r.control.tick(), false)
    // 10 分钟内又被改回去：照样接管，但不再弹。
    await sleep(20)
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.a))
    await r.control.tick()
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, TOKEN)
    assert.equal(r.notes.length, 1)
    // 备份没被动过，还是接管以前那一份。
    assert.equal(readFileSync(r.settingsPath + BACKUP_SUFFIX, 'utf8'), settingsText(FAKE_KEYS.current))
  } finally {
    r.close()
  }
})

test('接管期间 MCP 被改回直连：自动改回中转，只在面板上说明，不弹提醒', async () => {
  const r = rig()
  try {
    await r.control.start()
    await sleep(20)
    // Claude Code 也在改这个文件（启动次数加了一）。
    const edited = readJson(r.claudeJsonPath) as { numStartups: number; mcpServers: Record<string, Server> }
    edited.numStartups = 13
    edited.mcpServers.zread = { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/zread/mcp', headers: { Authorization: `Bearer ${FAKE_KEYS.c}` } }
    edited.mcpServers['web-reader'] = { ...edited.mcpServers['web-reader']!, headers: { Authorization: 'Bearer 别人的口令' } }
    writeFileSync(r.claudeJsonPath, JSON.stringify(edited, null, 2) + '\n')
    assert.equal(await r.control.tick(), true)
    const after = mcps(r.claudeJsonPath)
    assert.equal(after.zread?.url, `${PROXY}/api/mcp/zread/mcp`)
    assert.equal(after.zread?.headers?.Authorization, `Bearer ${TOKEN}`)
    assert.equal(after['web-reader']?.headers?.Authorization, `Bearer ${TOKEN}`)
    // Claude Code 自己写的那一项留着。
    assert.equal((readJson(r.claudeJsonPath) as { numStartups: number }).numStartups, 13)
    const explained = 'zread、web-reader 的配置已恢复为直连，插件已改回经过中转。'
    assert.deepEqual(r.control.status(), { ...TAKEN, note: { tone: 'info', text: explained } })
    assert.deepEqual(r.notes, [])
    // 再被改回去（Claude Code 每次启动都会写这个文件）：照样改回来。
    await sleep(20)
    edited.mcpServers['web-reader'] = { ...edited.mcpServers['web-reader']!, headers: { Authorization: `Bearer ${TOKEN}` } }
    edited.mcpServers.zread = { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/zread/mcp', headers: {} }
    writeFileSync(r.claudeJsonPath, JSON.stringify(edited, null, 2) + '\n')
    await r.control.tick()
    assert.equal(mcps(r.claudeJsonPath).zread?.url, `${PROXY}/api/mcp/zread/mcp`)
    assert.deepEqual(r.control.status().note, { tone: 'info', text: 'zread 的配置已恢复为直连，插件已改回经过中转。' })
  } finally {
    r.close()
  }
})

test('接管期间配置被切到别家：不动它；切回智谱以后自动重新接管', async () => {
  const r = rig()
  try {
    await r.control.start()
    await sleep(20)
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.c, OTHER))
    assert.equal(await r.control.tick(), true)
    assert.deepEqual(r.control.status(), { active: false, mode: 'on', pointsTo: 'other', host: 'api.other-vendor.example', strayMcps: [], note: null })
    // 一直是别家：文件不动，也不再读。
    assert.equal(await r.control.tick(), false)
    assert.equal(readFileSync(r.settingsPath, 'utf8'), settingsText(FAKE_KEYS.c, OTHER))
    assert.deepEqual(r.notes, [])
    // 切回智谱。
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.b))
    await r.control.tick()
    assert.deepEqual(r.control.status(), { ...TAKEN, note: { tone: 'info', text: RETAKEN } })
    assert.deepEqual(r.notes, [RETAKEN])
  } finally {
    r.close()
  }
})

test('自动重新接管没成：面板上挂红字、弹提醒、记日志；能写了以后下一轮就接管回来', async () => {
  const r = rig()
  try {
    await r.control.start()
    await sleep(20)
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.c))
    // Windows 上只读的文件换不掉；别的系统上只读的目录里建不了文件。
    const locked = process.platform === 'win32' ? r.settingsPath : dirname(r.settingsPath)
    chmodSync(locked, 0o500)
    let failedText = ''
    try {
      await r.control.tick()
      const note = r.control.status().note
      assert.equal(note?.tone, 'danger')
      assert.match(note?.text ?? '', /配置已恢复为直连，插件自动重新接管失败：.*无法写入/)
      failedText = note?.text ?? ''
      assert.deepEqual(r.notes, [failedText])
      // 日志里先是接管时那一行，然后是这条。
      assert.deepEqual(r.logs.slice(1), [failedText])
      assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, FAKE_KEYS.c)
      // 没恢复好：文件没变也每一轮都再试（还会再报，但提醒 10 分钟内不重复）。
      await r.control.tick()
      assert.equal(r.notes.length, 1)
      assert.equal(r.logs.length, 3)
    } finally {
      chmodSync(locked, 0o700)
    }
    await r.control.tick()
    assert.deepEqual(r.control.status(), { ...TAKEN, note: { tone: 'info', text: RETAKEN } })
    // 成功了的这条提醒照常弹。
    assert.deepEqual(r.notes, [failedText, RETAKEN])
  } finally {
    r.close()
  }
})

test('后台程序重启以后还记得在接管：一起来看一眼文件，被改回去了就接着接管', async () => {
  const r = rig()
  try {
    await r.control.start()
    // 重启前有人把 settings.json 改回了直连。
    await sleep(20)
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.c))
    const restarted = r.restart()
    await restarted.init()
    assert.deepEqual(restarted.status(), { ...TAKEN, note: { tone: 'info', text: RETAKEN } })
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, TOKEN)
    assert.deepEqual(r.notes, [RETAKEN])
    // 文件好好的时候重启：看一眼就完，什么都不写。
    const written = statSync(r.settingsPath).mtimeMs
    const again = r.restart()
    await again.init()
    assert.deepEqual(again.status(), TAKEN)
    assert.equal(statSync(r.settingsPath).mtimeMs, written)
    assert.equal(r.notes.length, 1)
    // 暂停着的时候重启：记得是暂停的，不去动文件。
    await restarted.pause()
    const paused = r.restart()
    await paused.init()
    assert.deepEqual(paused.status(), PAUSED)
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, FAKE_KEYS.a)
    assert.equal(r.notes.length, 1)
  } finally {
    r.close()
  }
})

test('中转还没在听时不自动接管（后台程序刚起来、端口还没占上就是这时候），在听了的下一轮才接管', async () => {
  const r = rig()
  try {
    await r.control.start()
    await sleep(20)
    writeFileSync(r.settingsPath, settingsText(FAKE_KEYS.c))
    r.world.listening = false
    await r.restart().init()
    assert.equal(readFileSync(r.settingsPath, 'utf8'), settingsText(FAKE_KEYS.c))
    assert.deepEqual(r.notes, [])
    // 中转在听了：这一轮就接管回来。
    r.world.listening = true
    await r.control.tick()
    assert.equal(envOf(r.settingsPath).ANTHROPIC_AUTH_TOKEN, TOKEN)
    assert.deepEqual(r.notes, [RETAKEN])
  } finally {
    r.close()
  }
})
