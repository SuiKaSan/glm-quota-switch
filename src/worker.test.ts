// 在 Node 里跑 src/worker.ts 的 activate(orca)，宿主用 orca/testing 的替身。
// 后半部分把中转接到本机的假智谱上，试选号和换号。
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { TestWorker } from 'orca/testing'
import type { AccountView, Failure, ResetCard, Settings, State } from './protocol'
import {
  FAKE_KEYS,
  byKey,
  cardsReply,
  ccSwitchConfig,
  ccSwitchMeta,
  claudeJsonText,
  closeServer,
  echoUpstream,
  failUpstreamWith,
  fakeHome,
  fakeUpstream,
  makeCcSwitchDb,
  settingsText,
  stubFetch,
  takeoverState,
  type Responder,
  type Seen
} from './test-helpers'
import * as main from './worker'
import { fetchCards, useResetCard, type ParsedQuota } from './zhipu'

/** 都是测试用的假 key。 */
const KEY_A = 'fake-key-aaaaaaaaaaaaaaaa'
/** 没被替换过的 fetch。wireCards 用它认出“忘了装假的 fetch”。 */
const nativeFetch = globalThis.fetch
const KEY_B = 'fake-key-bbbbbbbbbbbbbbbb'
const KEY_C = 'fake-key-cccccccccccccccc'
const IDS = { orgId: 'org-1', projectId: 'proj-1' }

// 别占着正式的 15730 端口，让系统随便挑一个；不查真的智谱，也不读真的配置文件。
main.runtimeOptions.port = 0
main.runtimeOptions.pollOnStart = false
// Claude Code 的两个配置文件指到临时目录里去，接管类的测试改的是假文件。
const home = fakeHome()
main.runtimeOptions.settingsFile = () => home.settingsPath
main.runtimeOptions.claudeJsonFile = () => home.claudeJsonPath
// 盯配置文件的间隔从 5 秒缩到 100 毫秒，测试里不用干等。
main.runtimeOptions.controlPollMs = 100
// “在用”的号按假的 settings.json 里现在写的 token 算，和真的后台程序一样。
main.runtimeOptions.currentKey = settingsToken

/** 假的 ~/.claude/settings.json 里现在写的 token。文件读不出来时是空串。 */
function settingsToken(): string {
  try {
    const json = JSON.parse(readFileSync(home.settingsPath, 'utf8')) as { env?: { ANTHROPIC_AUTH_TOKEN?: unknown } }
    return String(json.env?.ANTHROPIC_AUTH_TOKEN ?? '').trim()
  } catch {
    return ''
  }
}
// 测试绝不能真的连智谱。没接假上游的时候，发往上游的这一下直接报错。
const noRealUpstream = (): never => {
  throw new Error('测试没有接假上游，不许连真的智谱')
}
main.runtimeOptions.send = noRealUpstream
// 查重置卡也一样，起后台程序时才换成假的。
const noCards = (): never => {
  throw new Error('测试没有接假的，不许连真的智谱')
}
main.runtimeOptions.fetchCards = noCards
// 查额度也一样。起后台程序（start）时才换成假的；不起 start 直接装后台程序的测试要是查了额度，就在这里报错。
main.runtimeOptions.fetchQuota = noCards
// 用重置卡绝对不能连真的智谱：没接假的 fetch 时直接报错。用卡成功后等的 2 秒也缩到几毫秒。
const noUse = (): never => {
  throw new Error('测试没有接假的，不许连真的智谱')
}
main.runtimeOptions.useCard = noUse
main.runtimeOptions.settleMs = 5

function parsed(used5: number, usedWeek = used5 * 2): ParsedQuota {
  return {
    fiveHour: { usage: 15000, used: used5, left: (15000 - used5) / 15000, resetsAt: Date.now() + 2 * 3600_000 },
    week: { usage: 66000, used: usedWeek, left: (66000 - usedWeek) / 66000, resetsAt: Date.now() + 3 * 24 * 3600_000 }
  }
}

/** 三个号都够线的读数。 */
const fine = (): Promise<ParsedQuota> => Promise.resolve(parsed(2000))
/** 假的重置卡读数：一张 5 小时卡，20 小时后到期。到期时刻取整到秒，列表接口的回答里到期时间不带毫秒。 */
const CARDS: ResetCard[] = [{ tier: 'fiveHour', expiresAt: Math.floor(Date.now() / 1000) * 1000 + 20 * 3600_000, recordId: 1001, grantType: 'DIRECT' }]
const fakeCards = (): Promise<ResetCard[]> => Promise.resolve(CARDS)
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 起一个后台程序。查额度查到什么由 behaviour 定，查重置卡默认是假的。 */
async function start(behaviour: (key: string) => Promise<ParsedQuota> = fine, cards: () => Promise<ResetCard[]> = fakeCards): Promise<TestWorker> {
  main.runtimeOptions.fetchQuota = async (key) => behaviour(key)
  main.runtimeOptions.fetchCards = async () => cards()
  return mountWorker(main)
}

/** 一直等到 condition 说好了为止，最多等两秒。 */
async function waitUntil(condition: () => Promise<boolean>, what: string): Promise<void> {
  for (let i = 0; i < 100; i += 1) {
    if (await condition()) return
    await sleep(20)
  }
  assert.fail(`一直没等到：${what}`)
}

/** 等中转真的在听，返回它的状态。 */
async function waitListening(worker: TestWorker) {
  let info = await worker.request('proxy.info')
  await waitUntil(async () => {
    info = await worker.request('proxy.info')
    return info.listening
  }, info.error ?? '中转开始监听')
  return info
}

/** 后台程序做成了，取出它给的结果。 */
function done<T extends object>(reply: T | Failure): T {
  const bad = reply as Partial<Failure>
  assert.notEqual(bad.ok, false, bad.ok === false ? bad.error : undefined)
  return reply as T
}

/** 后台程序没做成，取出它写的原因。 */
function failed(reply: unknown): string {
  const bad = reply as Partial<Failure>
  assert.equal(bad.ok, false, '后台程序本该回答没做成')
  return String(bad.error)
}

/** 每个号现在的情况：名字、中转下一个请求会不会用它、为什么不选。 */
async function lineup(worker: TestWorker): Promise<(string | boolean | null)[][]> {
  const state: State = await worker.request('state.get')
  return state.accounts.map((account) => [account.name, account.next, account.skipped?.kind ?? null])
}

/** 按使用顺序排好的名字。数组本身是存储顺序，面板上看到的顺序是按 rank 排的。 */
async function usageOrder(worker: TestWorker): Promise<string[]> {
  const state: State = await worker.request('state.get')
  return [...state.accounts].sort((left, right) => left.rank - right.rank).map((account) => account.name)
}

/** 加三个号，等它们的额度都到了。 */
async function addThree(worker: TestWorker): Promise<void> {
  for (const [name, key] of [
    ['账号 1', KEY_A],
    ['账号 2', KEY_B],
    ['账号 3', KEY_C]
  ]) {
    const view = done(await worker.request('accounts.save', { name, key, ...IDS }))
    await waitUntil(async () => {
      const state: State = await worker.request('state.get')
      return Boolean(state.accounts.find((item) => item.id === view.id)?.quota)
    }, `${name} 的额度`)
  }
}

/** 假的智谱，加上把后台程序的中转接到它上面。 */
async function withUpstream(
  quota: (key: string) => Promise<ParsedQuota>,
  respond: Responder,
  run: (worker: TestWorker, seen: Seen[], through: () => Promise<Response>, proxy: { port: number; token: string }) => Promise<void>
): Promise<void> {
  const fake = await fakeUpstream(respond)
  // 把后台程序发往智谱的那一下改接到假上游上，不然测试会真的去连智谱。
  main.runtimeOptions.send = (options, onResponse) => request({ ...options, host: '127.0.0.1', port: fake.port }, onResponse)
  main.runtimeOptions.headersTimeoutMs = undefined
  main.runtimeOptions.firstChunkTimeoutMs = undefined
  const worker = await start(quota)
  try {
    const info = await waitListening(worker)
    const token = (await worker.request('proxy.token')).token
    const through = (): Promise<Response> =>
      fetch(`http://127.0.0.1:${info.port}/api/anthropic/v1/messages?beta=true`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: '{"model":"m"}'
      })
    await run(worker, fake.seen, through, { port: info.port, token })
  } finally {
    await worker.deactivate()
    main.runtimeOptions.send = noRealUpstream
    await closeServer(fake.server)
  }
}

/** 发过的桌面通知的正文。 */
function notices(worker: TestWorker): (string | undefined)[] {
  return (worker.host.callsOf('notifications.show') as { body?: string }[]).map((note) => note.body)
}

/** 等一条请求记进“最近的请求”。 */
async function waitLog(worker: TestWorker, count: number): Promise<State['log']> {
  let log: State['log'] = []
  await waitUntil(async () => {
    log = (await worker.request('state.get')).log
    return log.length >= count
  }, `${count} 条请求记录`)
  return log
}

/** 状态栏最近一次更新。 */
function lastBar(worker: TestWorker): { text: string; tone: string; tooltip: string } {
  const bars = worker.host.callsOf('statusBar.update') as { text: string; tone: string; tooltip: string }[]
  return bars[bars.length - 1]
}

/** 把两个配置文件恢复成接管以前的样子，备份也删掉。接管类的测试用完都调它。 */
function pristine(): void {
  writeFileSync(home.settingsPath, settingsText(FAKE_KEYS.current))
  writeFileSync(home.claudeJsonPath, claudeJsonText(FAKE_KEYS.current))
  for (const path of [home.settingsPath, home.claudeJsonPath]) rmSync(`${path}.before-glm-quota-switch`, { force: true })
}

