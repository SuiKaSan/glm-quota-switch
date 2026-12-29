// 用临时配置起真实的 Claude Code 会话，测第 3 步「接管」要靠的两件事。
//   mcp     配置一开始就是接管以后的样子：临时 settings.json 指向中转，临时 .claude.json 里四个智谱 MCP 也指向中转。
//           让会话把四个 MCP 各调一次，看请求是不是都经过中转、成不成。
//   switch  会话先用智谱直连。跑到一半把临时 settings.json 改成接管的样子，再改成暂停的样子，
//           看正在跑的会话后面的请求走哪里、成不成。
//
//   node --no-warnings scripts/verify-takeover-live.mjs             都跑
//   node --no-warnings scripts/verify-takeover-live.mjs --only mcp
//   node --no-warnings scripts/verify-takeover-live.mjs --image <图片路径>   自己给一张带字的图，默认临时生成一张
//
// 不改 ~/.claude 下面的任何文件。Claude Code 用一个临时的配置目录（CLAUDE_CONFIG_DIR），环境变量里不带 ANTHROPIC_*，
// 地址和 token 都从临时 settings.json 里读，和真实使用时一样。
// 会花一点额度：十来个请求，每个几千到一万多 token。要先把插件加载进 Orca。
// 直连那一步要用真的 key，它写在临时目录的 settings.json 里，跑完整个临时目录删掉。全程不打印 key 和本地口令。
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { sleep } from './accounts.mjs'
import { localToken } from './capture-proxy.mjs'

const CLAUDE_EXE = 'C:/Program Files/nodejs/node_modules/@anthropic-ai/claude-code/bin/claude.exe'
const PROXY = 'http://127.0.0.1:15730'
const DIRECT = 'https://open.bigmodel.cn/api/anthropic'
const PLUGIN = 'local.glm-quota-switch'
/** 测的四个 MCP 工具。会话里不带别的工具，请求小一些。 */
const MCP_TOOLS = [
  'mcp__web-search-prime__web_search_prime',
  'mcp__web-reader__webReader',
  'mcp__zread__search_doc',
  'mcp__zai-mcp-server__extract_text_from_screenshot'
]

const args = process.argv.slice(2)
const onlyAt = args.indexOf('--only')
const only = onlyAt < 0 ? undefined : new Set(args[onlyAt + 1].split(','))
const want = (name) => !only || only.has(name)
const imageAt = args.indexOf('--image')
const givenImage = imageAt < 0 ? undefined : args[imageAt + 1]

const token = localToken()
/** 用户真的 settings.json 里的 env。里面有真的 key 和模型名，照它抄。 */
const realSettings = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8'))
const realEnv = realSettings.env ?? {}
const realKey = String(realEnv.ANTHROPIC_AUTH_TOKEN ?? '').trim()
const secrets = [token, realKey]

/** 打印以前把 key 和口令抹掉：已知的两个原值，加上长得像它们的串。账号名字里带手机号，7 位以上的数字串也抹掉。 */
function scrub(text) {
  let out = String(text)
  for (const secret of secrets) if (secret) out = out.split(secret).join('<隐藏>')
  return out.replace(/[0-9a-f]{32}\.[A-Za-z0-9]{16}/g, '<隐藏>').replace(/\b[0-9a-f]{64}\b/g, '<隐藏>').replace(/\d{7,}/g, '<数字串>')
}
const say = (text = '') => console.log(scrub(text))

