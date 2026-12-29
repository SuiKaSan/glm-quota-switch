// 让真实的 Claude Code 会话经过中转，看它发的请求长什么样，测三件事，并量额度。
//   t0  经过中转直接发一个小请求，拿来对比
//   b1  Claude Code 空会话问一句，不带工具
//   b1w Claude Code 带全套默认工具问一句，请求大得多
//   b2  让它调一次 Bash 工具，看工具调用的来回
//   b3  它回答到一半时把它杀掉，看中转有没有及时掐断发给智谱的请求
//   b4  它回答到一半时让后台程序真的重启一次（往插件目录写一个标记文件），量中转断多久，看 Claude Code 会不会自己重试接上
//
//   node --no-warnings scripts/verify-claude.mjs                  都跑。量之前先等当前号的记账停下来，可能要等十几分钟
//   node --no-warnings scripts/verify-claude.mjs --only b1w,b2    只跑这几项
//   node --no-warnings scripts/verify-claude.mjs --no-wait        不等记账，只用来试通流程，这时量出来的额度不准
//
// 跑的时候别用同一个号发别的请求，否则量出来的额度会混进别的账。
// 不改 ~/.claude 下的任何文件：Claude Code 用一个临时的配置目录，地址和口令通过环境变量传进去。
// 会花当前账号的额度。Claude Code 的地址指向 scripts/capture-proxy.mjs 那一层，它记下请求的样子再转给中转。
import { execFile, execFileSync, spawn } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { quotaOf, readAccounts, sleep, used, waitStable } from './accounts.mjs'
import { localToken, startCapture } from './capture-proxy.mjs'

const CLAUDE_EXE = 'C:/Program Files/nodejs/node_modules/@anthropic-ai/claude-code/bin/claude.exe'
const PLUGIN_DIR = 'C:/code/glm-quota-switch'
const STAMP = join(PLUGIN_DIR, 'scripts', 'reload-stamp.txt')
const PROXY = 'http://127.0.0.1:15730'
const CAPTURE_PORT = 15731
const SHORT_PROMPT = '不要使用任何工具，只回复两个字：收到'
const LONG_PROMPT = '不要使用任何工具。从 1 数到 400，每个数单独一行，直接开始数。'
const args = process.argv.slice(2)
const noWait = args.includes('--no-wait')
const onlyAt = args.indexOf('--only')
const only = onlyAt < 0 ? undefined : new Set(args[onlyAt + 1].split(','))
const want = (name) => !only || only.has(name)
const token = localToken()
const current = readAccounts().find((account) => account.isCurrent)
if (!current) throw new Error('settings.json 里的 key 不在 CC Switch 的供应商里，查不到组织 ID 和项目 ID')

/** 只留系统自己要用的环境变量，免得把外层 Claude Code 和 Orca 的标记带进内层会话。 */
const SYSTEM_VARS = new Set([
  'systemroot', 'path', 'temp', 'tmp', 'userprofile', 'appdata', 'localappdata', 'homedrive', 'homepath', 'comspec', 'pathext',
  'programfiles', 'programdata', 'windir', 'number_of_processors', 'processor_architecture', 'os', 'lang', 'tz', 'username'
])

function sessionEnv(scratch) {
  const env = {}
  for (const [name, value] of Object.entries(process.env)) if (SYSTEM_VARS.has(name.toLowerCase())) env[name] = value
  // 模型映射照用户配置里的抄，只抄模型名。
  const userEnv = JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8')).env ?? {}
  for (const [name, value] of Object.entries(userEnv)) {
    if (name.startsWith('ANTHROPIC_DEFAULT_') || name === 'CLAUDE_CODE_AUTO_COMPACT_WINDOW') env[name] = String(value)
  }
  return {
    ...env,
    CLAUDE_CONFIG_DIR: join(scratch, 'config'),
    ANTHROPIC_BASE_URL: `http://127.0.0.1:${CAPTURE_PORT}/api/anthropic`,
    // 口令随便填，夹层会换成真的。万一地址没生效、请求直接发到智谱，这个假口令会被拒，不会花额度。
    ANTHROPIC_AUTH_TOKEN: 'capture',
    ANTHROPIC_MODEL: 'glm-5.4[1m]',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    API_TIMEOUT_MS: '3000000'
  }
}