type Server = { type?: string; url?: string; headers?: Record<string, string>; env?: Record<string, string> }
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))
/** 假的 ~/.claude/settings.json 里的 env。 */
const settingsEnv = (): Record<string, string> => (readJson(home.settingsPath) as { env: Record<string, string> }).env
/** 假的 ~/.claude.json 里的 mcpServers。 */
const mcpServers = (): Record<string, Server> => (readJson(home.claudeJsonPath) as { mcpServers: Record<string, Server> }).mcpServers
const settingsBackup = (): string => readFileSync(`${home.settingsPath}.before-glm-quota-switch`, 'utf8')
const takeoverOf = async (worker: TestWorker): Promise<State['takeover']> => (await worker.request('state.get')).takeover

test('后台程序一起来中转就在听，本地口令只生成一次，存在加密存储里', async () => {
  const worker = await start()
  try {
    const info = await waitListening(worker)
    assert.notEqual(info.port, 15730)
    assert.equal(info.keySource, '插件管理的账号，按使用顺序选用首个额度充足的账号')
    const pong = await fetch(`http://127.0.0.1:${info.port}/_ping`)
    assert.equal(await pong.text(), 'pong')
    const first = await worker.request('proxy.token')
    const second = await worker.request('proxy.token')
    assert.ok(first.token.length >= 32)
    assert.equal(second.token, first.token)
    assert.equal(worker.host.data().secrets.localToken, first.token)
    assert.equal(JSON.stringify(info).includes(first.token), false)
    assert.deepEqual(worker.refusals, [])
    // 刚起来那一下还没在听，起好以后面板会收到状态变了的通知。
    await waitUntil(async () => {
      await sleep(200)
      return worker.posts.some((post) => post.event === 'state.changed')
    }, '中转开始监听后的通知')
  } finally {
    await worker.deactivate()
  }
})

test('还没有账号时的状态和状态栏', async () => {
  const worker = await start()
  try {
    const state: State = await worker.request('state.get')
    assert.deepEqual(state.accounts, [])
    assert.deepEqual(state.settings, { thresholdPercent: 10, pollSeconds: 60 })
    assert.deepEqual(state.takeover, takeoverState())
    assert.deepEqual(state.switches, [])
    assert.equal(state.poll.startedAt, null)
    assert.equal(state.poll.finishedAt, null)
    assert.deepEqual(state.log, [])
    assert.equal(lastBar(worker).text, '智谱额度：暂无账号')
    assert.equal(lastBar(worker).tone, 'neutral')
  } finally {
    await worker.deactivate()
  }
})

test('加账号：先回答存好了，额度随后在后台查；回答里和状态里都不带 key', async () => {
  const worker = await start(() => Promise.resolve(parsed(14000)))
  try {
    const view = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    assert.equal(view.hasKey, true)
    // 额度在后台查，回答的时候可能到了，也可能还没到。
    assert.ok(view.quota === null || view.quota.ok === true)
    assert.equal('key' in view, false)
    assert.equal(JSON.stringify(view).includes(KEY_A), false)
    let withQuota: AccountView | undefined
    await waitUntil(async () => {
      const state: State = await worker.request('state.get')
      withQuota = state.accounts.find((item) => item.id === view.id)
      return Boolean(withQuota?.quota)
    }, '账号 1 的额度')
    assert.equal(withQuota?.quota?.ok, true)
    assert.equal(withQuota?.quota?.fiveHour?.used, 14000)
    // 重置卡（每张带是哪一档、什么时候到期）和额度一起查到。
    assert.deepEqual(withQuota?.quota?.cards, CARDS)
    assert.equal(withQuota?.quota?.cardsError, null)
    const state: State = await worker.request('state.get')
    assert.equal(JSON.stringify(state).includes(KEY_A), false)
    assert.equal(state.accounts.length, 1)
    assert.ok(state.poll.finishedAt !== null && state.poll.finishedAt >= (state.poll.startedAt ?? 0))
    // 没接管、settings.json 里的 key 也不在列表里：状态栏如实说不知道该显示谁的额度。
    assert.equal(lastBar(worker).text, '智谱额度 未接管，使用中的账号不在列表内')
    assert.equal(lastBar(worker).tone, 'neutral')
  } finally {
    await worker.deactivate()
  }
})

test('还没接管时：状态栏和“在用”跟着 settings.json 里的 key 走，“下一个用”是中转排到的号', async () => {
  main.runtimeOptions.currentKey = () => KEY_C
  const worker = await start()
  try {
    await addThree(worker)
    const state: State = await worker.request('state.get')
    assert.deepEqual(state.takeover, takeoverState())
    assert.deepEqual(
      state.accounts.map((account) => [account.name, account.inUse, account.next]),
      [
        ['账号 1', false, true],
        ['账号 2', false, false],
        ['账号 3', true, false]
      ]
    )
    // 使用顺序：在用的账号 3 第一，中转接下来用的账号 1 第二，账号 2 第三。数组本身还是存储顺序。
    assert.deepEqual(state.accounts.map((account) => account.rank), [1, 2, 0])
    assert.deepEqual(await usageOrder(worker), ['账号 3', '账号 1', '账号 2'])
    // 显示的是真正在用的账号 3，并标明还没接管。
    assert.equal(lastBar(worker).text, '智谱额度 未接管 账号 3 87%/94%')
    assert.equal(lastBar(worker).tone, 'success')
    assert.equal(lastBar(worker).tooltip.includes('未接管：Claude Code 当前直连智谱，请求不经过插件。'), true)
    // 顺位不写（面板上已经没有“下一顺位”），每一行只有名字、两档的剩余，和为什么不选它。
    assert.equal(lastBar(worker).tooltip.includes('账号 1：5 小时 87%，每周 94%'), true)
    assert.equal(lastBar(worker).tooltip.includes('下一顺位'), false)
    assert.ok(lastBar(worker).tooltip.endsWith('账号 3：5 小时 87%，每周 94%'), lastBar(worker).tooltip)
  } finally {
    main.runtimeOptions.currentKey = settingsToken
    await worker.deactivate()
  }
})

test('状态栏在剩余低于线的两倍时变黄，查不到额度时变红', async () => {
  main.runtimeOptions.currentKey = () => KEY_A
  let worker = await start(async () => parsed(12500))
  try {
    const view = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    await waitUntil(async () => Boolean((await worker.request('state.get')).accounts.find((item) => item.id === view.id)?.quota), '额度')
    assert.equal(lastBar(worker).text, '智谱额度 未接管 账号 1 17%/62%')
    assert.equal(lastBar(worker).tone, 'warning')
  } finally {
    await worker.deactivate()
  }
  worker = await start(async () => {
    throw new Error('连接智谱超时')
  })
  try {
    const view = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    await waitUntil(async () => Boolean((await worker.request('state.get')).accounts.find((item) => item.id === view.id)?.quota), '额度')
    assert.equal(lastBar(worker).text, '智谱额度 未接管 账号 1 额度查询失败')
    assert.equal(lastBar(worker).tone, 'danger')
  } finally {
    main.runtimeOptions.currentKey = settingsToken
    await worker.deactivate()
  }
})

test('该填的没填时，回答“没做成”并写明原因，不留下半个账号', async () => {
  const worker = await start()
  try {
    assert.equal(failed(await worker.request('accounts.save', { name: '', key: KEY_A, ...IDS })), '显示名不能为空')
    assert.equal(failed(await worker.request('accounts.save', { name: '账号 1', key: 'a b', ...IDS })), 'API Key 中不能含有空格，请检查是否复制有误')
    assert.equal(failed(await worker.request('accounts.save', { name: '账号 1', ...IDS })), 'API Key 不能为空')
    assert.equal(failed(await worker.request('accounts.save', { id: '没有这个号', name: '账号 1', ...IDS })), '未找到该账号，可能已被删除')
    assert.equal(failed(await worker.request('accounts.use', { id: '没有这个号' })), '未找到该账号，可能已被删除')
    assert.deepEqual((await worker.request('state.get')).accounts, [])
    assert.deepEqual(Object.keys(worker.host.data().secrets).filter((name) => name.startsWith('account-key:')), [])
  } finally {
    await worker.deactivate()
  }
})

test('手动切换：被切的号挪到使用顺序的最前面，成了下一个要用的；删账号时 key 一起删', async () => {
  const worker = await start()
  try {
    const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    const b = done(await worker.request('accounts.save', { name: '账号 2', key: KEY_B, ...IDS }))
    assert.deepEqual(await usageOrder(worker), ['账号 1', '账号 2'])
    // 已经排头的号再切一次也不出错，顺序不变。
    done(await worker.request('accounts.use', { id: a.id }))
    assert.deepEqual(await usageOrder(worker), ['账号 1', '账号 2'])
    done(await worker.request('accounts.use', { id: b.id }))
    assert.deepEqual(await usageOrder(worker), ['账号 2', '账号 1'])
    assert.equal(done(await worker.request('state.get')).accounts.find((account) => account.id === b.id)?.next, true)
    const keys = (): string[] => Object.keys(worker.host.data().secrets).filter((name) => name.startsWith('account-key:'))
    assert.deepEqual(keys(), [`account-key:${a.id}`, `account-key:${b.id}`])
    done(await worker.request('accounts.remove', { id: a.id }))
    assert.deepEqual(keys(), [`account-key:${b.id}`])
    assert.deepEqual((await worker.request('state.get')).accounts.map((account) => account.name), ['账号 2'])
  } finally {
    await worker.deactivate()
  }
})