function pluginRequest(name) {
  const out = execFileSync('orca', ['plugin', 'dev', 'request', PLUGIN, name, '--json'], {
    encoding: 'utf8',
    shell: true,
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  return JSON.parse(out).result.result
}

/** 只留系统自己要用的环境变量。不带任何 ANTHROPIC_*，地址和 token 只能从临时 settings.json 里来。 */
const SYSTEM_VARS = new Set([
  'systemroot', 'path', 'temp', 'tmp', 'userprofile', 'appdata', 'localappdata', 'homedrive', 'homepath', 'comspec', 'pathext',
  'programfiles', 'programdata', 'windir', 'number_of_processors', 'processor_architecture', 'os', 'lang', 'tz', 'username'
])
function sessionEnv(configDir) {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) if (SYSTEM_VARS.has(name.toLowerCase())) env[name] = value
  env.CLAUDE_CONFIG_DIR = configDir
  return env
}

const withProxy = { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
/** 三种状态下的 settings.json，和插件写出来的一样（见 src/takeover.ts）。 */
const directSettings = () => ({ env: { ...realEnv, ...withProxy }, permissions: { allow: [] } })
const takenSettings = () => ({
  env: { ...realEnv, ...withProxy, ANTHROPIC_BASE_URL: `${PROXY}/api/anthropic`, ANTHROPIC_AUTH_TOKEN: token },
  permissions: { allow: MCP_TOOLS }
})
/** 暂停以后：地址写回智谱，token 换成排头那个号的 key。这里用用户现在在用的那个号的 key。 */
const pausedSettings = () => ({ env: { ...realEnv, ...withProxy, ANTHROPIC_BASE_URL: DIRECT, ANTHROPIC_AUTH_TOKEN: realKey }, permissions: { allow: [] } })

/** 接管以后的 .claude.json：四个智谱 MCP 指向中转，认证换成本地口令。 */
function takenClaudeJson() {
  const http = (name) => ({ type: 'http', url: `${PROXY}/api/mcp/${name}/mcp`, headers: { Authorization: `Bearer ${token}` } })
  return {
    mcpServers: {
      zread: http('zread'),
      'web-reader': http('web_reader'),
      'web-search-prime': http('web_search_prime'),
      'zai-mcp-server': {
        type: 'stdio',
        command: 'cmd',
        args: ['/c', 'npx', '-y', '@z_ai/mcp-server'],
        env: { Z_AI_API_KEY: token, Z_AI_BASE_URL: `${PROXY}/api/paas/v4/` }
      }
    }
  }
}

const writeJson = (path, value) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`)

/**
 * 起一个内层的 Claude Code，一行一行读它输出的事件，回答完了才结束。
 * onEvent 收到每一条事件，返回的时间是相对会话启动过了多少毫秒。
 */
function startSession({ configDir, cwd, prompt, tools, allowed, onEvent, limitMs = 240000 }) {
  const argv = ['-p', prompt, '--output-format', 'stream-json', '--verbose']
  // tools 传空串是一个内置工具都不带，MCP 工具照常。
  if (tools !== undefined) argv.push('--tools', tools)
  if (allowed) argv.push('--allowedTools', allowed)
  const started = performance.now()
  const child = spawn(CLAUDE_EXE, argv, { cwd, env: sessionEnv(configDir), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const state = { out: '', err: '', code: null, ms: 0, events: 0, at: () => Math.round(performance.now() - started) }
  child.stderr.on('data', (chunk) => (state.err += chunk))
  let buffer = ''
  let badLines = 0
  child.stdout.on('data', (chunk) => {
    state.out += chunk
    buffer += chunk
    let index
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index)
      buffer = buffer.slice(index + 1)
      if (line.trim() === '') continue
      let event
      try {
        event = JSON.parse(line)
      } catch {
        badLines += 1
        continue
      }
      state.events += 1
      try {
        onEvent(event, state.at())
      } catch (error) {
        say(`  （处理事件出错：${error.message}）`)
      }
    }
  })
  state.badLines = () => badLines
  const timer = setTimeout(() => {
    say(`  ${state.at()}ms 超时了，把它杀掉`)
    child.kill()
  }, limitMs)
  state.finished = new Promise((resolve) => {
    child.on('close', (code) => {
      clearTimeout(timer)
      state.code = code
      state.ms = state.at()
      resolve(state)
    })
  })
  return state
}

const textOf = (content) =>
  (Array.isArray(content) ? content : [content])
    .map((block) => (typeof block === 'string' ? block : block?.type === 'text' ? block.text : ''))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()

/** 把一个会话的事件打成几行人看得懂的话。返回收到的消息数（每条消息对应一次成功的模型请求）。 */
function narrate(prefix) {
  const messages = new Set()
  let toolUses = 0
  return {
    onEvent: (event, at) => {
      if (event.type === 'system' && event.subtype === 'init') {
        const servers = (event.mcp_servers ?? []).map((server) => `${server.name}:${server.status}`).join('、') || '没有'
        say(`  +${at}ms 启动：模型 ${event.model}，工具 ${(event.tools ?? []).length} 个，MCP：${servers}`)
      } else if (event.type === 'assistant' && event.message) {
        messages.add(event.message.id ?? `n${messages.size}`)
        for (const block of event.message.content ?? []) {
          if (block.type === 'tool_use') {
            toolUses += 1
            say(`  +${at}ms 模型要调工具：${block.name} ${JSON.stringify(block.input ?? {}).slice(0, 140)}`)
          } else if (block.type === 'text' && block.text.trim()) say(`  +${at}ms 模型说：${block.text.trim().slice(0, 200)}`)
        }
      } else if (event.type === 'user' && event.message) {
        for (const block of event.message.content ?? []) {
          if (block.type === 'tool_result') say(`  +${at}ms 工具返回${block.is_error ? '（出错）' : ''}：${textOf(block.content).slice(0, 220) || '（空）'}`)
        }
      } else if (event.type === 'result') {
        const usage = event.usage ?? {}
        say(`  +${at}ms 结束：${event.subtype}${event.is_error ? '，出错' : ''}，${event.num_turns} 轮，${event.duration_ms}ms；输入 ${usage.input_tokens}，输出 ${usage.output_tokens}，读到缓存 ${usage.cache_read_input_tokens}`)
        if (event.result) say(`  回答：${String(event.result).slice(0, 300)}`)
        for (const item of event.errors ?? []) say(`  错误：${typeof item === 'string' ? item : JSON.stringify(item)}`)
      } else if (event.type === 'system') {
        // thinking_tokens 一秒好几条，是给界面画进度用的，不记。
        if (event.subtype === 'thinking_tokens') return
        say(`  +${at}ms 系统：${event.subtype ?? ''} ${JSON.stringify(event).slice(0, 260)}`)
      } else if (event.type !== 'stream_event') {
        say(`  +${at}ms ${event.type}：${JSON.stringify(event).slice(0, 260)}`)
      }
    },
    count: () => ({ messages: messages.size, toolUses })
  }
}

/** 这一段时间里经过中转的请求。 */
function proxyLog(since) {
  return pluginRequest('proxy.log').entries.filter((entry) => entry.at >= since - 500)
}
const printProxyLog = (entries, since) => {
  if (entries.length === 0) say('  这段时间没有请求经过中转。')
  for (const entry of entries) {
    say(`  +${((entry.at - since) / 1000).toFixed(1)}s ${entry.method} ${entry.path} → ${entry.status}，${entry.ms}ms，用的 ${entry.account ?? '没有号'}，试了 ${entry.attempts} 个号`)
  }
}

/** 临时生成一张带字的图，给视觉理解 MCP 读。 */
function makeImage(path) {
  const script = join(tmpdir(), 'glm-quota-switch-make-image.ps1')
  writeFileSync(
    script,
    [
      'param([string]$Target)',
      'Add-Type -AssemblyName System.Drawing',
      '$bmp = New-Object System.Drawing.Bitmap(360, 140)',
      '$g = [System.Drawing.Graphics]::FromImage($bmp)',
      '$g.Clear([System.Drawing.Color]::White)',
      '$g.TextRenderingHint = [System.Drawing.Text.TextRenderingHint]::AntiAlias',
      '$font = New-Object System.Drawing.Font("Arial", 40)',
      '$g.DrawString("GLM 12345", $font, [System.Drawing.Brushes]::Black, 12, 30)',
      '$g.Dispose()',
      '$bmp.Save($Target, [System.Drawing.Imaging.ImageFormat]::Png)',
      '$bmp.Dispose()'
    ].join('\n')
  )
  execFileSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-Target', path], { timeout: 30000 })
  rmSync(script, { force: true })
}

const info = pluginRequest('proxy.info')
if (!info.listening) throw new Error(`中转没在听：${info.error ?? '原因未知'}`)
say(`中转在听，端口 ${info.port}。Claude Code ${execFileSync(CLAUDE_EXE, ['--version'], { encoding: 'utf8' }).trim()}`)
say(`这次要跑：${['mcp', 'switch'].filter(want).join('、')}`)

const scratch = mkdtempSync(join(tmpdir(), 'glm-quota-switch-takeover-'))
say(`临时目录：${scratch}`)

try {
  if (want('mcp')) {
    console.log('\n=== mcp：配置一开始就是接管以后的样子，四个 MCP 各调一次')
    const configDir = join(scratch, 'mcp-config')
    const workDir = join(scratch, 'mcp-work')
    mkdirSync(configDir)
    mkdirSync(workDir)
    writeJson(join(configDir, 'settings.json'), takenSettings())
    writeJson(join(configDir, '.claude.json'), takenClaudeJson())
    const image = join(scratch, 'image.png')
    if (givenImage && existsSync(givenImage)) {
      writeFileSync(image, readFileSync(givenImage))
      say(`用给的图：${givenImage}`)
    } else {
      makeImage(image)
      say('临时生成了一张写着 GLM 12345 的图')
    }
    const story = narrate()
    const since = Date.now()
    const state = startSession({
      configDir,
      cwd: workDir,
      tools: '',
      allowed: MCP_TOOLS.join(','),
      prompt: [
        '按顺序调用下面四个工具各一次，等上一个返回了再调下一个。',
        '1. mcp__web-search-prime__web_search_prime：搜索“杭州 天气”。',
        '2. mcp__web-reader__webReader：读取 https://example.com 。',
        '3. mcp__zread__search_doc：在 express 的文档里搜 routing。',
        `4. mcp__zai-mcp-server__extract_text_from_screenshot：image_source 用 ${image}，把图里的文字原样读出来。`,
        '四个都调完以后，每个工具返回内容的前 80 个字符各占一行原样列出来，最后一行写“图里的文字是：…”，别的什么都不要说。'
      ].join('\n'),
      onEvent: story.onEvent
    })
    const done = await state.finished
    say(`\n  退出码 ${done.code}，一共 ${done.ms}ms；成功的模型请求 ${story.count().messages} 次，工具调用 ${story.count().toolUses} 次`)
    if (done.err.trim()) say(`  标准错误：${done.err.trim().slice(0, 500)}`)
    if (done.badLines() > 0) say(`  有 ${done.badLines()} 行输出不是 JSON`)
    if (done.code !== 0 && done.events === 0) say(`  输出开头：${done.out.slice(0, 500)}`)
    console.log('  这段时间经过中转的请求：')
    printProxyLog(proxyLog(since), since)
    say(`  临时配置目录里的文件：${readdirSync(configDir).join('、')}`)
  }

  if (want('switch')) {
    console.log('\n=== switch：会话先直连智谱，跑到一半改成接管，再改成暂停')
    const configDir = join(scratch, 'switch-config')
    const workDir = join(scratch, 'switch-work')
    mkdirSync(configDir)
    mkdirSync(workDir)
    const settingsPath = join(configDir, 'settings.json')
    writeJson(settingsPath, directSettings())
    say('  临时 settings.json 现在是智谱直连，带真的 key')
    const story = narrate()
    const since = Date.now()
    /** 模型发过工具调用的消息数。第一条以后改成接管，第二条以后改成暂停。 */
    let switched = 0
    /** 已经处理过的消息 id。 */
    const seen = new Set()
    const state = startSession({
      configDir,
      cwd: workDir,
      tools: 'Bash',
      allowed: 'Bash',
      onEvent: (event, at) => {
        story.onEvent(event, at)
        if (event.type === 'assistant' && (event.message?.content ?? []).some((block) => block.type === 'tool_use')) {
          // 第一条以后改成接管，第二条以后改成暂停，再往后不改了。同一条消息会分成几个事件发过来，别重复改。
          if (switched >= 2) return
          const already = (event.message?.content ?? []).some((block) => block.type === 'tool_use') && seen.has(event.message?.id)
          if (already) return
          if (event.message?.id) seen.add(event.message.id)
          switched += 1
          setTimeout(
            (step) => {
              writeJson(settingsPath, step === 1 ? takenSettings() : pausedSettings())
              say(`  +${state.at()}ms 【我把临时 settings.json 改成了${step === 1 ? '接管' : '暂停'}的样子】`)
            },
            1500,
            switched
          )
        }
      },
      limitMs: 200000,
      prompt: [
        '用 Bash 工具按顺序做三步。必须等上一步的命令跑完再做下一步，不要一次发多个工具调用。',
        '第一步：运行 sleep 20 。',
        '第二步：运行 sleep 20 。',
        '第三步：运行 echo done 。',
        '三步都做完以后只回复四个字：三步完成。'
      ].join('\n')
    })
    const done = await state.finished
    say(`\n  退出码 ${done.code}，一共 ${done.ms}ms；成功的模型请求 ${story.count().messages} 次，工具调用 ${story.count().toolUses} 次`)
    if (done.err.trim()) say(`  标准错误：${done.err.trim().slice(0, 500)}`)
    if (done.code !== 0 && done.events === 0) say(`  输出开头：${done.out.slice(0, 500)}`)
    console.log('  这段时间经过中转的请求：')
    printProxyLog(proxyLog(since), since)
  }
} finally {
  // 临时 settings.json 里有一份真的 key，用完就删。
  rmSync(scratch, { recursive: true, force: true })
  say(`\n临时目录删了：${existsSync(scratch) ? '没删掉，要手动删' : '删掉了'}`)
}
