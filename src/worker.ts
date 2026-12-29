// 插件的后台程序：管账号和设置，定时查额度，按顺序选号开中转，回答面板的请求，更新状态栏，发通知。
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { AccountView, Failure, ProxyInfo, ProxyLogEntry, QuotaBand, ResetCard, State, SwitchEvent, Takeover } from './protocol'
import { readCcSwitch } from './ccswitch'
import { Control } from './control'
import { Poller } from './poller'
import { startProxy, type Candidate, type Send } from './proxy'
import { Selector, type Contender } from './selector'
import { DEFAULT_SETTINGS, Store } from './store'
import { fetchCards, fetchQuota, useResetCard, type ParsedQuota, type UseCardInput, type UseCardResult } from './zhipu'

const PORT = 15730
const STATUS_BAR_ID = 'quota'
const PANEL_ID = 'quota'
/** 清单里写的插件名。打开自己的面板时，靠它在 Orca 的插件列表里认出自己。 */
const PLUGIN_NAME = '智谱额度切换'
/** 在 Orca 里认不出自己时退回到开发插件的 key。 */
const FALLBACK_PLUGIN_KEY = 'local.glm-quota-switch'
const TOKEN_KEY = 'localToken'
const UPSTREAM = 'https://open.bigmodel.cn'
/** 现在中转用的 key 从哪儿来。 */
const KEY_SOURCE = '插件管理的账号，按使用顺序选用首个额度充足的账号'
/** 中转的请求记录最多留这么多行。 */
const LOG_LIMIT = 200
/** 换号记录最多留这么多条。 */
const SWITCH_LIMIT = 100
/** 额度用完的提醒，同一个号多久内不重复发。 */
const QUOTA_NOTICE_COOLDOWN_MS = 10 * 60 * 1000
const RETRY_MIN_MS = 2000
const RETRY_MAX_MS = 30000

/** 还没接管过，或者后台程序的存储读不出来时，给面板的接管状态。 */
const NOT_TAKEN_OVER: Takeover = { active: false, mode: 'off', pointsTo: 'unknown', host: '', strayMcps: [], note: null }

/** 测试可以改它：端口设成 0 让系统随便挑一个，查额度换成假的，关掉一启动就查。 */
export const runtimeOptions = {
  port: PORT,
  pollOnStart: true,
  fetchQuota: (key: string, orgId: string, projectId: string): Promise<ParsedQuota> => fetchQuota(key, orgId, projectId),
  fetchCards: (key: string, orgId: string, projectId: string): Promise<ResetCard[]> => fetchCards(key, orgId, projectId),
  /** 用一张重置卡。测试换成假的，或者接到假的 fetch 上，绝不连真的智谱。 */
  useCard: (key: string, orgId: string, projectId: string, card: UseCardInput): Promise<UseCardResult> => useResetCard(key, orgId, projectId, card),
  /** 用卡成功以后等这么久再重查额度和卡片，智谱记账要一点时间。官网的前端等 2 秒；测试里缩到几毫秒。 */
  settleMs: 2000,
  currentKey: (): string => readSettingsToken(),
  ccSwitchDb: (): string => join(homedir(), '.cc-switch', 'cc-switch.db'),
  /** Claude Code 的两个配置文件。测试把它们指到临时目录里去，不碰真的。 */
  settingsFile: (): string => join(homedir(), '.claude', 'settings.json'),
  claudeJsonFile: (): string => join(homedir(), '.claude.json'),
  /** 接管期间多久看一眼这两个文件。 */
  controlPollMs: 5000,
  /** 中转发往智谱的那一下，还有两处等待的上限。测试里换成打到本机的假上游。 */
  send: undefined as Send | undefined,
  headersTimeoutMs: undefined as number | undefined,
  firstChunkTimeoutMs: undefined as number | undefined
}

type Tone = 'neutral' | 'success' | 'warning' | 'danger'