test('额度不够线的号切不过去，回答里带着原因，使用顺序不变', async () => {
  const worker = await start(async (key) => (key === KEY_A ? parsed(14500) : parsed(2000)))
  try {
    const low = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    done(await worker.request('accounts.save', { name: '账号 2', key: KEY_B, ...IDS }))
    await waitUntil(async () => (await worker.request('state.get')).accounts.every((account) => account.quota !== null), '两个号的额度')
    assert.equal(failed(await worker.request('accounts.use', { id: low.id })), '该账号当前不可用，无法切换：5 小时额度剩余 3%，低于阈值 10%')
    assert.deepEqual(await usageOrder(worker), ['账号 2', '账号 1'])
  } finally {
    await worker.deactivate()
  }
})

test('key 丢了的号还在列表里，排在使用顺序的最后，切不过去', async () => {
  // 存储里有两个号，加密存储里只有第二个号的 key。
  const host = mockHost({
    storage: {
      accounts: [
        { id: 'a', name: '账号 1', orgId: 'org-1', projectId: 'proj-1' },
        { id: 'b', name: '账号 2', orgId: 'org-1', projectId: 'proj-1' }
      ]
    },
    secrets: { 'account-key:b': KEY_B }
  })
  const worker = await mountWorker(main, { host })
  try {
    const state: State = await worker.request('state.get')
    assert.deepEqual(
      state.accounts.map((account) => [account.name, account.hasKey, account.rank]),
      [
        ['账号 1', false, 1],
        ['账号 2', true, 0]
      ]
    )
    assert.equal(failed(await worker.request('accounts.use', { id: 'a' })), '该账号尚未配置 API Key，无法切换')
  } finally {
    await worker.deactivate()
  }
})

/** 列表接口和用卡接口的路径，用来认假的 fetch 收到的请求。 */
const LIST_PATH = '/customer-package-reset/list?targetType=TEAM'
const USE_PATH = '/customer-package-reset/use'
const isList = (url: string): boolean => url.endsWith(LIST_PATH)
const isUse = (url: string): boolean => url.endsWith(USE_PATH)
/** UUID 第 4 版的样子，用卡时带的请求编号照它核对。 */
const UUID4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

/**
 * 把后台程序查重置卡、用重置卡的两下接到假的 fetch 上，走的是真的 zhipu.ts 代码。
 * 起后台程序（start）以后调，收尾时调 unwireCards。
 */
function wireCards(): void {
  // 走的是真的 zhipu.ts 代码，全局的 fetch 必须已经换成假的。2026-12-29 有一个测试忘了装，拿假 key 真的连了一次智谱。
  if (globalThis.fetch === nativeFetch) throw new Error('先装 stubFetch，再调 wireCards，不然会真的连智谱')
  main.runtimeOptions.fetchCards = (key, orgId, projectId) => fetchCards(key, orgId, projectId)
  main.runtimeOptions.useCard = (key, orgId, projectId, card) => useResetCard(key, orgId, projectId, card)
}

function unwireCards(): void {
  main.runtimeOptions.fetchCards = noCards
  main.runtimeOptions.useCard = noUse
}

/** 等某个号的重置卡变成 count 张。 */
async function waitCards(worker: TestWorker, id: string, count: number): Promise<void> {
  await waitUntil(async () => {
    const state: State = await worker.request('state.get')
    return (state.accounts.find((item) => item.id === id)?.quota?.cards?.length ?? -1) === count
  }, `${count} 张重置卡`)
}

test('用一张重置卡：调用前先重新查一遍列表和额度；请求体带五个字段；成了等一下再重查额度和卡片；不发通知、不记切换记录', async () => {
  let held: ResetCard[] = [CARDS[0]]
  const bodies: unknown[] = []
  const quotaAskedAt: number[] = []
  let usedAt = 0
  let used5 = 15000
  const stub = stubFetch((url) => {
    if (isUse(url)) {
      bodies.push(JSON.parse(stub.calls[stub.calls.length - 1].body))
      usedAt = Date.now()
      // 卡用掉了，5 小时额度回满。
      used5 = 0
      held = []
      return Response.json({ code: 200, msg: '操作成功', data: null, success: true })
    }
    return Response.json(cardsReply(held))
  })
  let worker: TestWorker | undefined
  // 这一个测试里把“用完等一下”放大到 40 毫秒，好量出重查确实在它之后。
  main.runtimeOptions.settleMs = 40
  try {
    worker = await start(async () => {
      quotaAskedAt.push(Date.now())
      return parsed(used5)
    })
    wireCards()
    const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    await waitCards(worker, a.id, 1)
    // 5 小时额度用完了，这个号被跳过。状态栏的悬停说明里写明为什么不选它。
    assert.equal((await worker.request('state.get')).accounts[0]?.skipped?.kind, 'low')
    const running: TestWorker = worker
    await waitUntil(async () => /账号 1：5 小时 0%，每周 \d+%（额度不足）/.test(lastBar(running).tooltip), '状态栏写上额度不足')
    quotaAskedAt.length = 0
    stub.calls.length = 0
    const sentBefore = notices(running)
    assert.deepEqual(done(await worker.request('cards.use', { id: a.id, recordId: 1001 })), { ok: true, tier: 'fiveHour' })
    // 先重新查一遍列表，再调用一次用卡接口，用完再查一遍列表（重查时额度和卡片各问一次）。
    // 额度是后台程序直接问的，不经过这里的假 fetch。
    assert.deepEqual(
      stub.calls.map((call) => (isList(call.url) ? '查列表' : isUse(call.url) ? '用卡' : `别的：${call.url}`)),
      ['查列表', '用卡', '查列表']
    )
    const use = stub.calls[1]
    assert.equal(use.method, 'POST')
    assert.equal(use.url, `https://open.bigmodel.cn/api/biz${USE_PATH}`)
    assert.equal(use.headers.Authorization, KEY_A)
    assert.equal(use.headers['bigmodel-organization'], 'org-1')
    assert.equal(use.headers['bigmodel-project'], 'proj-1')
    assert.equal(use.headers['Content-Type'], 'application/json')
    assert.equal(bodies.length, 1)
    const body = bodies[0] as Record<string, unknown>
    // 请求体只有这五个字段；编号是数字还是数字；请求编号是 UUID 第 4 版；请求体里没有 key。
    assert.deepEqual(Object.keys(body).sort(), ['grantType', 'recordId', 'requestId', 'resetType', 'targetType'])
    assert.equal(body.targetType, 'TEAM')
    assert.equal(body.resetType, 'FIVE_HOUR')
    assert.equal(body.recordId, 1001)
    assert.equal(body.grantType, 'DIRECT')
    assert.match(String(body.requestId), UUID4)
    assert.equal(use.body.includes(KEY_A), false)
    // 额度查了两次：调用以前查一次，确认这一档确实用掉了；用完隔了那一下又查一次。
    assert.equal(quotaAskedAt.length, 2)
    assert.ok(quotaAskedAt[0] <= usedAt, '调用以前先查过一次额度')
    assert.ok(quotaAskedAt[1] - usedAt >= 30, `重查离用卡只隔了 ${quotaAskedAt[1] - usedAt} 毫秒`)
    // 重查的结果到了：额度回满，卡没了，这个号也不再被跳过。
    const after: State = await worker.request('state.get')
    const view = after.accounts[0]
    assert.equal(view?.quota?.fiveHour?.used, 0)
    assert.deepEqual(view?.quota?.cards, [])
    assert.equal(view?.skipped, null)
    // 手动用卡不发桌面通知（这个号额度不足，轮询自己提醒过的那一次算在用卡以前），也不记进切换记录。
    assert.deepEqual(notices(worker), sentBefore)
    assert.deepEqual(after.switches, [])
    // 状态栏的悬停说明里不再写“额度不足”。
    await waitUntil(async () => !lastBar(running).tooltip.includes('额度不足'), '状态栏不再写额度不足')
  } finally {
    main.runtimeOptions.settleMs = 5
    unwireCards()
    await worker?.deactivate()
    stub.restore()
  }
})

test('调用前发现那张卡已经不在了：不调用用卡接口，回答里说明，列表也重查了', async () => {
  let held: ResetCard[] = [CARDS[0]]
  let uses = 0
  const stub = stubFetch((url) => {
    if (isUse(url)) {
      uses += 1
      return Response.json({ code: 200, msg: '操作成功', data: null, success: true })
    }
    return Response.json(cardsReply(held))
  })
  let worker: TestWorker | undefined
  try {
    worker = await start()
    wireCards()
    const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    await waitCards(worker, a.id, 1)
    // 面板上还列着这张卡，其实它已经在别处用掉了。
    held = []
    stub.calls.length = 0
    assert.equal(failed(await worker.request('cards.use', { id: a.id, recordId: 1001 })), '该重置卡已不可用，列表已刷新')
    // 用卡接口一次都没调。调用前查了一遍列表，发现卡没了，又重查一遍让面板更新，一共查了两次。
    assert.equal(uses, 0)
    assert.deepEqual(
      stub.calls.map((call) => (isList(call.url) ? '查列表' : '用卡')),
      ['查列表', '查列表']
    )
    await waitCards(worker, a.id, 0)
    // 调用前连最新的列表都查不到时，也不调用，原因里带上查不到的原因。
    const broken = stubFetch(() => Promise.reject(new Error('The operation was aborted due to timeout')))
    try {
      assert.equal(failed(await worker.request('cards.use', { id: a.id, recordId: 1001 })), '使用前未能确认该重置卡是否可用：连接智谱超时')
    } finally {
      broken.restore()
    }
    assert.equal(uses, 0)
  } finally {
    unwireCards()
    await worker?.deactivate()
    stub.restore()
  }
})