/** 起一个内层的 Claude Code，回答完了才结束。 */
function startSession(env, cwd, { prompt, tools, allowed, format = 'json', limitMs = 240000 }) {
  const argv = ['-p', prompt, '--output-format', format]
  // tools 不传是全套默认工具，传空串是一个工具都不带。
  if (tools !== undefined) argv.push('--tools', tools)
  if (allowed) argv.push('--allowedTools', allowed)
  const started = performance.now()
  const child = spawn(CLAUDE_EXE, argv, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const state = { child, out: '', err: '', code: null, ms: 0 }
  child.stdout.on('data', (chunk) => (state.out += chunk))
  child.stderr.on('data', (chunk) => (state.err += chunk))
  const timer = setTimeout(() => {
    console.log('  超时了，把它杀掉')
    child.kill()
  }, limitMs)
  state.finished = new Promise((resolve) => {
    child.on('close', (code) => {
      clearTimeout(timer)
      state.code = code
      state.ms = Math.round(performance.now() - started)
      resolve(state)
    })
  })
  return state
}

function powershell(command) {
  return execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8', timeout: 30000 }).trim()
}

/** 后台程序进程现在到 443 端口的连接，按状态计数。 */
function connectionsToZhipu(pid) {
  return (
    powershell(
      `(Get-NetTCPConnection -OwningProcess ${pid} -RemotePort 443 -ErrorAction SilentlyContinue | Group-Object State | ForEach-Object { "$($_.Name)=$($_.Count)" }) -join ' '`
    ) || '没有'
  )
}

function proxyListening() {
  const out = execFileSync('orca', ['plugin', 'dev', 'request', 'local.glm-quota-switch', 'proxy.info', '--json'], {
    encoding: 'utf8',
    shell: true,
    timeout: 60000,
    stdio: ['ignore', 'pipe', 'ignore']
  })
  const info = JSON.parse(out).result.result
  return info.listening ? '在听' : `没在听：${info.error ?? '原因未知'}`
}

/** 敲一下中转的 /_ping，通不通。 */
async function ping() {
  try {
    return (await fetch(`${PROXY}/_ping`, { signal: AbortSignal.timeout(2000) })).ok
  } catch {
    return false
  }
}

/** 等中转重新在听。 */
async function waitListening() {
  for (let i = 0; i < 100 && !(await ping()); i += 1) await sleep(200)
}

const captureLines = []
const capture = await startCapture({
  log: (line) => {
    captureLines.push(line)
    console.log(`  夹层：${line}`)
  }
})

/** 等夹层看到智谱开始回下一条请求（收到 HTTP 200 的响应头）。被限速的 429 不算。 */
async function waitForStream(mark, timeoutMs) {
  const until = Date.now() + timeoutMs
  while (!captureLines.slice(mark).some((line) => /#\d+ ← HTTP 200/.test(line))) {
    if (Date.now() > until) throw new Error('夹层一直没等到智谱开始回答')
    await sleep(200)
  }
}

/** 读一次额度。要量的话先等记账停下来；noWait 时直接读。 */
async function reading(label, stableSeconds, maxSeconds) {
  if (noWait) return { quota: await quotaOf(current), stable: false, changes: 0, waitedMs: 0 }
  let changes = 0
  const moved = (before, after) => {
    changes += 1
    console.log(`  （${label}：记账还在到账，${used(before)} → ${used(after)}）`)
  }
  const result = await waitStable(current, { stableSeconds, maxSeconds, label, onChange: moved })
  console.log(`  ${label}：${used(result.quota)}，${result.stable ? '记账停稳了' : '等到头了还没停稳'}，中途到账 ${changes} 笔，等了 ${Math.round(result.waitedMs / 1000)} 秒`)
  return { ...result, changes }
}

const scratch = mkdtempSync(join(tmpdir(), 'glm-quota-switch-claude-'))
const workDir = join(scratch, 'work')
mkdirSync(workDir)
const env = sessionEnv(scratch)
console.log(`内层 Claude Code 的临时目录：${scratch}`)
console.log(`中转${proxyListening()}`)
const steps = ['t0', 'b1', 'b1w', 'b2', 'b3', 'b4'].filter(want)
console.log(`这次要跑：${steps.join('、')}${noWait ? '（不等记账）' : ''}`)

/** 这一窗里 Claude Code 用掉的 token 数，用来算每个 token 多少积分。 */
let usageNote = ''
function printJsonResult(state) {
  if (state.err.trim()) console.log(`  标准错误：${state.err.trim().slice(0, 400)}`)
  let json
  try {
    json = JSON.parse(state.out)
  } catch {
    console.log(`  标准输出不是 JSON：${state.out.slice(0, 400)}`)
    return
  }
  const usage = json.usage ?? {}
  console.log(`  回答：${JSON.stringify(String(json.result ?? '').slice(0, 80))}`)
  console.log(
    `  轮数 ${json.num_turns}，耗时 ${json.duration_ms}ms；输入 ${usage.input_tokens}，输出 ${usage.output_tokens}，读到缓存 ${usage.cache_read_input_tokens}，写缓存 ${usage.cache_creation_input_tokens}`
  )
  if (json.is_error) console.log(`  is_error：${JSON.stringify(json.subtype ?? true)}`)
  usageNote += `${usageNote ? '；' : ''}输入 ${usage.input_tokens} 输出 ${usage.output_tokens}`
}

const results = []
/** 一“窗”：先等记账停稳，做一件事，再等它停稳，两个读数一减就是这件事花的额度。 */
async function measured(label, run, tokens) {
  console.log(`\n=== ${label}`)
  usageNote = ''
  const before = await reading(`${label} 之前`, 60, 1200)
  await run()
  const after = await reading(`${label} 之后`, 45, 600)
  results.push({ label, delta: after.quota.five - before.quota.five, tokens: tokens ? tokens() : '' })
  console.log(
    `【${label}】额度 ${used(before.quota)} → ${used(after.quota)}：5 小时 +${after.quota.five - before.quota.five}，周 +${after.quota.week - before.quota.week}`
  )
}

try {
  if (want('t0') || want('b1')) {
    await measured('小请求和空会话', async () => {
      if (want('t0')) {
        console.log('\n--- t0 经过中转直接发一个小请求')
        const res = await fetch(`${PROXY}/api/anthropic/v1/messages`, {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
          body: JSON.stringify({ model: 'glm-5.4', max_tokens: 600, messages: [{ role: 'user', content: '只回复两个字：收到' }] }),
          signal: AbortSignal.timeout(120000)
        })
        const json = await res.json()
        console.log(`  HTTP ${res.status}，输入 ${json.usage?.input_tokens}，输出 ${json.usage?.output_tokens}`)
        usageNote += `直接发的小请求：输入 ${json.usage?.input_tokens} 输出 ${json.usage?.output_tokens}`
      }
      if (want('b1')) {
        console.log('\n--- b1 Claude Code 空会话问一句')
        const state = await startSession(env, workDir, { prompt: SHORT_PROMPT, tools: '' }).finished
        console.log(`  退出码 ${state.code}，${state.ms}ms`)
        printJsonResult(state)
      }
    }, () => usageNote)
  }

  if (want('b1w')) {
    await measured('Claude Code 带全套默认工具问一句', async () => {
      const state = await startSession(env, workDir, { prompt: SHORT_PROMPT }).finished
      console.log(`  退出码 ${state.code}，${state.ms}ms`)
      printJsonResult(state)
    }, () => usageNote)
  }

  const rest = ['b2', 'b3', 'b4'].filter(want)
  if (rest.length > 0) {
    await measured(`${rest.join('、')} 合在一起`, async () => {
      if (want('b2')) {
        console.log('\n--- b2 调一次 Bash 工具')
        const state = await startSession(env, workDir, {
          prompt: '用 Bash 工具运行 echo proxy-ok，然后把它的输出原样告诉我，别的什么都不要说。',
          tools: 'Bash',
          allowed: 'Bash'
        }).finished
        console.log(`  退出码 ${state.code}，${state.ms}ms`)
        printJsonResult(state)
      }

      if (want('b3')) {
        console.log('\n--- b3 回答到一半把 Claude Code 杀掉')
        const pid = powershell('(Get-NetTCPConnection -LocalPort 15730 -State Listen | Select-Object -First 1).OwningProcess')
        const mark = captureLines.length
        const state = startSession(env, workDir, { prompt: LONG_PROMPT, tools: '', format: 'text' })
        await waitForStream(mark, 90000)
        await sleep(3000)
        console.log(`  回答进行中：后台程序（PID ${pid}）到智谱的连接：${connectionsToZhipu(pid)}`)
        state.child.kill()
        await state.finished
        console.log('  把它杀了')
        for (const wait of [1000, 5000]) {
          await sleep(wait)
          console.log(`  杀后 ${Math.round(wait / 1000)} 秒，后台程序到智谱的连接：${connectionsToZhipu(pid)}`)
        }
      }

      if (want('b4')) {
        console.log('\n--- b4 回答到一半让后台程序真的重启一次')
        const mark = captureLines.length
        const state = startSession(env, workDir, { prompt: LONG_PROMPT, tools: '', format: 'text' })
        await waitForStream(mark, 90000)
        await sleep(2500)
        // 往插件目录写一个标记文件，Orca 发现文件变了会重启后台程序。每 100 毫秒敲一次中转，量它断多久。
        writeFileSync(STAMP, `验证“后台程序重启时在途的请求会怎样”留下的标记，可以删。${new Date().toISOString()}\n`)
        let firstFail = 0
        let back = 0
        for (let i = 0; i < 600 && !back; i += 1) {
          const ok = await ping()
          if (!ok) firstFail ||= Date.now()
          else if (firstFail) back = Date.now()
          await sleep(100)
        }
        console.log(firstFail ? `  中转断了 ${Math.round((back - firstFail) / 100) / 10} 秒` : '  中转一直没断：标记文件没触发重启')
        await state.finished
        const lines = state.out.split(/\r?\n/).filter((line) => line.trim() !== '')
        console.log(`  Claude Code 退出码 ${state.code}，一共 ${state.ms}ms，收到 ${lines.length} 行，最后一行是 ${JSON.stringify(lines.at(-1) ?? '')}`)
        if (state.err.trim()) console.log(`  标准错误：${state.err.trim().slice(0, 300)}`)
        // 删掉标记文件，Orca 会再重启一次。等中转重新在听。
        if (firstFail) await sleep(1500)
        rmSync(STAMP, { force: true })
        await waitListening()
        console.log(`  标记文件删了，中转现在${proxyListening()}`)
      }
    }, () => usageNote)
  }

  if (!noWait) {
    console.log('\n=== 汇总（5 小时额度这一档的读数）')
    for (const row of results) console.log(`  ${row.label}：+${row.delta} 积分${row.tokens ? `；${row.tokens}` : ''}`)
  }
} finally {
  await capture.close()
  console.log(`\n临时目录留着备查：${scratch}`)
}