let api: OrcaWorkerApi | undefined
/** 每次启动或停止加一，启动途中被停掉的那一次靠它认出来。 */
let generation = 0
let server: Server | undefined
let listening = false
let port: number = PORT
let listenError: string | null = null
let retryTimer: ReturnType<typeof setTimeout> | undefined
let retryDelay = RETRY_MIN_MS
/** 本地口令只生成或读取一次，之后的请求共用。 */
let tokenPromise: Promise<string> | undefined
/** 最近的请求记录，新的在后面。 */
const log: ProxyLogEntry[] = []
/** 最近的换号记录，新的在后面。 */
const switches: SwitchEvent[] = []
/** 上一次发“额度用完”提醒的时刻，按号的名字放。 */
const quotaNotices = new Map<string, number>()
let store: Store | undefined
let poller: Poller | undefined
let selector: Selector | undefined
/** 接管：改 Claude Code 的配置文件，盯着它们。 */
let control: Control | undefined
let controlTimer: ReturnType<typeof setInterval> | undefined
let changeTimer: ReturnType<typeof setTimeout> | undefined
let pluginKey: Promise<string> | undefined
/** 启动 orca 命令行要不要经过 shell，直接起不来以后改成走 shell。 */
let spawnUsesShell = false

function orca(): OrcaWorkerApi {
  if (!api) throw new Error('后台程序尚未启动')
  return api
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function settingsFile(): string {
  return runtimeOptions.settingsFile()
}

/** 写进配置文件的中转地址，结尾不带斜杠。 */
function proxyOrigin(): string {
  return `http://127.0.0.1:${listening ? port : PORT}`
}

/** ~/.claude/settings.json 里现在写的 token。文件读不出来会抛错。 */
function readSettingsToken(): string {
  const json = JSON.parse(readFileSync(settingsFile(), 'utf8')) as { env?: Record<string, unknown> }
  return String(json.env?.ANTHROPIC_AUTH_TOKEN ?? '').trim()
}

/** 同上，读不出来时当作空串。 */
async function currentToken(): Promise<string> {
  try {
    return runtimeOptions.currentKey()
  } catch {
    return ''
  }
}

/** 本地口令：Claude Code 和 MCP 拿它证明请求是本机发的。第一次用到时生成，存进加密存储。 */
async function createLocalToken(): Promise<string> {
  const host = orca()
  const encrypted = await host.secrets.get(TOKEN_KEY).catch(() => null)
  if (encrypted) return encrypted
  // 加密存储用不了的时候，上一个口令会留在普通存储里。
  const plain = await host.storage.get(TOKEN_KEY)
  if (typeof plain === 'string' && plain) return plain
  const created = randomUUID().replace(/-/g, '') + randomUUID().replace(/-/g, '')
  try {
    await host.secrets.set(TOKEN_KEY, created)
  } catch (error) {
    orca().log(`加密存储写不进本地口令（${message(error).split('\n')[0]}），改存普通存储`)
    await host.storage.set(TOKEN_KEY, created)
  }
  return created
}

function localToken(): Promise<string> {
  if (!tokenPromise) {
    tokenPromise = createLocalToken().catch((error: unknown) => {
      tokenPromise = undefined
      throw error
    })
  }
  return tokenPromise
}

function record(entry: ProxyLogEntry): void {
  log.push(entry)
  if (log.length > LOG_LIMIT) log.splice(0, log.length - LOG_LIMIT)
}

async function startListening(): Promise<void> {
  // deactivate 会在启动途中发生（比如刚启动就重载），结束后要认得出这种情况。
  const mine = generation
  try {
    const created = await startProxy({
      port: runtimeOptions.port,
      localToken,
      // 每个请求按选号给的顺序试：够线的按使用顺序在前，不够线的跟在后面，报错停用的排在最后。
      pick: async (): Promise<Candidate[]> => (await orderedPicks()).map(({ id, name, key }) => ({ id, name, key })),
      report: (id, outcome) => {
        if (!selector) return { moveOn: true, changed: false }
        const verdict = selector.report(id, outcome)
        // 有号被停用或者放回来了，面板和状态栏要跟着变。
        if (verdict.changed) background(changed())
        return verdict
      },
      onSwitch: (event) => {
        recordSwitch(event)
        postStateChanged()
      },
      onDone: (entry) => {
        record(entry)
        postStateChanged()
      },
      onError: (error) => orca().log(`中转服务器出错：${error.message}`),
      send: runtimeOptions.send,
      headersTimeoutMs: runtimeOptions.headersTimeoutMs,
      firstChunkTimeoutMs: runtimeOptions.firstChunkTimeoutMs
    })
    if (mine !== generation) {
      created.close()
      return
    }
    server = created
    const address = created.address()
    port = typeof address === 'object' && address ? address.port : runtimeOptions.port
    listening = true
    listenError = null
    retryDelay = RETRY_MIN_MS
    // 面板上“中转在启动”要变成“中转在听”。
    background(changed())
  } catch (error) {
    if (mine !== generation) return
    // 端口被占之类的事不该拖垮后台程序，记下来，过一会儿再试。
    server = undefined
    listening = false
    listenError = message(error).split('\n')[0]
    retryTimer = setTimeout(() => {
      void startListening()
    }, retryDelay)
    retryTimer.unref()
    retryDelay = Math.min(retryDelay * 2, RETRY_MAX_MS)
    background(changed())
  }
}

async function info(): Promise<ProxyInfo> {
  return { port, listening, error: listenError, upstream: UPSTREAM, keySource: KEY_SOURCE }
}

/** 参与选号的号：有 key 的才进来，带上最近一次的额度。 */
async function picks(): Promise<Contender[]> {
  if (!store) return []
  const snapshots = store.snapshots()
  const out: Contender[] = []
  for (const account of store.list()) {
    const key = await store.keyOf(account.id)
    if (key) out.push({ id: account.id, name: account.name, key, quota: snapshots[account.id] ?? null })
  }
  return out
}

/** 参与选号的号，排好顺序：排头的那个下一个请求会用。 */
async function orderedPicks(): Promise<Contender[]> {
  const contenders = await picks()
  return selector ? selector.order(contenders) : contenders
}

/**
 * 面板上看到的每个号。数组本身是存储顺序，面板按 rank 排成使用顺序：
 * 在用的号第一，接下来中转会用的号第二，以此类推。
 */
async function views(): Promise<AccountView[]> {
  if (!store) return []
  const snapshots = store.snapshots()
  const contenders = await picks()
  const order = await orderedPicks()
  const rankOf = new Map(order.map((item, index) => [item.id, index]))
  const nextId = order[0]?.id ?? null
  // 接管了，真正在用的是中转排头的那个号。没接管时 Claude Code 直连，在用的是 settings.json 里的 key 对应的那个号。
  const takenOver = control?.status().active ?? false
  const direct = takenOver ? '' : await currentToken()
  const out: AccountView[] = []
  for (const [added, account] of store.list().entries()) {
    const contender = contenders.find((item) => item.id === account.id)
    const rank = rankOf.get(account.id)
    out.push({
      ...account,
      quota: snapshots[account.id] ?? null,
      inUse: takenOver ? account.id === nextId : contender !== undefined && contender.key === direct,
      next: account.id === nextId,
      skipped: contender ? (selector?.skipped(contender) ?? null) : null,
      // 中转用不上的号（没有 key 的）排在所有用得上的号后面，它们之间还是按存储顺序。
      rank: rank === undefined ? order.length + added : rank
    })
  }
  // 没接管时，在用的号可能不是中转排头的那个。把它提到第一，排在它前面的号各往后挪一位。
  const current = out.find((item) => item.inUse)
  if (current && current.rank !== 0) {
    for (const item of out) if (item.rank < current.rank) item.rank += 1
    current.rank = 0
  }
  return out
}

/** 中转换了一次号。记一笔。因为额度用完才换的，提醒用户，同一个号 10 分钟内只提醒一次。 */
function recordSwitch(event: SwitchEvent): void {
  switches.push(event)
  if (switches.length > SWITCH_LIMIT) switches.splice(0, switches.length - SWITCH_LIMIT)
  if (event.kind !== 'quota') return
  const now = Date.now()
  if (now - (quotaNotices.get(event.from) ?? 0) < QUOTA_NOTICE_COOLDOWN_MS) return
  if (quotaNotices.size > 50) quotaNotices.clear()
  quotaNotices.set(event.from, now)
  notify(`${event.from} 的额度已用完，请求已切换至 ${event.to}。`)
}

/** 一轮轮询查完：让报错停用的号按新读数归位；所有的号刚掉到线下时提醒一次。 */
async function afterPoll(): Promise<void> {
  if (!selector) return
  const contenders = await picks()
  const { allLow } = selector.afterPoll(contenders)
  if (!allLow) return
  const first = selector.order(contenders)[0]
  const line = store?.settings().thresholdPercent ?? DEFAULT_SETTINGS.thresholdPercent
  notify(`所有账号的额度均低于 ${line}%，当前使用剩余最多的${first ? ` ${first.name}` : ''}。`)
}

async function state(): Promise<State> {
  return {
    accounts: await views(),
    settings: store?.settings() ?? { ...DEFAULT_SETTINGS },
    proxy: await info(),
    takeover: control?.status() ?? NOT_TAKEN_OVER,
    switches: switches.slice(-30),
    log: log.slice(-50),
    poll: { startedAt: poller?.startedAt ?? null, finishedAt: poller?.finishedAt ?? null }
  }
}

const percent = (band: QuotaBand | null): string => (band ? `${Math.round(band.left * 100)}%` : '—')

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

function describe(account: AccountView): string {
  const quota = account.quota
  // 顺位不写（面板上已经不再有“下一顺位”），只写现在为什么不选它。
  const tail = account.skipped ? `（${SKIP_LABEL[account.skipped.kind]}）` : ''
  if (!quota) return `${account.name}：尚未查询额度${tail}`
  if (!quota.ok) return `${account.name}：额度查询失败（${quota.error ?? '原因未知'}）${tail}`
  return `${account.name}：5 小时 ${percent(quota.fiveHour)}，每周 ${percent(quota.week)}${tail}`
}

const SKIP_LABEL = { low: '额度不足', error: '异常停用', backoff: '暂时停用' } as const

/** 画出状态栏那一项：排在前面、正在用的那个号，和它两档的剩余。低于线变红，线的两倍以内变黄。 */
async function drawStatusBar(): Promise<void> {
  if (!api) return
  let text = '智谱额度：暂无账号'
  let tone: Tone = 'neutral'
  let tooltip = '请在面板中添加账号'
  const accounts = await views()
  if (accounts.length > 0 && store) {
    const threshold = store.settings().thresholdPercent / 100
    const current = accounts.find((account) => account.inUse)
    const quota = current?.quota
    const takeover = control?.status() ?? NOT_TAKEN_OVER
    const label = takeover.active ? '' : '未接管 '
    if (!current) {
      // 没接管，而 settings.json 里的 key 不在列表里，不知道该显示谁的额度。
      text = takeover.active ? '智谱额度 无可用账号' : '智谱额度 未接管，使用中的账号不在列表内'
    } else if (quota?.ok) {
      const lowest = Math.min(quota.fiveHour?.left ?? 1, quota.week?.left ?? 1)
      text = `智谱额度 ${label}${clip(current.name, 24)} ${percent(quota.fiveHour)}/${percent(quota.week)}`
      tone = lowest < threshold ? 'danger' : lowest < threshold * 2 ? 'warning' : 'success'
    } else {
      text = `智谱额度 ${label}${clip(current.name, 24)} ${quota ? '额度查询失败' : '尚未查询额度'}`
      tone = quota ? 'danger' : 'neutral'
    }
    tooltip = `${statusLine(takeover)}前一项为 5 小时额度，后一项为每周额度。\n${accounts.map(describe).join('\n')}`
  }
  try {
    await api.host.call('statusBar.update', { id: STATUS_BAR_ID, text: text.slice(0, 64), tone, tooltip: tooltip.slice(0, 256) })
  } catch (error) {
    api.log(`状态栏没更新成：${message(error)}`)
  }
}

/** 状态栏悬停时的第一行：没在走插件的话，说是因为什么。 */
function statusLine(takeover: Takeover): string {
  if (takeover.active) return ''
  if (takeover.mode !== 'on') return '未接管：Claude Code 当前直连智谱，请求不经过插件。\n'
  if (takeover.pointsTo === 'other') return `Claude Code 已切换至 ${takeover.host || '其他服务商'}，插件不会修改其配置。\n`
  return '配置未指向插件，插件正在将其改回。\n'
}

let statusBarQueue: Promise<void> = Promise.resolve()

/** 更新状态栏。前后两次排成一队，旧的不会盖住新的。 */
function updateStatusBar(): Promise<void> {
  const run = statusBarQueue.then(drawStatusBar, drawStatusBar)
  statusBarQueue = run.catch(() => undefined)
  return run
}

function notify(body: string): void {
  void orca()
    .host.call('notifications.show', { title: PLUGIN_NAME, body })
    .catch((error: unknown) => orca().log(`通知没发出去：${message(error)}`))
}

/** 告诉面板状态变了。一瞬间的多次变化并成一次。 */
function postStateChanged(): void {
  if (changeTimer) return
  changeTimer = setTimeout(() => {
    changeTimer = undefined
    try {
      orca().panels.post('state.changed', { at: Date.now() })
    } catch (error) {
      orca().log(`没通知到面板：${message(error)}`)
    }
  }, 150)
  changeTimer.unref()
}

/** 状态变了：更新状态栏，再让面板重新拉状态。 */
async function changed(): Promise<void> {
  await updateStatusBar()
  postStateChanged()
}

/** 跑一条命令，返回它的标准输出；失败就抛错。 */
function run(command: string, args: string[], shell = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 20000, windowsHide: true, shell }, (error, stdout) => {
      if (error) reject(new Error(message(error).split('\n')[0]))
      else resolve(String(stdout))
    })
  })
}