test('调用前发现这一档的额度其实没在用（刚重置、面板上的读数还是旧的）：不调用用卡接口，回答里说明，列表也重查了', async () => {
  let uses = 0
  const stub = stubFetch((url) => {
    if (isUse(url)) {
      uses += 1
      return Response.json({ code: 200, msg: '操作成功', data: null, success: true })
    }
    return Response.json(cardsReply([CARDS[0]]))
  })
  let worker: TestWorker | undefined
  try {
    // 面板上这一档的读数还是“用完了”，其实智谱那边刚重置，一点没用过。
    let used5 = 0
    worker = await start(async () => parsed(used5))
    wireCards()
    const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    await waitCards(worker, a.id, 1)
    stub.calls.length = 0
    assert.equal(failed(await worker.request('cards.use', { id: a.id, recordId: 1001 })), '这一档的额度尚未使用，无需重置')
    // 用卡接口一次都没调。调用前查了一遍列表，发现不用重置，又重查一遍让面板更新。
    assert.equal(uses, 0)
    assert.deepEqual(
      stub.calls.map((call) => (isList(call.url) ? '查列表' : '用卡')),
      ['查列表', '查列表']
    )
    // 总量是 0 的档也算没在用：剩余比例算出来是 0，其实一点没用过。
    used5 = 0
    main.runtimeOptions.fetchQuota = async () => ({ fiveHour: { usage: 0, used: 0, left: 0, resetsAt: null }, week: null })
    assert.equal(failed(await worker.request('cards.use', { id: a.id, recordId: 1001 })), '这一档的额度尚未使用，无需重置')
    // 智谱的回答里根本没有这一档：也不调用。
    main.runtimeOptions.fetchQuota = async () => ({ fiveHour: null, week: null })
    assert.equal(failed(await worker.request('cards.use', { id: a.id, recordId: 1001 })), '该账号没有这一档额度，无需重置')
    assert.equal(uses, 0)
    // 最新的额度查不到时同样不敢调用，原因里带上查不到的原因。
    main.runtimeOptions.fetchQuota = async () => {
      throw new Error('连接智谱超时')
    }
    assert.equal(failed(await worker.request('cards.use', { id: a.id, recordId: 1001 })), '使用前未能确认这一档的额度是否需要重置：连接智谱超时')
    assert.equal(uses, 0)
  } finally {
    unwireCards()
    await worker?.deactivate()
    stub.restore()
  }
})

test('用卡成功后重查额度出错（读数存不下来）：照样回答成功，不把用掉的卡说成“使用失败”', async () => {
  let worker: TestWorker | undefined
  try {
    // 这个测试只关心重查出错的后果，查卡片和用卡都用纯假的，不经过 fetch。
    worker = await start()
    main.runtimeOptions.useCard = async () => ({ ok: true })
    const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    await waitCards(worker, a.id, 1)
    // 从现在起，读数存不进存储。
    worker.host.respond('storage.set', () => Promise.reject(new Error('磁盘满了')))
    assert.deepEqual(done(await worker.request('cards.use', { id: a.id, recordId: 1001 })), { ok: true, tier: 'fiveHour' })
    // 没成的那一路也一样：重查出错不能把智谱的原话换成存储的报错。
    main.runtimeOptions.useCard = async () => ({ ok: false, reason: '指定的重置次数不可用，请刷新后重试', uncertain: false })
    assert.equal(failed(await worker.request('cards.use', { id: a.id, recordId: 1001 })), '指定的重置次数不可用，请刷新后重试')
    // 说不准的那一路也一样。
    main.runtimeOptions.useCard = async () => ({ ok: false, reason: '连接智谱超时', uncertain: true })
    const reply = await worker.request('cards.use', { id: a.id, recordId: 1001 })
    assert.equal(failed(reply), '未能确认这张卡是否已使用：连接智谱超时。已重新查询额度和重置卡，请以列表为准。')
    assert.equal((reply as { uncertain?: boolean }).uncertain, true)
  } finally {
    main.runtimeOptions.useCard = noUse
    await worker?.deactivate()
  }
})

test('排队里前一个用卡没成，后一个照样做', async () => {
  const stub = stubFetch((url, headers) => {
    if (isUse(url)) {
      // 第一个号的那一张智谱说没成，第二个号的成了。
      const refused = headers['bigmodel-organization'] === 'org-1'
      return Response.json(refused ? { code: 400, msg: '指定的重置次数不可用，请刷新后重试', success: false } : { code: 200, msg: '操作成功', data: null, success: true })
    }
    return Response.json(cardsReply([CARDS[0]]))
  })
  let worker: TestWorker | undefined
  try {
    worker = await start()
    wireCards()
    const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    const b = done(await worker.request('accounts.save', { name: '账号 2', key: KEY_B, ...IDS, orgId: 'org-2' }))
    await waitCards(worker, a.id, 1)
    await waitCards(worker, b.id, 1)
    const both = await Promise.all([worker.request('cards.use', { id: a.id, recordId: 1001 }), worker.request('cards.use', { id: b.id, recordId: 1001 })])
    assert.equal(failed(both[0]), '指定的重置次数不可用，请刷新后重试')
    assert.deepEqual(done(both[1]), { ok: true, tier: 'fiveHour' })
  } finally {
    unwireCards()
    await worker?.deactivate()
    stub.restore()
  }
})

test('后台程序停掉时清空用卡的队：新起来的后台程序不会被停掉以前排着的请求卡住', async () => {
  let worker: TestWorker | undefined
  try {
    worker = await start()
    main.runtimeOptions.useCard = async () => ({ ok: true })
    const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    await waitCards(worker, a.id, 1)
    // 从现在起查列表一直不回来。第一个用卡卡在调用以前那一步，第二个排在它后面。这两个永远不会有回答。
    const first = worker
    main.runtimeOptions.fetchCards = () => new Promise<ResetCard[]>(() => undefined)
    const stuck = () => Promise.resolve(undefined)
    void first.request('cards.use', { id: a.id, recordId: 1001 }).catch(stuck)
    void first.request('cards.use', { id: a.id, recordId: 1001 }).catch(stuck)
    await sleep(50)
    await first.deactivate()
    worker = undefined
    // 队清空了：新起来的后台程序里，用卡不用等那两个。
    worker = await start()
    const again = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_B, ...IDS }))
    await waitCards(worker, again.id, 1)
    let timer: NodeJS.Timeout | undefined
    const tooSlow = new Promise<{ ok: false; error: string }>((resolve) => {
      timer = setTimeout(() => resolve({ ok: false, error: '排在了停掉以前的请求后面' }), 2000)
    })
    const reply = await Promise.race([worker.request('cards.use', { id: again.id, recordId: 1001 }), tooSlow])
    clearTimeout(timer)
    assert.deepEqual(done(reply), { ok: true, tier: 'fiveHour' })
  } finally {
    main.runtimeOptions.fetchCards = noCards
    main.runtimeOptions.useCard = noUse
    await worker?.deactivate()
  }
})

test('智谱说没成、连不上、超时：原因原样带回，只调用一次，不重试，之后重查一遍；连不上和超时标成“说不准”', async () => {
  const cases = [
    { respond: () => Response.json({ code: 400, msg: '指定的重置次数不可用，请刷新后重试', success: false }), error: '指定的重置次数不可用，请刷新后重试', uncertain: false },
    { respond: () => Response.json({ code: 500, msg: '系统繁忙', success: false }, { status: 500 }), error: '系统繁忙', uncertain: false },
    // 连不上、超时：请求可能已经到了智谱，这一张用没用掉说不准。后台程序写好一句完整的话，标上 uncertain。
    {
      respond: () => Promise.reject(new TypeError('fetch failed')),
      error: '未能确认这张卡是否已使用：无法连接智谱：fetch failed。已重新查询额度和重置卡，请以列表为准。',
      uncertain: true
    },
    {
      respond: () => Promise.reject(new Error('The operation was aborted due to timeout')),
      error: '未能确认这张卡是否已使用：连接智谱超时。已重新查询额度和重置卡，请以列表为准。',
      uncertain: true
    }
  ]
  for (const [index, item] of cases.entries()) {
    const stub = stubFetch((url) => {
      if (isUse(url)) return item.respond()
      return Response.json(cardsReply([CARDS[0]]))
    })
    let worker: TestWorker | undefined
    try {
      worker = await start()
      wireCards()
      const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
      await waitCards(worker, a.id, 1)
      stub.calls.length = 0
      const reply = await worker.request('cards.use', { id: a.id, recordId: 1001 })
      assert.equal(failed(reply), item.error, `第 ${index + 1} 种失败`)
      assert.equal((reply as { uncertain?: boolean }).uncertain ?? false, item.uncertain, `第 ${index + 1} 种失败的 uncertain`)
      // 调用前查一遍、用了一次、没成以后再查一遍列表。卡还在。
      assert.deepEqual(
        stub.calls.map((call) => (isList(call.url) ? '查列表' : '用卡')),
        ['查列表', '用卡', '查列表']
      )
      assert.deepEqual((await worker.request('state.get')).accounts[0]?.quota?.cards, CARDS)
    } finally {
      unwireCards()
      await worker?.deactivate()
      stub.restore()
    }
  }
})

test('用卡一个一个做：两个号同时用，前一个做完后一个才开始；每次调用各带一个新的请求编号', async () => {
  let active = 0
  let peak = 0
  const order: string[] = []
  const requestIds: string[] = []
  const stub = stubFetch((url, headers) => {
    if (isUse(url)) {
      active += 1
      peak = Math.max(peak, active)
      order.push(`开始 ${headers['bigmodel-organization']}`)
      requestIds.push(String((JSON.parse(stub.calls[stub.calls.length - 1].body) as { requestId: unknown }).requestId))
      return new Promise<Response>((resolve) =>
        setTimeout(() => {
          active -= 1
          order.push('做完')
          resolve(Response.json({ code: 200, msg: '操作成功', data: null, success: true }))
        }, 30)
      )
    }
    return Response.json(cardsReply([CARDS[0]]))
  })
  let worker: TestWorker | undefined
  try {
    worker = await start()
    wireCards()
    const a = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    const b = done(await worker.request('accounts.save', { name: '账号 2', key: KEY_B, ...IDS, orgId: 'org-2' }))
    await waitCards(worker, a.id, 1)
    await waitCards(worker, b.id, 1)
    const both = await Promise.all([worker.request('cards.use', { id: a.id, recordId: 1001 }), worker.request('cards.use', { id: b.id, recordId: 1001 })])
    assert.deepEqual(both.map((reply) => done(reply)), [
      { ok: true, tier: 'fiveHour' },
      { ok: true, tier: 'fiveHour' }
    ])
    assert.equal(peak, 1, '同一个时间只调了一次用卡接口')
    assert.deepEqual(order, ['开始 org-1', '做完', '开始 org-2', '做完'])
    // 每次调用各有一个新的请求编号，都是 UUID 第 4 版。
    assert.deepEqual(requestIds.map((id) => UUID4.test(id)), [true, true])
    assert.notEqual(requestIds[0], requestIds[1])
  } finally {
    unwireCards()
    await worker?.deactivate()
    stub.restore()
  }
})

test('用不了的号：不存在的、没有 API Key 的，回答里说明原因', async () => {
  // 存储里有一个号，加密存储里没有它的 key。
  const host = mockHost({ storage: { accounts: [{ id: 'a', name: '账号 1', orgId: 'org-1', projectId: 'proj-1' }] }, secrets: {} })
  const worker = await mountWorker(main, { host })
  try {
    assert.equal(failed(await worker.request('cards.use', { id: '没有这个号', recordId: 1 })), '未找到该账号，可能已被删除')
    assert.equal(failed(await worker.request('cards.use', { id: 'a', recordId: 1 })), '该账号尚未配置 API Key，无法使用重置卡')
  } finally {
    await worker.deactivate()
  }
})

test('设置存下来，值夹进范围', async () => {
  const worker = await start()
  try {
    const saved: Settings = done(await worker.request('settings.save', { thresholdPercent: 0, pollSeconds: 99999 }))
    assert.deepEqual(saved, { thresholdPercent: 1, pollSeconds: 3600 })
    assert.deepEqual((await worker.request('state.get')).settings, { thresholdPercent: 1, pollSeconds: 3600 })
  } finally {
    await worker.deactivate()
  }
})

test('连续三轮查不到额度才发一次通知，状态里有原因和次数', async () => {
  const worker = await start(async () => {
    throw new Error('连接智谱超时')
  })
  try {
    // 加账号后在后台查的那次算第一轮。
    const view = done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    let snapshot: AccountView | undefined
    await waitUntil(async () => {
      const state: State = await worker.request('state.get')
      snapshot = state.accounts.find((item) => item.id === view.id)
      return Boolean(snapshot?.quota)
    }, '额度')
    assert.equal(snapshot?.quota?.failures, 1)
    done(await worker.request('quota.refresh'))
    assert.equal(notices(worker).length, 0)
    done(await worker.request('quota.refresh'))
    assert.deepEqual(notices(worker), ['以下账号连续查询额度失败：账号 1。请打开面板查看原因。'])
    done(await worker.request('quota.refresh'))
    assert.equal(notices(worker).length, 1)
    const state: State = await worker.request('state.get')
    assert.equal(state.accounts[0]?.quota?.ok, false)
    assert.equal(state.accounts[0]?.quota?.error, '连接智谱超时')
    assert.equal(state.accounts[0]?.quota?.failures, 4)
  } finally {
    await worker.deactivate()
  }
})

test('从 CC Switch 导入：新号用 CC Switch 里的名字，重复的 key 跳过，再导一次不重复', async () => {
  const db = makeCcSwitchDb([
    { id: 'p1', name: '团队乙', sortIndex: 0, settingsConfig: ccSwitchConfig(KEY_B), meta: ccSwitchMeta('org-b', 'proj-b') },
    { id: 'p2', name: '团队甲', sortIndex: 1, settingsConfig: ccSwitchConfig(KEY_A), meta: ccSwitchMeta('org-a', 'proj-a') },
    { id: 'p3', sortIndex: 2, settingsConfig: ccSwitchConfig(KEY_C), meta: '{}' }
  ])
  main.runtimeOptions.ccSwitchDb = () => db.file
  const worker = await start()
  try {
    done(await worker.request('accounts.save', { name: '手动加的', key: KEY_A, ...IDS }))
    assert.deepEqual(done(await worker.request('accounts.import')), { added: 1, skipped: 1, failed: 1, renamed: 0 })
    await waitUntil(async () => {
      const state: State = await worker.request('state.get')
      return state.accounts.length === 2 && state.accounts.every((account) => account.quota?.ok === true)
    }, '导入的号查到额度')
    const state: State = await worker.request('state.get')
    assert.deepEqual(
      state.accounts.map((account) => [account.name, account.orgId, account.projectId, account.quota?.ok]),
      [
        ['手动加的', 'org-1', 'proj-1', true],
        ['团队乙', 'org-b', 'proj-b', true]
      ]
    )
    assert.equal(JSON.stringify(state).includes(KEY_B), false)
    assert.deepEqual(done(await worker.request('accounts.import')), { added: 0, skipped: 2, failed: 1, renamed: 0 })
    assert.equal((await worker.request('state.get')).accounts.length, 2)
  } finally {
    await worker.deactivate()
    db.close()
  }
})

test('导入时，名字还是插件起的“账号 N”的旧号换成 CC Switch 里的名字；用户自己改过的不动', async () => {
  const db = makeCcSwitchDb([
    { id: 'p1', name: '团队甲', sortIndex: 0, settingsConfig: ccSwitchConfig(KEY_A), meta: ccSwitchMeta('org-a', 'proj-a') },
    { id: 'p2', name: '团队乙', sortIndex: 1, settingsConfig: ccSwitchConfig(KEY_B), meta: ccSwitchMeta('org-b', 'proj-b') },
    { id: 'p3', name: '', sortIndex: 2, settingsConfig: ccSwitchConfig(KEY_C), meta: ccSwitchMeta('org-c', 'proj-c') }
  ])
  main.runtimeOptions.ccSwitchDb = () => db.file
  const worker = await start()
  try {
    done(await worker.request('accounts.save', { name: '账号 2', key: KEY_A, ...IDS }))
    done(await worker.request('accounts.save', { name: '我起的名字', key: KEY_B, ...IDS }))
    assert.deepEqual(done(await worker.request('accounts.import')), { added: 1, skipped: 2, failed: 0, renamed: 1 })
    // 顺序还是添加的先后，账号 1 只换了名字，两个 ID 没动。CC Switch 里名字空着的新号，还是按顺序起名。
    const state: State = await worker.request('state.get')
    assert.deepEqual(
      state.accounts.map((account) => [account.name, account.orgId, account.projectId]),
      [
        ['团队甲', 'org-1', 'proj-1'],
        ['我起的名字', 'org-1', 'proj-1'],
        ['账号 1', 'org-c', 'proj-c']
      ]
    )
    // 再导一次什么都不变。
    assert.deepEqual(done(await worker.request('accounts.import')), { added: 0, skipped: 3, failed: 0, renamed: 0 })
    assert.deepEqual((await worker.request('state.get')).accounts.map((account) => account.name), ['团队甲', '我起的名字', '账号 1'])
  } finally {
    await worker.deactivate()
    db.close()
  }
})

test('CC Switch 里的名字已经被别的号用了时，新号和旧号都不用这个名字', async () => {
  const db = makeCcSwitchDb([
    { id: 'p1', name: '团队甲', sortIndex: 0, settingsConfig: ccSwitchConfig(KEY_A), meta: ccSwitchMeta('org-a', 'proj-a') },
    { id: 'p2', name: '团队甲', sortIndex: 1, settingsConfig: ccSwitchConfig(KEY_B), meta: ccSwitchMeta('org-b', 'proj-b') }
  ])
  main.runtimeOptions.ccSwitchDb = () => db.file
  const worker = await start()
  try {
    done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    assert.deepEqual(done(await worker.request('accounts.import')), { added: 1, skipped: 1, failed: 0, renamed: 1 })
    const state: State = await worker.request('state.get')
    assert.deepEqual(
      state.accounts.map((account) => [account.name, account.orgId]),
      [
        ['团队甲', 'org-1'],
        ['账号 1', 'org-b']
      ]
    )
  } finally {
    await worker.deactivate()
    db.close()
  }
})

test('CC Switch 没装时导入回“什么都没找到”，不报错', async () => {
  main.runtimeOptions.ccSwitchDb = () => 'Z:/没有这个目录/cc-switch.db'
  const worker = await start()
  try {
    assert.deepEqual(done(await worker.request('accounts.import')), { added: 0, skipped: 0, failed: 0, renamed: 0 })
  } finally {
    await worker.deactivate()
  }
})