/** 跑 orca 命令行。直接起不来就改成经 shell 起。 */
async function orcaCli(args: string[]): Promise<string> {
  try {
    return await run('orca', args, spawnUsesShell)
  } catch (first) {
    if (spawnUsesShell) throw first
    spawnUsesShell = true
    return run('orca', args, true)
  }
}

/**
 * 在 Orca 的插件列表里认出自己，拿到自己的 key。
 * 开发插件的 key 是 local.<名字>，从目录装进来的不是，所以不能写死。
 */
async function findPluginKey(): Promise<string> {
  const parsed = JSON.parse(await orcaCli(['plugin', 'list', '--json'])) as unknown
  // Orca 1.4.324 回的是 { ok, result: { plugins: [...] } }，以前是 result 直接就是数组，两种都认。
  const result = (parsed as { result?: unknown } | null)?.result
  const candidates = [parsed, result, (result as { plugins?: unknown } | undefined)?.plugins]
  const list = candidates.find(Array.isArray) as unknown[] | undefined
  const mine = (list ?? []).find((item) => {
    const entry = item as { name?: unknown; panels?: { id?: string }[]; statusBarItems?: { id?: string }[] }
    return entry.name === PLUGIN_NAME && entry.panels?.some((panel) => panel.id === PANEL_ID) && entry.statusBarItems?.some((bar) => bar.id === STATUS_BAR_ID)
  }) as { pluginKey?: unknown } | undefined
  if (typeof mine?.pluginKey === 'string' && mine.pluginKey) return mine.pluginKey
  throw new Error('插件列表里没有它')
}

/** 让 Orca 在右侧栏打开本插件的面板。Orca 没有给插件提供直接打开的接口，只能去调命令行。 */
function openPanel(): Promise<string> {
  pluginKey ??= findPluginKey().catch((error: unknown) => {
    pluginKey = undefined
    orca().log(`没认出自己的插件 key（${message(error)}），先用开发插件的`)
    return FALLBACK_PLUGIN_KEY
  })
  return pluginKey.then((key) => orcaCli(['plugin', 'open', key, '--panel', PANEL_ID]))
}

/** 起一个还没人用的名字，比如“账号 3”。 */
function nextName(taken: Set<string>): string {
  for (let n = 1; ; n += 1) {
    const name = `账号 ${n}`
    if (!taken.has(name)) return name
  }
}

/** 插件自己起的默认名：账号 1、账号 2…… */
const DEFAULT_NAME = /^账号 \d+$/

/**
 * 从 CC Switch 导入。靠 key 认重，同一个 key 不导两遍。
 * 新导入的号用 CC Switch 里的名字。已经在列表里、名字还是插件起的“账号 N”的号，也换成 CC Switch 里的名字；用户自己改过的不动。
 */
async function importFromCcSwitch(): Promise<{ added: number; skipped: number; failed: number; renamed: number }> {
  if (!store) throw new Error('无法读取插件存储')
  const read = readCcSwitch(runtimeOptions.ccSwitchDb())
  const accounts = store.list()
  const taken = new Set(accounts.map((account) => account.name))
  const byKey = new Map<string, (typeof accounts)[number]>()
  for (const account of accounts) {
    const key = await store.keyOf(account.id)
    if (key) byKey.set(key, account)
  }
  let added = 0
  let skipped = 0
  let renamed = 0
  for (const provider of read.providers) {
    const existing = byKey.get(provider.key)
    if (existing) {
      skipped += 1
      // CC Switch 里的名字空着，或者已经被别的号用了，就不换。
      if (DEFAULT_NAME.test(existing.name) && provider.name && !taken.has(provider.name)) {
        // 只改名字：key 和两个 ID 传空的，等于不改。
        await store.saveAccount({ id: existing.id, name: provider.name, orgId: '', projectId: '' })
        taken.delete(existing.name)
        taken.add(provider.name)
        renamed += 1
      }
      continue
    }
    const name = provider.name && !taken.has(provider.name) ? provider.name : nextName(taken)
    taken.add(name)
    await store.saveAccount({ name, key: provider.key, orgId: provider.orgId, projectId: provider.projectId })
    added += 1
  }
  return { added, skipped, failed: read.missingIds, renamed }
}