test('请求经过中转后记进最近的请求，并通知面板状态变了', async () => {
  const worker = await start()
  try {
    const info = await waitListening(worker)
    const postsBefore = worker.posts.length
    // 不带本地口令的请求被中转挡回去，记成 401。
    const res = await fetch(`http://127.0.0.1:${info.port}/api/anthropic/v1/messages`, { method: 'POST', body: '{}' })
    assert.equal(res.status, 401)
    await waitUntil(async () => {
      await sleep(200)
      return worker.posts.slice(postsBefore).some((post) => post.event === 'state.changed')
    }, '请求经过中转后的通知')
    const { entries } = await worker.request('proxy.log')
    assert.equal(entries.length, 1)
    assert.equal(entries[0]?.method, 'POST')
    assert.equal(entries[0]?.path, '/api/anthropic/v1/messages')
    assert.equal(entries[0]?.status, 401)
    assert.deepEqual((await worker.request('state.get')).log, entries)
  } finally {
    await worker.deactivate()
  }
})

test('名单外的路径经过后台程序的中转也不转', async () => {
  await withUpstream(fine, echoUpstream, async (_worker, seen, _through, proxy) => {
    const res = await fetch(`http://127.0.0.1:${proxy.port}/api/other`, { headers: { authorization: `Bearer ${proxy.token}` } })
    assert.equal(res.status, 404)
    assert.equal(seen.length, 0)
  })
})

test('中转按存储顺序用第一个够线的号；额度不够线的排到后面，剩得多的在前', async () => {
  await withUpstream(
    async (key) => (key === KEY_A ? parsed(14250) : key === KEY_B ? parsed(2000, 61380) : parsed(3000)),
    echoUpstream,
    async (worker, seen, through) => {
      await addThree(worker)
      // 账号 1 的 5 小时剩 5%，账号 2 的每周剩 7%，都不够线；账号 3 够线。
      assert.deepEqual(await lineup(worker), [
        ['账号 1', false, 'low'],
        ['账号 2', false, 'low'],
        ['账号 3', true, null]
      ])
      const state: State = await worker.request('state.get')
      assert.equal(state.accounts[0]?.skipped?.detail, '5 小时额度剩余 5%，低于阈值 10%')
      assert.equal(state.accounts[1]?.skipped?.detail, '周额度剩余 7%，低于阈值 10%')
      const res = await through()
      assert.equal(res.status, 200)
      assert.deepEqual(await res.json(), { key: KEY_C })
      assert.deepEqual(seen.map((item) => item.headers.authorization), [`Bearer ${KEY_C}`])
      // 线调低到 6%，账号 2（剩 7%）就够线了，排到账号 3 前面；账号 1（剩 5%）还是不够线。
      done(await worker.request('settings.save', { thresholdPercent: 6 }))
      assert.deepEqual(await lineup(worker), [
        ['账号 1', false, 'low'],
        ['账号 2', true, null],
        ['账号 3', false, null]
      ])
      assert.equal((await worker.request('state.get')).accounts[0]?.skipped?.detail, '5 小时额度剩余 5%，低于阈值 6%')
    }
  )
})

test('429 1308：这个请求换下一个号，出错号先停用，记一笔换号，提醒一次', async () => {
  await withUpstream(fine, byKey({ [KEY_A]: failUpstreamWith(429, '1308') }), async (worker, seen, through) => {
    await addThree(worker)
    const res = await through()
    assert.equal(res.status, 200)
    assert.deepEqual(await res.json(), { key: KEY_B })
    assert.deepEqual(seen.map((item) => item.headers.authorization), [`Bearer ${KEY_A}`, `Bearer ${KEY_B}`])
    // 出错号停用，下一个请求会用账号 2。
    assert.deepEqual(await lineup(worker), [
      ['账号 1', false, 'error'],
      ['账号 2', true, null],
      ['账号 3', false, null]
    ])
    const state: State = await worker.request('state.get')
    assert.deepEqual(state.accounts[0]?.skipped, { kind: 'error', detail: '额度已用完（HTTP 429 1308），待下一轮查询确认', until: null })
    assert.deepEqual(
      state.switches.map((event) => [event.from, event.to, event.kind, event.reason, event.path]),
      [['账号 1', '账号 2', 'quota', '额度已用完（HTTP 429 1308）', '/api/anthropic/v1/messages']]
    )
    assert.deepEqual(notices(worker), ['账号 1 的额度已用完，请求已切换至 账号 2。'])
    assert.deepEqual(
      (await waitLog(worker, 1)).map((entry) => [entry.status, entry.account, entry.attempts]),
      [[200, '账号 2', 2]]
    )
    // 下一轮读数够线（记账有延迟时会这样）：放回来。
    done(await worker.request('quota.refresh'))
    assert.equal((await lineup(worker))[0]?.[1], true)
    assert.equal((await lineup(worker))[0]?.[2], null)
    // 再报一次：照样停用、换号，但提醒 10 分钟内不重复。
    const again = await through()
    assert.deepEqual(await again.json(), { key: KEY_B })
    assert.equal((await worker.request('state.get')).switches.length, 2)
    assert.equal(notices(worker).length, 1)
  })
})

test('1308 以后下一轮读数不够线：按“额度不够线”接着管；读数一直拿不到就先不放', async () => {
  let reading: 'fine' | 'low' | 'none' = 'fine'
  await withUpstream(
    async (key) => {
      if (key !== KEY_A) return parsed(2000)
      if (reading === 'none') throw new Error('连接智谱超时')
      return reading === 'low' ? parsed(14500) : parsed(2000)
    },
    byKey({ [KEY_A]: failUpstreamWith(429, '1308') }),
    async (worker, _seen, through) => {
      await addThree(worker)
      await through()
      assert.equal((await lineup(worker))[0]?.[2], 'error')
      reading = 'none'
      done(await worker.request('quota.refresh'))
      assert.equal((await lineup(worker))[0]?.[2], 'error')
      reading = 'low'
      done(await worker.request('quota.refresh'))
      assert.equal((await lineup(worker))[0]?.[2], 'low')
      assert.equal((await worker.request('state.get')).accounts[0]?.skipped?.detail, '5 小时额度剩余 3%，低于阈值 10%')
    }
  )
})

test('429 1302 是限速：这个请求换下一个号，出错号不停用也不提醒', async () => {
  await withUpstream(fine, byKey({ [KEY_A]: failUpstreamWith(429, '1302') }), async (worker, seen, through) => {
    await addThree(worker)
    for (let i = 0; i < 2; i += 1) {
      const res = await through()
      assert.deepEqual(await res.json(), { key: KEY_B })
    }
    assert.deepEqual(seen.map((item) => item.headers.authorization), [`Bearer ${KEY_A}`, `Bearer ${KEY_B}`, `Bearer ${KEY_A}`, `Bearer ${KEY_B}`])
    // 账号 1 照常排在最前，每个请求都先试它。
    assert.deepEqual(await lineup(worker), [
      ['账号 1', true, null],
      ['账号 2', false, null],
      ['账号 3', false, null]
    ])
    const state: State = await worker.request('state.get')
    assert.deepEqual(state.switches.map((event) => event.kind), ['rate', 'rate'])
    assert.equal(state.switches[0]?.reason, '触发限速（HTTP 429 1302）')
    assert.deepEqual(notices(worker), [])
    assert.deepEqual(
      (await waitLog(worker, 2)).map((entry) => [entry.status, entry.account, entry.attempts]),
      [
        [200, '账号 2', 2],
        [200, '账号 2', 2]
      ]
    )
  })
})

test('额度够线却连续出错 3 次，停 5 分钟：这期间请求直接用下一个号', async () => {
  await withUpstream(fine, byKey({ [KEY_A]: failUpstreamWith(503, '500') }), async (worker, seen, through) => {
    await addThree(worker)
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(await (await through()).json(), { key: KEY_B })
      assert.equal((await lineup(worker))[0]?.[2], i < 2 ? 'error' : 'backoff')
      // 每轮读数都说够线。
      done(await worker.request('quota.refresh'))
    }
    const state: State = await worker.request('state.get')
    const skipped = state.accounts[0]?.skipped
    assert.equal(skipped?.kind, 'backoff')
    assert.equal(skipped?.detail, '连续 3 次请求异常（最近一次 HTTP 503 500）')
    assert.ok(skipped?.until !== null && skipped.until > Date.now() + 4 * 60 * 1000 && skipped.until <= Date.now() + 5 * 60 * 1000)
    // 停用的 5 分钟里轮询读到额度也不放。
    done(await worker.request('quota.refresh'))
    assert.equal((await lineup(worker))[0]?.[2], 'backoff')
    const before = seen.length
    assert.deepEqual(await (await through()).json(), { key: KEY_B })
    assert.equal(seen.length, before + 1)
    // 出错不提醒，只有额度用完才提醒。
    assert.deepEqual(notices(worker), [])
    assert.equal(state.switches.length, 3)
  })
})