/**
 * 手动切换：接下来用这个号。把它挪到使用顺序的最前面，够线的号里排最前的就是下一个请求用的。
 * 用不上的号（没有 key、额度不够线、报错停用中）切不过去。
 */
async function useAccount(id: string): Promise<void> {
  if (!store) throw new Error('无法读取插件存储')
  const view = (await views()).find((item) => item.id === id)
  if (!view) throw new Error('未找到该账号，可能已被删除')
  if (!view.hasKey) throw new Error('该账号尚未配置 API Key，无法切换')
  if (view.skipped) throw new Error(`该账号当前不可用，无法切换：${view.skipped.detail}`)
  await store.moveToFront(id)
}

/** 用卡排的队：前一张做完了才做下一张，同一个时间只调一次用卡接口。后台程序停掉时清空。 */
let cardQueue: Promise<unknown> = Promise.resolve()

function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = cardQueue.then(work, work)
  cardQueue = run.catch(() => undefined)
  return run
}

/** 用卡没成、又说不准这一张用没用掉时的回答。error 已经是一句完整的话，面板原样显示，不加“使用失败”。 */
interface UncertainUse {
  ok: false
  error: string
  uncertain: true
}

/**
 * 用卡前后重查这个号的额度和卡片。
 * 重查自己出错（比如读数存不下来）不能盖掉用卡的结果：卡已经用掉了，面板上再写“使用失败”就错了。出错只记日志。
 */