test('全失败时把最后的报错交给客户端，记下试了几个号', async () => {
  await withUpstream(
    fine,
    byKey({ [KEY_A]: failUpstreamWith(429, '1308'), [KEY_B]: failUpstreamWith(401, '1000'), [KEY_C]: failUpstreamWith(503, '500') }),
    async (worker, seen, through) => {
      await addThree(worker)
      const res = await through()
      assert.equal(res.status, 503)
      assert.equal(seen.length, 3)
      assert.deepEqual(
        (await waitLog(worker, 1)).map((entry) => [entry.status, entry.account, entry.attempts]),
        [[503, '账号 3', 3]]
      )
      const state: State = await worker.request('state.get')
      assert.equal(state.switches.length, 2)
      assert.deepEqual(state.accounts.map((account) => account.skipped?.kind ?? null), ['error', 'error', 'error'])
      // 三个号都停用了，下一个请求还是会把它们当备用号来试，不会说“没有可用的账号”。
      assert.deepEqual(await lineup(worker), [
        ['账号 1', true, 'error'],
        ['账号 2', false, 'error'],
        ['账号 3', false, 'error']
      ])
      assert.equal((await through()).status, 503)
    }
  )
})

test('所有的号都不到线：提醒一次，请求用剩得最多的那个号', async () => {
  let allLow = false
  await withUpstream(
    async (key) => {
      if (!allLow) return parsed(2000)
      // 账号 1 剩 4%，账号 2 剩 9%，账号 3 的每周剩 3%。
      return key === KEY_A ? parsed(14400) : key === KEY_B ? parsed(13650) : parsed(3000, 64000)
    },
    echoUpstream,
    async (worker, seen, through) => {
      await addThree(worker)
      assert.deepEqual(notices(worker), [])
      // 三个号一起掉到线下。
      allLow = true
      done(await worker.request('quota.refresh'))
      assert.deepEqual(notices(worker), ['所有账号的额度均低于 10%，当前使用剩余最多的 账号 2。'])
      assert.deepEqual(await lineup(worker), [
        ['账号 1', false, 'low'],
        ['账号 2', true, 'low'],
        ['账号 3', false, 'low']
      ])
      const res = await through()
      assert.deepEqual(await res.json(), { key: KEY_B })
      assert.deepEqual(seen.map((item) => item.headers.authorization), [`Bearer ${KEY_B}`])
      // 一直都不够线，不再提醒。
      done(await worker.request('quota.refresh'))
      assert.equal(notices(worker).length, 1)
    }
  )
})

test('后台程序停下以后端口放开', async () => {
  const worker = await start()
  const info = await waitListening(worker)
  await worker.deactivate()
  const res = await fetch(`http://127.0.0.1:${info.port}/_ping`).catch(() => null)
  assert.equal(res, null)
})

test('点接管：两个配置文件改成走中转，旁边各留一份原样备份；“在用”换成中转排头的号', async () => {
  pristine()
  const before = { settings: readFileSync(home.settingsPath, 'utf8'), claude: readFileSync(home.claudeJsonPath, 'utf8') }
  const worker = await start()
  try {
    const info = await waitListening(worker)
    done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    const base = `http://127.0.0.1:${info.port}`
    assert.deepEqual(done(await worker.request('takeover.start')), { active: true, mode: 'on', pointsTo: 'proxy', host: `127.0.0.1:${info.port}`, strayMcps: [], note: null })
    const token = (await worker.request('proxy.token')).token
    // settings.json 只动了地址和 token。
    assert.deepEqual(settingsEnv(), {
      ANTHROPIC_AUTH_TOKEN: token,
      ANTHROPIC_BASE_URL: `${base}/api/anthropic`,
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-x[1m]',
      API_TIMEOUT_MS: '600000'
    })
    const servers = mcpServers()
    assert.equal(servers.zread?.url, `${base}/api/mcp/zread/mcp`)
    assert.equal(servers['web-reader']?.url, `${base}/api/mcp/web_reader/mcp`)
    assert.equal(servers['web-search-prime']?.url, `${base}/api/mcp/web_search_prime/mcp`)
    for (const name of ['zread', 'web-reader', 'web-search-prime']) assert.equal(servers[name]?.headers?.Authorization, `Bearer ${token}`)
    assert.deepEqual(servers['zai-mcp-server']?.env, { Z_AI_API_KEY: token, Z_AI_BASE_URL: `${base}/api/paas/v4/` })
    // 和插件不相干的 MCP 原样。
    assert.deepEqual(servers.node_repl, { type: 'stdio', command: 'node', args: ['repl.js'], env: { NODE_ENV: 'test' } })
    // 备份是原样的两份，写法也和原来一样：两格缩进，末尾有换行。
    assert.equal(settingsBackup(), before.settings)
    assert.equal(readFileSync(`${home.claudeJsonPath}.before-glm-quota-switch`, 'utf8'), before.claude)
    assert.ok(readFileSync(home.claudeJsonPath, 'utf8').startsWith('{\n  "numStartups": 12,\n  "mcpServers": {\n    "node_repl"'))
    assert.ok(readFileSync(home.claudeJsonPath, 'utf8').endsWith('\n'))
    // 两个文件里都没有账号的 key 了。
    assert.equal(readFileSync(home.settingsPath, 'utf8').includes(FAKE_KEYS.current), false)
    assert.equal(readFileSync(home.claudeJsonPath, 'utf8').includes(FAKE_KEYS.current), false)
    // 面板和状态栏看到的状态。口令不发给面板。
    const state: State = await worker.request('state.get')
    assert.deepEqual(state.takeover, { active: true, mode: 'on', pointsTo: 'proxy', host: `127.0.0.1:${info.port}`, strayMcps: [], note: null })
    assert.deepEqual(
      state.accounts.map((account) => [account.name, account.inUse, account.next, account.rank]),
      [['账号 1', true, true, 0]]
    )
    assert.equal(JSON.stringify(state).includes(token), false)
    assert.equal(lastBar(worker).text, '智谱额度 账号 1 87%/94%')
    assert.ok(lastBar(worker).tooltip.startsWith('前一项为 5 小时额度，后一项为每周额度。\n账号 1：'), lastBar(worker).tooltip)
  } finally {
    pristine()
    await worker.deactivate()
  }
})

test('点暂停：两个文件写回直连，key 用排头那个号的；再接管时备份不覆盖', async () => {
  pristine()
  const worker = await start()
  try {
    const info = await waitListening(worker)
    await addThree(worker)
    done(await worker.request('takeover.start'))
    assert.deepEqual(done(await worker.request('takeover.pause')), takeoverState({ mode: 'paused' }))
    assert.equal(settingsEnv().ANTHROPIC_BASE_URL, 'https://open.bigmodel.cn/api/anthropic')
    assert.equal(settingsEnv().ANTHROPIC_AUTH_TOKEN, KEY_A)
    const servers = mcpServers()
    for (const name of ['zread', 'web-reader', 'web-search-prime']) {
      assert.ok(servers[name]?.url?.startsWith('https://open.bigmodel.cn/api/mcp/'), servers[name]?.url)
      assert.equal(servers[name]?.headers?.Authorization, `Bearer ${KEY_A}`)
    }
    assert.deepEqual(servers['zai-mcp-server']?.env, { Z_AI_API_KEY: KEY_A })
    // 口令不再留在任何文件里。
    const token = (await worker.request('proxy.token')).token
    assert.equal(readFileSync(home.settingsPath, 'utf8').includes(token), false)
    assert.equal(readFileSync(home.claudeJsonPath, 'utf8').includes(token), false)
    // 暂停以后在用的是 settings.json 里的 key 对应的号，状态栏标明没接管。
    const state: State = await worker.request('state.get')
    assert.deepEqual(state.takeover, takeoverState({ mode: 'paused' }))
    assert.deepEqual(
      state.accounts.map((account) => [account.name, account.inUse, account.next]),
      [
        ['账号 1', true, true],
        ['账号 2', false, false],
        ['账号 3', false, false]
      ]
    )
    assert.ok(lastBar(worker).text.startsWith('智谱额度 未接管 账号 1 '), lastBar(worker).text)
    // 再接管：地址回到中转，备份还是接管以前那一份。
    done(await worker.request('takeover.start'))
    assert.equal(settingsEnv().ANTHROPIC_BASE_URL, `http://127.0.0.1:${info.port}/api/anthropic`)
    assert.equal(settingsBackup(), settingsText(FAKE_KEYS.current))
  } finally {
    pristine()
    await worker.deactivate()
  }
})

test('没有带 key 的号、或者 settings.json 指向别家时不接管，文件不动', async () => {
  pristine()
  const worker = await start()
  try {
    await waitListening(worker)
    const before = readFileSync(home.settingsPath, 'utf8')
    assert.match(failed(await worker.request('takeover.start')), /列表中没有已配置 API Key 的账号/)
    done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    // 没接管过就点暂停：不算出错，也没什么可暂停的，文件一个字节都不动。
    assert.deepEqual(done(await worker.request('takeover.pause')), takeoverState({ mode: 'paused' }))
    assert.equal(readFileSync(home.settingsPath, 'utf8'), before)
    assert.equal(readFileSync(home.claudeJsonPath, 'utf8'), claudeJsonText(FAKE_KEYS.current))
    const other = settingsText(FAKE_KEYS.current, 'https://api.other-vendor.example/anthropic')
    writeFileSync(home.settingsPath, other)
    assert.equal(
      failed(await worker.request('takeover.start')),
      '~/.claude/settings.json 当前指向 api.other-vendor.example，并非智谱。请先将 Claude Code 切回智谱后再接管'
    )
    assert.equal(readFileSync(home.settingsPath, 'utf8'), other)
    assert.equal(readFileSync(home.claudeJsonPath, 'utf8'), claudeJsonText(FAKE_KEYS.current))
    assert.equal(existsSync(`${home.settingsPath}.before-glm-quota-switch`), false)
    // 面板上看得到配置指向别家。
    await waitUntil(async () => (await takeoverOf(worker)).pointsTo === 'other', '看到配置指向别家')
    assert.deepEqual(await takeoverOf(worker), takeoverState({ mode: 'paused', pointsTo: 'other', host: 'api.other-vendor.example' }))
    assert.equal(lastBar(worker).text, '智谱额度 未接管，使用中的账号不在列表内')
    assert.equal(before.includes('127.0.0.1'), false)
  } finally {
    pristine()
    await worker.deactivate()
  }
})