async function refreshQuietly(id: string): Promise<void> {
  try {
    await poller?.refresh(id)
  } catch (error) {
    orca().log(`用卡前后重查额度出错：${message(error).split('\n')[0]}`)
  }
}

/**
 * 用这个号的一张重置卡。面板传来的是卡片列表里那一张的编号。
 * 调用以前先重新查一遍列表：那一张可能刚在别处用掉了，或者过期了，不在了就不调用。
 * 再查一遍额度：面板上的是上一轮的读数，这一档可能刚好重置了，已经用不着卡，用了就是白用一张。
 * 成了等一会儿再重查这个号的额度和卡片；没成也重查一遍，让人看到现在的卡片。
 * 连不上、超时，或者智谱没有明确回一句没成的时候，这一张用没用掉说不准：不重试，不抛错，
 * 回一个带 uncertain 的回答，让面板提醒人去看重查以后的列表。
 */
async function useCard(id: string, recordId: string | number): Promise<{ ok: true; tier: ResetCard['tier'] } | UncertainUse> {
  return oneAtATime(async () => {
    const current = store
    if (!current) throw new Error('无法读取插件存储')
    const account = current.list().find((item) => item.id === id)
    if (!account) throw new Error('未找到该账号，可能已被删除')
    const key = await current.keyOf(id)
    if (!key) throw new Error('该账号尚未配置 API Key，无法使用重置卡')
    if (!account.orgId || !account.projectId) throw new Error('尚未填写团队组织 ID 和团队项目 ID')
    let latest: ResetCard[]
    try {
      latest = await runtimeOptions.fetchCards(key, account.orgId, account.projectId)
    } catch (error) {
      // 最新的列表都查不到，就不敢调用。
      throw new Error(`使用前未能确认该重置卡是否可用：${message(error).split('\n')[0]}`)
    }
    const card = latest.find((item) => item.recordId === recordId)
    if (!card) {
      await refreshQuietly(id)
      throw new Error('该重置卡已不可用，列表已刷新')
    }
    let fresh: ParsedQuota
    try {
      fresh = await runtimeOptions.fetchQuota(key, account.orgId, account.projectId)
    } catch (error) {
      // 最新的额度都查不到，同样不敢调用。
      throw new Error(`使用前未能确认这一档的额度是否需要重置：${message(error).split('\n')[0]}`)
    }
    const band = fresh[card.tier]
    // 两个条件都看，和面板上“使用”能不能点是同一个规矩：总量是 0 时剩余比例算出来也是 0，可其实一点没用过。
    if (!band || band.used <= 0 || band.left >= 1) {
      await refreshQuietly(id)
      throw new Error(band ? '这一档的额度尚未使用，无需重置' : '该账号没有这一档额度，无需重置')
    }
    const result = await runtimeOptions.useCard(key, account.orgId, account.projectId, {
      tier: card.tier,
      recordId,
      grantType: card.grantType,
      // 每次调用一个新的编号。同一个编号重试智谱会当成同一次，这里不重试，所以用不上这一点。
      requestId: randomUUID()
    })
    if (!result.ok) {
      await refreshQuietly(id)
      if (!result.uncertain) throw new Error(result.reason)
      return {
        ok: false,
        uncertain: true,
        error: `未能确认这张卡是否已使用：${clip(result.reason, 200)}。已重新查询额度和重置卡，请以列表为准。`
      }
    }
    await new Promise<void>((resolve) => setTimeout(resolve, runtimeOptions.settleMs))
    await refreshQuietly(id)
    return { ok: true, tier: card.tier }
  })
}