test('接管期间 settings.json 被改回直连（比如在 CC Switch 里切了号）：自动重新接管，提醒一次', async () => {
  pristine()
  const worker = await start()
  try {
    const info = await waitListening(worker)
    done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    done(await worker.request('takeover.start'))
    const token = (await worker.request('proxy.token')).token
    const postsBefore = worker.posts.length
    await sleep(150)
    writeFileSync(home.settingsPath, settingsText(KEY_C))
    await waitUntil(async () => settingsEnv().ANTHROPIC_AUTH_TOKEN === token, '自动重新接管')
    assert.equal(settingsEnv().ANTHROPIC_BASE_URL, `http://127.0.0.1:${info.port}/api/anthropic`)
    assert.deepEqual(notices(worker), ['配置已恢复为直连，插件已重新接管。'])
    assert.deepEqual(await takeoverOf(worker), {
      active: true,
      mode: 'on',
      pointsTo: 'proxy',
      host: `127.0.0.1:${info.port}`,
      strayMcps: [],
      note: { tone: 'info', text: '配置已恢复为直连，插件已重新接管。' }
    })
    // 面板收到状态变了的通知。
    await waitUntil(async () => {
      await sleep(250)
      return worker.posts.slice(postsBefore).some((post) => post.event === 'state.changed')
    }, '重新接管后的通知')
    assert.equal(settingsBackup(), settingsText(FAKE_KEYS.current))
  } finally {
    pristine()
    await worker.deactivate()
  }
})

test('接管期间 MCP 的地址被改回直连：自动改回中转，不弹提醒', async () => {
  pristine()
  const worker = await start()
  try {
    const info = await waitListening(worker)
    done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    done(await worker.request('takeover.start'))
    const token = (await worker.request('proxy.token')).token
    await sleep(150)
    // Claude Code 自己也写这个文件（启动次数加了一），同时有人把 zread 改回了直连。
    const edited = readJson(home.claudeJsonPath) as { numStartups: number; mcpServers: Record<string, Server> }
    edited.numStartups = 13
    edited.mcpServers.zread = { type: 'http', url: 'https://open.bigmodel.cn/api/mcp/zread/mcp', headers: { Authorization: `Bearer ${KEY_C}` } }
    writeFileSync(home.claudeJsonPath, `${JSON.stringify(edited, null, 2)}\n`)
    await waitUntil(async () => mcpServers().zread?.url === `http://127.0.0.1:${info.port}/api/mcp/zread/mcp`, 'MCP 改回中转')
    assert.equal((readJson(home.claudeJsonPath) as { numStartups: number }).numStartups, 13)
    assert.equal(mcpServers().zread?.headers?.Authorization, `Bearer ${token}`)
    assert.deepEqual(notices(worker), [])
    assert.deepEqual(await takeoverOf(worker), {
      active: true,
      mode: 'on',
      pointsTo: 'proxy',
      host: `127.0.0.1:${info.port}`,
      strayMcps: [],
      note: { tone: 'info', text: 'zread 的配置已恢复为直连，插件已改回经过中转。' }
    })
  } finally {
    pristine()
    await worker.deactivate()
  }
})

test('接管期间 Claude Code 被切到别家：插件不动它的配置，状态栏标未接管；切回智谱后自动重新接管', async () => {
  pristine()
  const worker = await start()
  try {
    await waitListening(worker)
    done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    done(await worker.request('takeover.start'))
    const token = (await worker.request('proxy.token')).token
    await sleep(150)
    const other = settingsText(KEY_C, 'https://api.other-vendor.example/anthropic')
    writeFileSync(home.settingsPath, other)
    await waitUntil(async () => (await takeoverOf(worker)).pointsTo === 'other', '看到被切到别家')
    // 过了好几轮盯查，文件原样，也没提醒。
    await sleep(350)
    assert.equal(readFileSync(home.settingsPath, 'utf8'), other)
    assert.deepEqual(await takeoverOf(worker), takeoverState({ mode: 'on', pointsTo: 'other', host: 'api.other-vendor.example' }))
    assert.deepEqual(notices(worker), [])
    // 配置被切走了，“在用”又按 settings.json 里的 key 算（是账号 3）。
    const state: State = await worker.request('state.get')
    assert.deepEqual(
      state.accounts.map((account) => [account.name, account.inUse]),
      [['账号 1', false]]
    )
    assert.equal(lastBar(worker).text, '智谱额度 未接管，使用中的账号不在列表内')
    assert.ok(lastBar(worker).tooltip.startsWith('Claude Code 已切换至 api.other-vendor.example，插件不会修改其配置。\n'), lastBar(worker).tooltip)
    // 切回智谱：自动重新接管。
    writeFileSync(home.settingsPath, settingsText(KEY_B))
    await waitUntil(async () => settingsEnv().ANTHROPIC_AUTH_TOKEN === token, '切回智谱后重新接管')
    assert.deepEqual(notices(worker), ['配置已恢复为直连，插件已重新接管。'])
    assert.equal(lastBar(worker).text, '智谱额度 账号 1 87%/94%')
  } finally {
    pristine()
    await worker.deactivate()
  }
})

test('后台程序重启以后还记得在接管，一起来看一眼文件', async () => {
  pristine()
  // 测试失败时也要把两个后台程序都停掉，不然中转一直占着端口，测试进程退不出去。
  let running: TestWorker | undefined
  try {
    running = await start()
    const worker = running
    await waitListening(worker)
    done(await worker.request('accounts.save', { name: '账号 1', key: KEY_A, ...IDS }))
    done(await worker.request('takeover.start'))
    const token = (await worker.request('proxy.token')).token
    const host = worker.host
    await worker.deactivate()
    // 重启前有人把 settings.json 改回了直连。
    await sleep(150)
    writeFileSync(home.settingsPath, settingsText(KEY_C))
    running = await mountWorker(main, { host })
    const second = running
    await waitUntil(async () => settingsEnv().ANTHROPIC_AUTH_TOKEN === token, '重启后接着接管')
    const state: State = await second.request('state.get')
    assert.deepEqual(state.accounts.map((account) => [account.name, account.inUse]), [['账号 1', true]])
    assert.equal(state.takeover.mode, 'on')
    assert.equal(state.takeover.active, true)
    // 重启以后中转换了端口，配置里的地址跟着换成新的。
    const info = await second.request('proxy.info')
    assert.equal(settingsEnv().ANTHROPIC_BASE_URL, `http://127.0.0.1:${info.port}/api/anthropic`)
    // 本地口令没变，所以 MCP 那边的认证不用重写也认得。
    assert.equal((await second.request('proxy.token')).token, token)
  } finally {
    pristine()
    await running?.deactivate()
  }
})

test('接管后中转换了号，“在用”跟着换', async () => {
  await withUpstream(fine, byKey({ [KEY_A]: failUpstreamWith(429, '1308') }), async (worker, _seen, through) => {
    try {
      await addThree(worker)
      done(await worker.request('takeover.start'))
      const inUse = async (): Promise<(string | boolean)[][]> => {
        const state: State = await worker.request('state.get')
        return state.accounts.map((account) => [account.name, account.inUse])
      }
      assert.deepEqual(await inUse(), [['账号 1', true], ['账号 2', false], ['账号 3', false]])
      const res = await through()
      assert.equal(res.status, 200, await res.text())
      assert.deepEqual(await inUse(), [['账号 1', false], ['账号 2', true], ['账号 3', false]])
      assert.equal(lastBar(worker).text, '智谱额度 账号 2 87%/94%')
    } finally {
      pristine()
    }
  })
})

test('接管后手动切换：“在用”马上换成切到的号，后面的请求都用它', async () => {
  await withUpstream(fine, echoUpstream, async (worker, seen, through) => {
    try {
      await addThree(worker)
      done(await worker.request('takeover.start'))
      assert.deepEqual(await usageOrder(worker), ['账号 1', '账号 2', '账号 3'])
      const third = (await worker.request('state.get')).accounts.find((account) => account.name === '账号 3')
      assert.ok(third)
      done(await worker.request('accounts.use', { id: third.id }))
      assert.deepEqual(await usageOrder(worker), ['账号 3', '账号 1', '账号 2'])
      // 存储顺序也跟着换了：账号 3 挪到了最前面。
      assert.deepEqual(await lineup(worker), [
        ['账号 3', true, null],
        ['账号 1', false, null],
        ['账号 2', false, null]
      ])
      assert.equal(lastBar(worker).text, '智谱额度 账号 3 87%/94%')
      for (let round = 0; round < 2; round += 1) {
        const res = await through()
        assert.equal(res.status, 200)
        assert.deepEqual(await res.json(), { key: KEY_C })
      }
      assert.deepEqual(seen.map((item) => item.headers.authorization), [`Bearer ${KEY_C}`, `Bearer ${KEY_C}`])
      // 这是用户自己切的，不算换号记录，也不发提醒。
      assert.deepEqual((await worker.request('state.get')).switches, [])
      assert.deepEqual(notices(worker), [])
    } finally {
      pristine()
    }
  })
})