/** 在后台做一件事，出了错只记日志，不让后台程序崩。 */
function background(work: Promise<unknown> | undefined): void {
  work?.catch((error: unknown) => orca().log(`后台任务出错：${message(error).split('\n')[0]}`))
}

/**
 * 回答面板的一个请求：没做成时不抛，回一个带原因的 Failure。
 * 后台程序抛出去的错到了面板只剩一句笼统的话（Invalid input 之类），写给人看的原因会丢。
 */
function reply<T extends object>(work: () => Promise<T>): Promise<T | Failure> {
  return work().catch((error: unknown) => {
    const reason = clip(message(error).split('\n')[0], 300)
    orca().log(`请求没做成：${reason}`)
    return { ok: false as const, error: reason }
  })
}

/** 面板发来的请求。 */
function registerRequests(workerApi: OrcaWorkerApi): void {
  const needStore = (): Store => {
    if (!store) throw new Error('无法读取插件存储，请重启 Orca 后重试')
    return store
  }

  workerApi.panels.handle('state.get', async () => state())

  workerApi.panels.handle('settings.save', (input) =>
    reply(async () => {
      const saved = await needStore().saveSettings(input)
      // 查额度的间隔可能改了，下一轮按新的间隔排。
      poller?.reschedule()
      await changed()
      return saved
    })
  )

  workerApi.panels.handle('accounts.save', (input) =>
    reply(async () => {
      const account = await needStore().saveAccount(input)
      // 额度在后台查，查完面板会收到状态变了的通知。不让人干等网络。
      background(poller?.refresh(account.id).then(() => changed()))
      await changed()
      const view = (await views()).find((item) => item.id === account.id)
      if (!view) throw new Error('刚存的账号找不到了')
      return view
    })
  )

  workerApi.panels.handle('accounts.remove', (input) =>
    reply(async () => {
      poller?.forget(input.id)
      selector?.forget(input.id)
      await needStore().removeAccount(input.id)
      await changed()
      return { ok: true as const }
    })
  )

  workerApi.panels.handle('accounts.use', (input) =>
    reply(async () => {
      await useAccount(input.id)
      await changed()
      return { ok: true as const }
    })
  )

  workerApi.panels.handle('cards.use', (input) =>
    reply(async () => {
      const outcome = await useCard(input.id, input.recordId)
      if (!outcome.ok) orca().log(`用卡结果说不准：${outcome.error}`)
      await changed()
      return outcome
    })
  )

  workerApi.panels.handle('accounts.import', () =>
    reply(async () => {
      const result = await importFromCcSwitch()
      // 新导入的号在后台查额度，查完面板会收到通知。
      if (result.added > 0) background(poller?.poll().then(() => changed()))
      await changed()
      return result
    })
  )

  workerApi.panels.handle('quota.refresh', () =>
    reply(async () => {
      await poller?.poll()
      await changed()
      return { ok: true as const }
    })
  )

  workerApi.panels.handle('takeover.start', () =>
    reply(async () => {
      if (!control) throw new Error('无法读取插件存储，请重启 Orca 后重试')
      const result = await control.start()
      await changed()
      return result
    })
  )

  workerApi.panels.handle('takeover.pause', () =>
    reply(async () => {
      if (!control) throw new Error('无法读取插件存储，请重启 Orca 后重试')
      const result = await control.pause()
      await changed()
      return result
    })
  )

  workerApi.panels.handle('proxy.info', async () => info())
  workerApi.panels.handle('proxy.log', async () => ({ entries: log.slice() }))
  // 开发期用：从命令行 `orca plugin dev request` 取口令去手测中转。
  workerApi.panels.handle('proxy.token', async () => ({ token: await localToken() }))
}

export default async function activate(workerApi: OrcaWorkerApi): Promise<void> {
  api = workerApi
  generation += 1
  tokenPromise = undefined
  pluginKey = undefined
  listenError = null
  log.length = 0
  switches.length = 0
  quotaNotices.clear()
  try {
    store = await Store.load(workerApi)
  } catch (error) {
    store = undefined
    workerApi.log(`插件的存储读不出来：${message(error)}`)
  }
  if (store) {
    selector = new Selector({
      thresholdPercent: () => store?.settings().thresholdPercent ?? DEFAULT_SETTINGS.thresholdPercent,
      now: Date.now
    })
    poller = new Poller({
      store,
      fetchQuota: (key, orgId, projectId) => runtimeOptions.fetchQuota(key, orgId, projectId),
      fetchCards: (key, orgId, projectId) => runtimeOptions.fetchCards(key, orgId, projectId),
      onPoll: ({ failed }) => {
        if (failed.length > 0) notify(`以下账号连续查询额度失败：${failed.join('、')}。请打开面板查看原因。`)
        background(afterPoll().then(() => changed()))
      }
    })
    if (runtimeOptions.pollOnStart) poller.start()
    control = new Control({
      settingsPath: runtimeOptions.settingsFile(),
      claudeJsonPath: runtimeOptions.claudeJsonFile(),
      proxyOrigin,
      listening: () => listening,
      hasAccount: async () => (await picks()).length > 0,
      token: localToken,
      directKey: async () => (await orderedPicks())[0]?.key ?? null,
      loadMode: async () => store?.takeoverMode() ?? 'off',
      saveMode: (mode) => {
        if (!store) throw new Error('无法读取插件存储')
        return store.saveTakeoverMode(mode)
      },
      notify,
      log: (line) => workerApi.log(line)
    })
    try {
      await control.init()
    } catch (error) {
      workerApi.log(`接管的状态没读出来：${message(error)}`)
    }
    // 接管期间盯着两个配置文件，被改回去就改回来。
    controlTimer = setInterval(() => background(control?.tick().then((moved) => (moved ? changed() : undefined))), runtimeOptions.controlPollMs)
    controlTimer.unref()
  }

  registerRequests(workerApi)

  // 状态栏那一项被点击时走这里。
  workerApi.commands.register('quota.open', async () => {
    try {
      await openPanel()
    } catch (error) {
      workerApi.log(`面板没打开：${message(error)}`)
    }
  })

  void startListening()
  await updateStatusBar()
  workerApi.log('后台程序启动了')
}

export async function deactivate(): Promise<void> {
  generation += 1
  poller?.stop()
  poller = undefined
  selector = undefined
  store = undefined
  if (controlTimer) clearInterval(controlTimer)
  controlTimer = undefined
  control = undefined
  if (retryTimer) clearTimeout(retryTimer)
  retryTimer = undefined
  if (changeTimer) clearTimeout(changeTimer)
  changeTimer = undefined
  statusBarQueue = Promise.resolve()
  cardQueue = Promise.resolve()
  listening = false
  const open = server
  server = undefined
  if (!open) return
  // Orca 最多等 2 秒。还在传的请求直接掐断，不然要等它们自己结束。
  open.closeAllConnections?.()
  await new Promise<void>((resolve) => {
    const wait = setTimeout(resolve, 500)
    open.close(() => {
      clearTimeout(wait)
      resolve()
    })
  })
}
