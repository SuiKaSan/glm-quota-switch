// `orca plugin test .` 跑这个。宿主用替身；最后一个测试把面板和后台程序接在一起跑。
import { assert, hostError, mockHost, mount, mountWorker, test } from 'orca/testing'
import type { MockHost, MockRequests, TestElement, TestPanel, TreeSnapshot } from 'orca/testing'
import * as panel from './panel'
import type { State, Takeover } from './protocol'
import { accountView, fakeState, fakeHome, okQuota, takeoverState } from './test-helpers'
import * as main from './worker'
import type { ParsedQuota } from './zhipu'

// 测试套件里 Orca 的界面语言是英文。面板按语言决定重置时刻写“2h 后重置”还是“resets in 2h”，测试里按中文界面来。
panel.panelOptions.locale = () => 'zh-CN'

// 接在一起跑的那个测试会起后台程序：别占正式端口，不查真的智谱，不读真的配置文件。
main.runtimeOptions.port = 0
main.runtimeOptions.pollOnStart = false
main.runtimeOptions.currentKey = () => ''
const home = fakeHome()
main.runtimeOptions.settingsFile = () => home.settingsPath
main.runtimeOptions.claudeJsonFile = () => home.claudeJsonPath
// 测试绝不能真的连智谱。发往上游的这一下直接报错，查重置卡也一样。
main.runtimeOptions.send = () => {
  throw new Error('测试不许连真的智谱')
}
main.runtimeOptions.fetchCards = async () => {
  throw new Error('测试不许连真的智谱')
}
main.runtimeOptions.useCard = async () => {
  throw new Error('测试不许连真的智谱')
}
main.runtimeOptions.fetchQuota = async () => {
  throw new Error('测试不许连真的智谱')
}

// 定时器不泄漏的基线：这个文件一加载就数一次，最后一个测试跑完再数，多了就是哪个面板没把定时器清掉。
const timeouts = (): number => process.getActiveResourcesInfo().filter((name) => name === 'Timeout').length
const TIMEOUT_BASELINE = timeouts()

const AT = 1798470000000
const NOT_YET = { startedAt: null, finishedAt: null }
const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function parsed(used5: number): ParsedQuota {
  return {
    fiveHour: { usage: 15000, used: used5, left: (15000 - used5) / 15000, resetsAt: Date.now() + 2 * 3600_000 },
    week: { usage: 66000, used: used5 * 2, left: (66000 - used5 * 2) / 66000, resetsAt: Date.now() + 3 * 24 * 3600_000 }
  }
}

/** 挂上面板。 */
const show = (host: MockHost): Promise<TestPanel> => mount(panel, { host })

/** 假的后台程序：state.get 给 state 里现在的内容，面板发来的请求记在 sent 里。 */
function fakeBackend(initial: State = fakeState(), extra: MockRequests = {}) {
  let state = initial
  const sent: { name: string; input: unknown }[] = []
  const handlers: MockRequests = {
    'state.get': () => state,
    'accounts.save': (input) => {
      sent.push({ name: 'accounts.save', input })
      const id = input.id ?? `id-${state.accounts.length + 1}`
      const view = accountView(id, { name: input.name, orgId: input.orgId, projectId: input.projectId, quota: okQuota() })
      state = { ...state, accounts: input.id ? state.accounts.map((account) => (account.id === id ? view : account)) : [...state.accounts, view] }
      return view
    },
    'accounts.remove': (input) => {
      sent.push({ name: 'accounts.remove', input })
      state = { ...state, accounts: state.accounts.filter((account) => account.id !== input.id) }
      return { ok: true as const }
    },
    'accounts.use': (input) => {
      sent.push({ name: 'accounts.use', input })
      // 和真的后台程序一样：这个号挪到存储顺序的最前面，成为下一个要用的号。
      // 接管了的话它就是在用的号；没接管时在用的号在面板上还是排第一，它排第二。
      const active = state.takeover.active
      const chosen = state.accounts.find((account) => account.id === input.id)
      const front = active ? [] : state.accounts.filter((account) => account.inUse && account !== chosen)
      const order = [...front, ...(chosen ? [chosen] : []), ...state.accounts.filter((account) => account !== chosen && !front.includes(account))]
      state = {
        ...state,
        accounts: state.accounts.map((account) => ({
          ...account,
          rank: order.indexOf(account),
          next: account === chosen,
          inUse: active ? account === chosen : account.inUse
        }))
      }
      return { ok: true as const }
    },
    ...extra
  }
  return { host: mockHost({ requests: handlers }), sent }
}

/** 画出来的树里的所有节点，按画出来的顺序。 */
function nodes(view: TestPanel): TreeSnapshot[] {
  const out: TreeSnapshot[] = []
  const walk = (node: TreeSnapshot | string | null | undefined): void => {
    if (!node || typeof node === 'string') return
    out.push(node)
    for (const child of node.children ?? []) walk(child)
  }
  walk(view.tree() as TreeSnapshot | null)
  return out
}

/** 一个节点和它里面所有的文字，连起来写，字符之间不加分隔。 */
function nodeText(node: TreeSnapshot | string | null | undefined): string {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  // 提示行的标题在属性里，不在子节点里。只给标题的提示行，文字只能从属性里读。
  const title = node.type === 'Callout' && typeof node.props?.title === 'string' ? node.props.title : ''
  return title + (node.children ?? []).map(nodeText).join('')
}

/**
 * 每条进度条和它上面那一行文字，按画出来的顺序。
 * 进度条独占一行：它和文字行是同一个盒子里一前一后的两个元素，中间不夹别的，它自己也不在文字行里面。
 */
function bars(view: TestPanel): { line: string; value: unknown }[] {
  const out: { line: string; value: unknown }[] = []
  const walk = (node: TreeSnapshot | string | null | undefined): void => {
    if (!node || typeof node === 'string') return
    const children = (node.children ?? []) as (TreeSnapshot | string | null | undefined)[]
    children.forEach((child, index) => {
      if (!child || typeof child === 'string' || child.type !== 'Progress') return
      const before = children.slice(0, index).filter((item): item is TreeSnapshot => Boolean(item) && typeof item !== 'string')
      const row = before[before.length - 1]
      out.push({ line: row?.type === 'Row' ? nodeText(row) : `（进度条上面不是文字行，是 ${row?.type ?? '什么都没有'}）`, value: child.props?.value })
    })
    for (const child of children) walk(child)
  }
  walk(view.tree() as TreeSnapshot | null)
  return out
}

/**
 * 卡片本身那些 Box，按画出来的顺序。卡片里面为了对齐还有装档名、进度条、百分比的小 Box，它们没有 border。
 * 测试套件的 findAll 在卡片里有额度行时不列卡片本身，所以从树里找。
 */
const cardBoxes = (view: TestPanel): TreeSnapshot[] =>
  nodes(view).filter((node) => node.type === 'Box' && node.props !== undefined && 'border' in node.props)

/** 卡片画出来的顺序，也就是使用顺序。按名字认卡片：卡片上的第一段字是名字。 */
function cardOrder(view: TestPanel, names: readonly string[]): (string | undefined)[] {
  return cardBoxes(view).map((box) => names.find((name) => nodeText(box).startsWith(name)))
}

/** 某个名字的卡片本身。找不到时测试当场失败。 */
function cardBox(view: TestPanel, name: string): TreeSnapshot {
  const box = cardBoxes(view).find((node) => nodeText(node).startsWith(name))
  assert.ok(box, `没有找到「${name}」的卡片`)
  return box
}

/** 某个名字的卡片里的全部文字，字符之间不加分隔。图标按钮没有字。 */
const cardText = (view: TestPanel, name: string): string => nodeText(cardBox(view, name))

/** 某个名字的卡片从上到下每个部分的类型：头部一行、两档额度、提示行、分隔线、重置卡。 */
function childTypes(view: TestPanel, name: string): string[] {
  const children = (cardBox(view, name).children ?? []) as (TreeSnapshot | string | null | undefined)[]
  return children.filter((child): child is TreeSnapshot => Boolean(child) && typeof child !== 'string').map((child) => child.type)
}

/**
 * 画出来的树里每一行的完整文字，一行一个，字符之间不加分隔。
 * findAll 只列最里层的元素，一行里的几段字是分开的；这里把一行的字连起来，断言时好读。
 */
function lines(view: TestPanel): string[] {
  return nodes(view).filter((node) => node.type === 'Row').map(nodeText)
}

/** 和面板里同一个写法：今天只写时刻，不是今天加上月和日。now 是面板眼里的“现在”。 */
function clock(at: number, now: number): string {
  const date = new Date(at)
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`
}

/** 面板上所有能读到的字，断言失败时打出来好找原因。 */
function words(view: TestPanel): string {
  return view
    .findAll({})
    .map((element) => element.text)
    .filter(Boolean)
    .join(' | ')
}

/** 每张卡片上带某个标签的图标按钮，按画出来的顺序。找不到时是空数组。 */
const iconButtons = (view: TestPanel, label: string): TestElement[] => view.findAll({ type: 'IconButton', label })

/** 把“现在”固定成某个时刻。返回撤掉的函数，测试收尾时调。 */
function freezeNow(now: number): () => void {
  panel.panelOptions.now = () => now
  return () => {
    panel.panelOptions.now = () => Date.now()
  }
}

/** 没画错，Orca 也没拒绝什么。 */
function clean(view: TestPanel): void {
  assert.deepEqual(view.errors, [], words(view))
  assert.deepEqual(view.warnings, [], words(view))
  assert.deepEqual(view.refusals, [], words(view))
}

const oneAccount = (): State => fakeState({ accounts: [accountView('a', { name: '主力', quota: okQuota() })] })

test('还没有账号时：空状态，中转在听，还没查过额度', async () => {
  const backend = fakeBackend(fakeState({ poll: NOT_YET }))
  const view = await show(backend.host)
  try {
    const text = words(view)
    assert.ok(text.includes('暂无账号'), text)
    assert.ok(text.includes('中转运行中'), text)
    assert.ok(text.includes('尚未查询额度'), text)
    assert.ok(text.includes('暂无经过中转的请求'), text)
    assert.equal(view.find({ role: 'button', text: '添加账号' })?.disabled, false)
    assert.equal(text.includes('待填写'), false)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('后台程序刚起来、中转还没在听时显示“中转在启动”', async () => {
  const backend = fakeBackend(fakeState({ proxy: { ...fakeState().proxy, listening: false, error: null } }))
  const view = await show(backend.host)
  try {
    const text = words(view)
    assert.ok(text.includes('中转启动中'), text)
    assert.equal(text.includes('中转未运行'), false)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('账号卡片：按使用顺序排，使用中的高亮排第一；每档两行，进度条独占一行；右上角只有“使用中”和切换按钮', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const backend = fakeBackend(
    fakeState({
      accounts: [
        // 后台程序给的顺序是存储顺序，rank 才是使用顺序：备用在用，替补下一个用，主力排在它们后面。
        accountView('a', { name: '主力', rank: 2, quota: okQuota(12450, 21000, now) }),
        accountView('b', {
          name: '备用',
          rank: 0,
          inUse: true,
          quota: {
            ...okQuota(8000, 12000, now),
            minutesLeft: 130,
            // 后台程序已经按到期时刻排好，最上面那张 24 小时内到期。
            cards: [
              { tier: 'fiveHour', expiresAt: now + 9 * HOUR + 30 * MINUTE, recordId: 101, grantType: 'DIRECT' },
              { tier: 'week', expiresAt: now + 2 * DAY + 5 * HOUR, recordId: 201, grantType: 'GLOBAL' },
              { tier: 'week', expiresAt: now + 6 * DAY, recordId: 202, grantType: 'GLOBAL' }
            ]
          }
        }),
        accountView('c', { name: '替补', rank: 1, next: true, quota: okQuota(14300, 9000, now) }),
        accountView('d', { name: '没 key 的', rank: 3, hasKey: false })
      ],
      log: [
        { at: AT, method: 'POST', path: '/api/anthropic/v1/messages', status: 200, ms: 1840, account: '备用', attempts: 2 },
        { at: AT + 1, method: 'POST', path: '/api/anthropic/v1/messages', status: 401, ms: 1, account: null, attempts: 0 }
      ]
    })
  )
  const view = await show(backend.host)
  try {
    const text = words(view)
    // 使用中的排第一，下一个要用的排第二，额度够线但没轮到的和没有 key 的排在后面。名字前面不带序号。
    assert.deepEqual(cardOrder(view, ['主力', '备用', '替补', '没 key 的']), ['备用', '替补', '主力', '没 key 的'])
    assert.equal(text.includes('1. '), false, text)
    // 只有使用中的那一块用主题色描边和铺底。名字不用主题色，高亮靠整块和右上角的牌子。
    const boxes = cardBoxes(view)
    assert.equal(boxes.length, 4)
    assert.deepEqual(
      boxes.map((box) => box.props?.border),
      ['accent', true, true, true]
    )
    assert.deepEqual(
      boxes.map((box) => box.props?.background),
      ['accent', 'card', 'card', 'card']
    )
    assert.equal(view.find({ type: 'Text', text: '备用' })?.props.tone, undefined)
    // 右上角只有两种。面板上的牌子除了中转状态和请求的状态码，只剩一块实心的“使用中”；
    // “下一顺位”“额度不足”这些牌子都没有了，顺位看排序。
    assert.deepEqual(
      view.findAll({ type: 'Badge' }).map((badge) => badge.text),
      ['中转运行中', '使用中', '401 1ms', '200 1840ms']
    )
    // 使用中的没有切换按钮，没有 key 的也没有；另外两个能用的有。没接管时写的是“设为接管后首选”。
    assert.equal(view.findAll({ role: 'button', text: '设为接管后首选' }).length, 2)
    assert.equal(view.findAll({ role: 'button', text: '切换到该账号' }).length, 0)
    // 每档两行：上面是档名、剩余百分比、重置时刻，下面是独占一行的进度条。进度条画的是剩余比例，没有 key 的账号没有进度条。
    assert.deepEqual(bars(view), [
      { line: '5 小时47%2h 后重置', value: 47 },
      { line: '每周82%3d 后重置', value: 82 },
      { line: '5 小时5%2h 后重置', value: 5 },
      { line: '每周86%3d 后重置', value: 86 },
      { line: '5 小时17%2h 后重置', value: 17 },
      { line: '每周68%3d 后重置', value: 68 }
    ])
    // 百分比是卡片上最大的字，按剩余量上色：够线是绿的，不到线的两倍变黄，不到线变红。
    assert.equal(view.find({ text: '47%' })?.props.size, 'md')
    assert.equal(view.find({ text: '47%' })?.props.weight, 'semibold')
    assert.equal(view.find({ text: '47%' })?.props.tone, 'success')
    assert.equal(view.find({ text: '17%' })?.props.tone, 'warning')
    assert.equal(view.find({ text: '5%' })?.props.tone, 'danger')
    assert.equal(view.find({ text: '86%' })?.props.tone, 'success')
    // 重置时刻写缩写的倒计时，不写日期。
    assert.equal(lines(view).join(' | ').includes(clock(now + 3 * DAY, now)), false, words(view))
    // 使用中的账号估得出还能用多久，写成一行提示，时长也是缩写的写法。
    assert.equal(view.findAll({ type: 'Callout', text: /^按近期用量估算/ }).length, 1, words(view))
    assert.equal(view.find({ type: 'Callout', text: '按近期用量估算，约 2h 10m 后用完' })?.props.icon, 'info')
    // 重置卡有一张列一行，最上面是快到期的那张（黄色），其余是灰色。一张都没有就写无可用卡。
    const shown = lines(view)
    // 每行右边是“使用”。备用两档都用过，三张卡都能用。别的号没有卡，所以整个面板只有这三个“使用”。
    assert.equal(view.findAll({ role: 'button', text: '使用' }).length, 3, words(view))
    assert.ok(view.findAll({ role: 'button', text: '使用' }).every((button) => button.disabled === false))
    assert.ok(shown.includes('5 小时·9h 30m 后到期使用'), shown.join(' | '))
    assert.ok(shown.includes('每周·2d 5h 后到期使用'), shown.join(' | '))
    assert.ok(shown.includes('每周·6d 后到期使用'), shown.join(' | '))
    assert.equal(view.find({ text: '9h 30m 后到期' })?.props.tone, 'warning')
    assert.equal(view.find({ text: '2d 5h 后到期' })?.props.muted, true)
    assert.equal(view.findAll({ text: '无可用卡' }).length, 2)
    assert.equal(shown.filter((line) => line === '重置卡').length, 1, shown.join(' | '))
    // 没有 key 的账号：一行黄色的提示，没有进度条，也没有重置卡那一块。
    assert.equal(cardText(view, '没 key 的'), '没 key 的未配置 API Key，无法查询额度')
    // 编辑、删除是右下角的图标按钮，每张卡片各一对。ⓘ 只在卡片上有时间可写时才出现，悬停给出每个时间的具体时刻。
    assert.equal(iconButtons(view, '编辑').length, 4)
    assert.equal(iconButtons(view, '删除').length, 4)
    assert.deepEqual(
      iconButtons(view, '查看具体时间').map((button) => button.props.tooltip),
      [
        `重置：5 小时 ${clock(now + 2 * HOUR, now)}，每周 ${clock(now + 3 * DAY, now)}。重置卡到期：5 小时 ${clock(now + 9 * HOUR + 30 * MINUTE, now)}，每周 ${clock(now + 2 * DAY + 5 * HOUR, now)}，每周 ${clock(now + 6 * DAY, now)}。`,
        `重置：5 小时 ${clock(now + 2 * HOUR, now)}，每周 ${clock(now + 3 * DAY, now)}。`,
        `重置：5 小时 ${clock(now + 2 * HOUR, now)}，每周 ${clock(now + 3 * DAY, now)}。`
      ]
    )
    // 积分和档位不显示了，上移下移也去掉了。
    for (const gone of ['积分', '团队版', '上移', '下移']) assert.equal(text.includes(gone), false, text)
    // 最近的请求新的在前，带状态码。
    assert.ok(text.includes('POST /api/anthropic/v1/messages'), text)
    assert.equal(view.findAll({ text: '200 1840ms' }).length, 1)
    assert.equal(view.findAll({ text: '401 1ms' }).length, 1)
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('重置时刻的写法：一直写到分钟，为 0 的单位省掉；没开始计时、已经过了、没有这一档各有一句', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', { name: '甲', quota: { ...okQuota(0, 12000, now), fiveHour: { usage: 15000, used: 0, left: 1, resetsAt: null } } }),
        accountView('b', {
          name: '乙',
          quota: { ...okQuota(500, 1000, now), week: null, fiveHour: { usage: 15000, used: 500, left: 14500 / 15000, resetsAt: now - SECOND } }
        }),
        accountView('c', {
          name: '丙',
          quota: {
            ...okQuota(8000, 12000, now),
            fiveHour: { usage: 15000, used: 8000, left: 0.47, resetsAt: now + 3 * DAY + 12 * HOUR + 30 * MINUTE },
            week: { usage: 66000, used: 12000, left: 0.82, resetsAt: now + 25 * MINUTE }
          }
        }),
        accountView('d', {
          name: '丁',
          quota: {
            ...okQuota(8000, 12000, now),
            fiveHour: { usage: 15000, used: 8000, left: 0.47, resetsAt: now + 5 * HOUR },
            week: { usage: 66000, used: 12000, left: 0.82, resetsAt: now + 5 * DAY + 3 * HOUR }
          }
        })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    const shown = lines(view).join(' | ')
    // 没用过，窗口还没开始计时。
    assert.ok(shown.includes('5 小时100%尚未开始计时'), shown)
    // 重置时刻已经过了，新一轮的读数还没查回来。
    assert.ok(shown.includes('5 小时97%等待刷新'), shown)
    // 这个号没有每周这一档：只写一句话，没有进度条，所以一共七条进度条。
    assert.ok(shown.includes('每周无此档位'), shown)
    assert.equal(view.findAll({ type: 'Progress' }).length, 7)
    // 倒计时一直写到分钟，为 0 的单位省掉；不到一天不写天，不到一小时只写分钟。
    assert.ok(shown.includes('5 小时47%3d 12h 30m 后重置'), shown)
    assert.ok(shown.includes('每周82%25m 后重置'), shown)
    assert.ok(shown.includes('5 小时47%5h 后重置'), shown)
    assert.ok(shown.includes('每周82%5d 3h 后重置'), shown)
    assert.equal(shown.includes(clock(now + 3 * DAY, now)), false, shown)
    // 重置卡一块照样有：一张都没有写无可用卡。
    assert.equal(view.findAll({ text: '无可用卡' }).length, 4)
    clean(view)
  } finally {
    await view.unmount()
  }
  // 非中文界面：“后重置”换成英文放在前面。
  panel.panelOptions.locale = () => 'en'
  const english = await show(backend.host)
  try {
    const shown = lines(english).join(' | ')
    assert.ok(shown.includes('每周82%resets in 25m'), shown)
    assert.equal(shown.includes('后重置'), false, shown)
  } finally {
    panel.panelOptions.locale = () => 'zh-CN'
    await english.unmount()
    unfreeze()
  }
})

test('重置卡查询失败时在标题行写原因（红色），不再列上一次查到的卡；没查过写待查询', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', {
          name: '甲',
          quota: { ...okQuota(8000, 12000, now), cards: [{ tier: 'fiveHour', expiresAt: now + 2 * DAY, recordId: 1, grantType: 'DIRECT' }], cardsError: '智谱返回：系统繁忙' }
        }),
        accountView('b', { name: '乙', quota: { ...okQuota(8000, 12000, now), cards: null, cardsError: null } }),
        accountView('c', { name: '丙', quota: { ...okQuota(8000, 12000, now), cards: [{ tier: 'week', expiresAt: now + 2 * DAY, recordId: 2, grantType: 'GLOBAL' }] } })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    // 查询失败：标题行是“重置卡 查询失败：原因”，原因两个字是红色的。上次查到的那张卡不列，ⓘ 里也不写。
    assert.ok(lines(view).includes('重置卡查询失败：智谱返回：系统繁忙'), words(view))
    assert.equal(view.find({ text: '查询失败：智谱返回：系统繁忙' })?.props.tone, 'danger')
    assert.equal(iconButtons(view, '查看具体时间').map((button) => button.props.tooltip)[0], `重置：5 小时 ${clock(now + 2 * HOUR, now)}，每周 ${clock(now + 3 * DAY, now)}。`)
    // 没查过：写待查询。
    assert.ok(lines(view).includes('重置卡待查询'), words(view))
    // 只有丙列得出一张卡。三个号的额度都查到了，所以都有 ⓘ。
    assert.equal(view.findAll({ text: '2d 后到期' }).length, 1, words(view))
    assert.equal(iconButtons(view, '查看具体时间').length, 3)
    assert.equal(words(view).includes('无可用卡'), false, words(view))
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('“切换到该账号”只在能切的账号上出现：使用中的、不可用的、没有 API Key 的右上角没有按钮', async () => {
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', { name: '在用', rank: 0, inUse: true, next: true, quota: okQuota() }),
        accountView('b', { name: '额度不足', rank: 2, quota: okQuota(14300), skipped: { kind: 'low', detail: '5 小时额度剩余 5%，低于阈值 10%', until: null } }),
        accountView('c', { name: '能切', rank: 1, quota: okQuota() }),
        accountView('d', { name: '没 key 的', rank: 3, hasKey: false })
      ],
      takeover: takeoverState({ active: true, mode: 'on', pointsTo: 'proxy', host: '127.0.0.1:15730' })
    })
  )
  const view = await show(backend.host)
  try {
    const buttons = view.findAll({ role: 'button', text: '切换到该账号' })
    // 只有“能切”有按钮，而且能点。它和名字在同一行。
    assert.equal(buttons.length, 1, words(view))
    assert.equal(buttons[0]?.disabled, false)
    assert.ok(lines(view).includes('能切切换到该账号'), lines(view).join(' | '))
    // 没接管时按钮说的是另一句，因为它切的只是“接管以后先用谁”。
    assert.equal(view.findAll({ role: 'button', text: '设为接管后首选' }).length, 0)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('未接管时点“设为接管后首选”：后台程序收到这个账号，面板上它排到第二，使用中的账号还在第一', async () => {
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', { name: '甲', rank: 0, inUse: true, quota: okQuota() }),
        accountView('b', { name: '乙', rank: 1, next: true, quota: okQuota() }),
        accountView('c', { name: '丙', rank: 2, quota: okQuota() })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    const names = ['甲', '乙', '丙']
    assert.deepEqual(cardOrder(view, names), ['甲', '乙', '丙'])
    // 甲在用，没有按钮；乙和丙各有一个，丙是第二个。
    assert.deepEqual(
      names.map((name) => cardText(view, name).includes('设为接管后首选')),
      [false, true, true]
    )
    await view.press(view.findAll({ role: 'button', text: '设为接管后首选' })[1])
    assert.deepEqual(backend.sent, [{ name: 'accounts.use', input: { id: 'c' } }])
    assert.ok(view.find({ text: '已将 丙 设为接管后的首选账号。当前未接管，使用中的账号不变。' }), words(view))
    // 切完丙排到第二，乙挪到第三；甲直连在用，还是第一。顺位不写，看排序。
    assert.deepEqual(cardOrder(view, names), ['甲', '丙', '乙'])
    assert.deepEqual(
      cardBoxes(view).map((box) => box.props?.background),
      ['accent', 'card', 'card']
    )
    assert.equal(view.findAll({ text: '使用中' }).length, 1)
    assert.equal(view.findAll({ text: '下一顺位' }).length, 0)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('接管以后按钮写“切换到该账号”，切完提示后续请求用它', async () => {
  let state = fakeState({
    accounts: [accountView('a', { name: '甲', rank: 0, inUse: true, next: true, quota: okQuota() }), accountView('b', { name: '乙', rank: 1, quota: okQuota() })],
    takeover: takeoverState({ active: true, mode: 'on', pointsTo: 'proxy', host: '127.0.0.1:15730' })
  })
  const backend = fakeBackend(state, {
    'state.get': () => state,
    'accounts.use': () => {
      state = { ...state, accounts: [{ ...state.accounts[0], inUse: false, next: false, rank: 1 }, { ...state.accounts[1], inUse: true, next: true, rank: 0 }] }
      return { ok: true as const }
    }
  })
  const view = await show(backend.host)
  try {
    // 甲在用，没有按钮，所以第一个就是乙的。
    await view.press(view.findAll({ role: 'button', text: '切换到该账号' })[0])
    assert.ok(view.find({ text: '已切换至 乙，后续请求将使用该账号。' }), words(view))
    assert.equal(view.findAll({ text: '使用中' }).length, 1)
    // 只有乙那一块是高亮的。
    assert.deepEqual(
      cardBoxes(view).map((box) => box.props?.border),
      ['accent', true]
    )
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('查不到额度的号写明原因；中转没在听时用红条提示', async () => {
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', {
          quota: {
            at: AT,
            ok: false,
            error: '智谱没认出这个 key，检查一下有没有复制错（令牌已过期或验证不正确）',
            cards: null,
            cardsError: null,
            fiveHour: null,
            week: null,
            failures: 3,
            minutesLeft: null
          }
        })
      ],
      proxy: { ...fakeState().proxy, listening: false, error: 'listen EADDRINUSE: address already in use 127.0.0.1:15730' }
    })
  )
  const view = await show(backend.host)
  try {
    const text = words(view)
    assert.ok(text.includes('中转未运行'), text)
    assert.ok(text.includes('listen EADDRINUSE: address already in use 127.0.0.1:15730'), text)
    assert.ok(text.includes('额度查询失败：智谱没认出这个 key，检查一下有没有复制错（令牌已过期或验证不正确）'), text)
    // 原因是卡片里一行红色的提示；没有进度条，也没有 ⓘ。
    assert.equal(view.find({ type: 'Callout', text: '额度查询失败：智谱没认出这个 key，检查一下有没有复制错（令牌已过期或验证不正确）' })?.props.tone, 'danger')
    assert.equal(view.findAll({ type: 'Progress' }).length, 0)
    assert.equal(iconButtons(view, '查看具体时间').length, 0)
    // 额度没查到、重置卡也一次都没查到时，不写重置卡那一块，只留编辑和删除。
    assert.equal(text.includes('重置卡'), false, text)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('添加账号：缺什么写在旁边，填完才能保存，后台程序收到表单里的内容', async () => {
  const backend = fakeBackend(oneAccount())
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', text: '添加账号' })
    // 沿用最后一个号的两个 ID，所以只缺显示名和 key。
    assert.ok(view.find({ text: '待填写：显示名、API Key' }), words(view))
    assert.equal(view.find({ role: 'button', text: '保存' })?.disabled, true)
    await view.type({ label: '显示名' }, '账号 5')
    assert.ok(view.find({ text: '待填写：API Key' }), words(view))
    await view.type({ label: 'API Key' }, ' a-fake-key ')
    assert.equal(view.find({ role: 'button', text: '保存' })?.disabled, false)
    assert.equal(view.find({ text: /待填写/ }), null)
    // key 是密码框，不显示明文。
    assert.equal(words(view).includes('a-fake-key'), false)
    await view.press({ role: 'button', text: '保存' })
    assert.equal(backend.sent.length, 1)
    const input = backend.sent[0].input as { id?: string; name: string; key?: string; orgId: string; projectId: string }
    // 没填的字段不带在请求里。带了 undefined 的话 Orca 会判成 Invalid input，后台程序根本收不到。
    assert.equal('id' in input, false)
    assert.equal(input.name, '账号 5')
    assert.equal(input.key, 'a-fake-key')
    assert.equal(input.orgId, 'org-1')
    assert.equal(input.projectId, 'proj-1')
    assert.ok(view.find({ text: '已添加' }), words(view))
    // 表单关掉了。底下那排按钮里一直有个“添加账号”，所以只看标题。
    assert.equal(view.find({ role: 'heading', text: /编辑账号|添加账号/ }), null)
    const text = words(view)
    assert.ok(text.includes('账号 5'), text)
    assert.ok(view.find({ text: '47%' }), text)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('编辑账号：只改名字时后台程序收不到 key', async () => {
  const backend = fakeBackend(oneAccount())
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', label: '编辑' })
    assert.ok(view.find({ text: '编辑账号' }), words(view))
    // 改的时候 key 不填就是不改，所以只填了名字也能保存。
    assert.equal(view.find({ role: 'button', text: '保存' })?.disabled, false)
    await view.type({ label: '显示名' }, '新名字', { replace: true })
    await view.press({ role: 'button', text: '保存' })
    assert.equal(backend.sent.length, 1, words(view))
    const input = backend.sent[0].input as { id: string; name: string; key?: string; orgId: string; projectId: string }
    assert.equal(input.id, 'a')
    assert.equal(input.name, '新名字')
    assert.equal('key' in input, false)
    assert.equal(input.orgId, 'org-1')
    assert.equal(input.projectId, 'proj-1')
    assert.ok(view.find({ text: '已修改' }), words(view))
    assert.ok(words(view).includes('新名字'), words(view))
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('删除要点两下，第一下之后可以反悔', async () => {
  const backend = fakeBackend(oneAccount())
  const view = await show(backend.host)
  try {
    // 第一下点的是右下角那个垃圾桶图标，它没有字，只有标签。
    await view.press({ role: 'button', label: '删除' })
    assert.ok(view.find({ text: '确定删除该账号？' }), words(view))
    // 重置卡那一块的标题行换成了这句问话和两个按钮，图标和重置卡都不显示。
    assert.ok(cardText(view, '主力').endsWith('确定删除该账号？删除取消'), words(view))
    assert.equal(cardText(view, '主力').includes('重置卡'), false, words(view))
    assert.equal(backend.sent.length, 0)
    await view.press({ text: '取消' })
    assert.equal(view.find({ text: '确定删除该账号？' }), null)
    assert.ok(cardText(view, '主力').endsWith('重置卡无可用卡'), words(view))
    await view.press({ role: 'button', label: '删除' })
    await view.press({ role: 'button', text: '删除' })
    assert.deepEqual(backend.sent, [{ name: 'accounts.remove', input: { id: 'a' } }])
    assert.ok(view.find({ text: '已删除' }), words(view))
    assert.ok(words(view).includes('暂无账号'), words(view))
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('刷新额度、从 CC Switch 导入（新的号用 CC Switch 里的名字，还是默认名的旧号也换过来）', async () => {
  const state = fakeState({ accounts: [accountView('a', { name: '账号一' }), accountView('b', { name: '账号二' })] })
  const sent: { name: string; input: unknown }[] = []
  const backend = fakeBackend(state, {
    'quota.refresh': (input) => {
      sent.push({ name: 'quota.refresh', input })
      return { ok: true as const }
    },
    'accounts.import': () => {
      sent.push({ name: 'accounts.import', input: undefined })
      return { added: 1, skipped: 2, failed: 0, renamed: 2 }
    }
  })
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', text: '刷新额度' })
    assert.deepEqual(sent, [{ name: 'quota.refresh', input: undefined }])
    await view.press({ role: 'button', text: '从 CC Switch 导入' })
    assert.deepEqual(sent[1], { name: 'accounts.import', input: undefined })
    assert.ok(view.find({ text: '已导入 1 个账号；2 个已存在，已跳过；2 个已更新为 CC Switch 中的名称。' }), words(view))
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('只把默认名换成 CC Switch 里的名字时也说一声；CC Switch 里一个智谱的号都没有时提示可以手动加', async () => {
  const renamed = fakeBackend(fakeState(), { 'accounts.import': () => ({ added: 0, skipped: 4, failed: 0, renamed: 3 }) })
  const view = await show(renamed.host)
  try {
    await view.press({ role: 'button', text: '从 CC Switch 导入' })
    assert.ok(view.find({ text: '4 个已存在，已跳过；3 个已更新为 CC Switch 中的名称。' }), words(view))
    clean(view)
  } finally {
    await view.unmount()
  }
  const backend = fakeBackend(fakeState(), { 'accounts.import': () => ({ added: 0, skipped: 0, failed: 0, renamed: 0 }) })
  const empty = await show(backend.host)
  try {
    await empty.press({ role: 'button', text: '从 CC Switch 导入' })
    assert.ok(empty.find({ text: '未在 CC Switch 中找到智谱账号，可点击“添加账号”手动添加。' }), words(empty))
    clean(empty)
  } finally {
    await empty.unmount()
  }
})

test('设置：填错了当场提示，不发请求；填对了发数字', async () => {
  const saved: unknown[] = []
  const backend = fakeBackend(oneAccount(), {
    'settings.save': (input) => {
      saved.push(input)
      return { thresholdPercent: input.thresholdPercent ?? 10, pollSeconds: input.pollSeconds ?? 60 }
    }
  })
  const view = await show(backend.host)
  try {
    assert.equal(view.find({ label: '阈值（%）' })?.props.value, '10')
    await view.type({ label: '阈值（%）' }, 'abc', { replace: true })
    await view.press({ role: 'button', text: '保存设置' })
    assert.ok(view.find({ text: '阈值须为 1 至 50 之间的整数。' }), words(view))
    assert.equal(saved.length, 0)
    await view.type({ label: '阈值（%）' }, '20', { replace: true })
    await view.type({ label: '轮询间隔（秒）' }, '5', { replace: true })
    await view.press({ role: 'button', text: '保存设置' })
    assert.ok(view.find({ text: '轮询间隔须为 10 至 3600 之间的整数（秒）。' }), words(view))
    assert.equal(saved.length, 0)
    await view.type({ label: '轮询间隔（秒）' }, '120', { replace: true })
    await view.press({ role: 'button', text: '保存设置' })
    assert.deepEqual(saved, [{ thresholdPercent: 20, pollSeconds: 120 }])
    assert.ok(view.find({ text: '设置已保存' }), words(view))
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('后台程序没做成时写的原因原样显示在面板上；拿不到状态时也说一声', async () => {
  const failing = fakeBackend(oneAccount(), {
    'accounts.save': () => ({ ok: false, error: 'API Key 中不能含有空格，请检查是否复制有误' })
  })
  const view = await show(failing.host)
  try {
    await view.press({ role: 'button', label: '编辑' })
    await view.type({ label: '显示名' }, '改成这样', { replace: true })
    await view.press({ role: 'button', text: '保存' })
    assert.ok(view.find({ text: 'API Key 中不能含有空格，请检查是否复制有误' }), words(view))
    // 没做成时表单留着，改一改还能再存。
    assert.ok(view.find({ text: '编辑账号' }), words(view))
    assert.equal(view.find({ role: 'button', text: '保存' })?.disabled, false)
    clean(view)
  } finally {
    await view.unmount()
  }
  const gone = mockHost({
    requests: {
      'state.get': () => {
        throw hostError('unavailable', '后台程序没起来')
      }
    }
  })
  const second = await show(gone)
  try {
    assert.ok(second.find({ text: /^无法获取后台程序状态/ }), words(second))
    assert.deepEqual(second.errors, [], words(second))
  } finally {
    await second.unmount()
  }
})

test('后台程序说状态变了，面板重新拿一次状态', async () => {
  let pulls = 0
  const backend = fakeBackend(oneAccount(), {
    'state.get': () => {
      pulls += 1
      return oneAccount()
    }
  })
  const view = await show(backend.host)
  try {
    const before = pulls
    await view.post('state.changed', { at: Date.now() })
    assert.ok(pulls > before, `${before} → ${pulls}`)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('还没接管时置顶说明：Claude Code 在用哪个号，中转下一个请求会用哪个号', async () => {
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', { name: '账号 1', next: true, quota: okQuota() }),
        accountView('b', { name: '账号 3', inUse: true, quota: okQuota(5000) }),
        accountView('c', { name: '账号 2', quota: okQuota() })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    const text = words(view)
    assert.ok(
      text.includes('Claude Code 当前直连智谱，请求不经过插件。接管后，每个请求使用排在最前的额度充足账号，额度用完后自动切换至下一个，当前为 账号 1。'),
      text
    )
    assert.equal(view.findAll({ text: '使用中' }).length, 1)
    // 顺位不写在卡片上。
    assert.equal(view.findAll({ text: '下一顺位' }).length, 0)
    assert.ok(text.includes('暂无切换记录'), text)
    assert.equal(view.find({ role: 'button', text: '接管' })?.disabled, false)
    assert.equal(view.find({ role: 'button', text: '暂停接管' }), null)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('列表里没有带 key 的号时，置顶说明说清楚，“接管”是灰的', async () => {
  const backend = fakeBackend(fakeState({ accounts: [accountView('a', { name: '账号 1', quota: okQuota(), hasKey: false })] }))
  const view = await show(backend.host)
  try {
    assert.ok(words(view).includes('列表中没有已配置 API Key 的账号，添加后才能接管。'), words(view))
    assert.equal(view.find({ role: 'button', text: '接管' })?.disabled, true)
    clean(view)
  } finally {
    await view.unmount()
  }
})

/** 接管中的状态，测试里随手改几项。 */
const taken = (overrides: Partial<Takeover> = {}): Takeover =>
  takeoverState({ active: true, mode: 'on', pointsTo: 'proxy', host: '127.0.0.1:15730', ...overrides })

test('接管要点两下：第一下只问一句，确认了才发请求', async () => {
  let state = fakeState({ accounts: [accountView('a', { name: '主力', next: true, quota: okQuota() })] })
  const sent: unknown[] = []
  const backend = fakeBackend(state, {
    'state.get': () => state,
    'takeover.start': () => {
      sent.push('takeover.start')
      state = { ...state, takeover: taken() }
      return state.takeover
    }
  })
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', text: '接管' })
    assert.ok(words(view).includes('即将把 ~/.claude/settings.json 和 ~/.claude.json 改为经过插件，修改前将在原文件旁各保留一份备份。是否确认？'), words(view))
    assert.deepEqual(sent, [])
    // 反悔了什么都没发生。
    await view.press({ text: '取消' })
    assert.equal(view.find({ role: 'button', text: '确认接管' }), null)
    assert.ok(words(view).includes('未接管'), words(view))
    await view.press({ role: 'button', text: '接管' })
    await view.press({ role: 'button', text: '确认接管' })
    assert.deepEqual(sent, ['takeover.start'])
    const text = words(view)
    assert.ok(text.includes('已接管'), text)
    // 常驻的那一块只说一句。哪个账号在用，卡片上有“使用中”；MCP 要新开会话这件事只写在下面一次性的提示里。
    assert.ok(text.includes('Claude Code 的模型请求和 MCP 均经过插件。'), text)
    assert.equal(text.includes('MCP 需在新开的会话中才会经过插件'), false, text)
    assert.ok(text.includes('接管完成。MCP 需在新开的 Claude Code 会话中才会经过插件。'), text)
    assert.equal(view.find({ role: 'button', text: '接管' }), null)
    assert.ok(view.find({ role: 'button', text: '暂停接管' }), text)
    clean(view)
  } finally {
    await view.unmount()
  }
})

/** 把成功类提示挂的时间调短，走完测试再调回去。 */
function quickNotices(): () => void {
  const before = panel.panelOptions.noticeMs
  panel.panelOptions.noticeMs = 60
  return () => {
    panel.panelOptions.noticeMs = before
  }
}

test('成功类的提示过一会儿自己消失：“接管完成”那句没了，常驻的“已接管”那一块还在', async () => {
  const restore = quickNotices()
  let state = fakeState({ accounts: [accountView('a', { name: '主力', next: true, quota: okQuota() })] })
  const backend = fakeBackend(state, {
    'state.get': () => state,
    'takeover.start': () => {
      state = { ...state, takeover: taken() }
      return state.takeover
    }
  })
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', text: '接管' })
    await view.press({ role: 'button', text: '确认接管' })
    const done = '接管完成。MCP 需在新开的 Claude Code 会话中才会经过插件。'
    assert.ok(view.find({ text: done }), words(view))
    await sleep(150)
    await view.settled()
    assert.equal(view.find({ text: done }), null, words(view))
    assert.ok(words(view).includes('已接管'), words(view))
    clean(view)
  } finally {
    restore()
    await view.unmount()
  }
})

test('出错的提示不自己消失，要留到下一次操作', async () => {
  const restore = quickNotices()
  const backend = fakeBackend(oneAccount(), {
    'takeover.start': () => ({ ok: false, error: '中转未运行，请稍后再试。' })
  })
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', text: '接管' })
    await view.press({ role: 'button', text: '确认接管' })
    assert.ok(view.find({ text: '中转未运行，请稍后再试。' }), words(view))
    await sleep(150)
    await view.settled()
    assert.ok(view.find({ text: '中转未运行，请稍后再试。' }), words(view))
    clean(view)
  } finally {
    restore()
    await view.unmount()
  }
})

test('提示换了一句以后，旧的那句的计时器不会把新的清掉', async () => {
  const restore = quickNotices()
  let state = fakeState({ accounts: [accountView('a', { name: '主力', next: true, quota: okQuota() })] })
  const backend = fakeBackend(state, {
    'state.get': () => state,
    'takeover.start': () => {
      state = { ...state, takeover: taken() }
      return state.takeover
    },
    'accounts.import': () => ({ ok: false, error: '无法读取 CC Switch 的数据库。' })
  })
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', text: '接管' })
    await view.press({ role: 'button', text: '确认接管' })
    assert.ok(view.find({ text: '接管完成。MCP 需在新开的 Claude Code 会话中才会经过插件。' }), words(view))
    // 成功的那句还挂着的时候，又出了一次错。
    await view.press({ role: 'button', text: '从 CC Switch 导入' })
    assert.ok(view.find({ text: '无法读取 CC Switch 的数据库。' }), words(view))
    await sleep(150)
    await view.settled()
    assert.ok(view.find({ text: '无法读取 CC Switch 的数据库。' }), words(view))
    clean(view)
  } finally {
    restore()
    await view.unmount()
  }
})

test('接管时后台程序没做成：原因原样显示，还是“未接管”', async () => {
  const backend = fakeBackend(oneAccount(), {
    'takeover.start': () => ({ ok: false, error: '~/.claude/settings.json 当前指向 api.other-vendor.example，并非智谱。请先将 Claude Code 切回智谱后再接管' })
  })
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', text: '接管' })
    await view.press({ role: 'button', text: '确认接管' })
    assert.ok(view.find({ text: '~/.claude/settings.json 当前指向 api.other-vendor.example，并非智谱。请先将 Claude Code 切回智谱后再接管' }), words(view))
    assert.ok(words(view).includes('未接管'), words(view))
    assert.equal(view.find({ role: 'button', text: '接管' })?.disabled, false)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('暂停也要点两下，问的时候说清楚 key 用哪个号的', async () => {
  let state = fakeState({ accounts: [accountView('a', { name: '主力', next: true, inUse: true, quota: okQuota() })], takeover: taken() })
  const sent: unknown[] = []
  const backend = fakeBackend(state, {
    'state.get': () => state,
    'takeover.pause': () => {
      sent.push('takeover.pause')
      state = { ...state, takeover: takeoverState({ mode: 'paused' }) }
      return state.takeover
    }
  })
  const view = await show(backend.host)
  try {
    await view.press({ role: 'button', text: '暂停接管' })
    assert.ok(view.find({ text: '暂停后两个文件将恢复为直连，API Key 使用 主力 的。是否确认？' }), words(view))
    assert.deepEqual(sent, [])
    await view.press({ text: '取消' })
    assert.equal(view.find({ role: 'button', text: '确认暂停' }), null)
    await view.press({ role: 'button', text: '暂停接管' })
    await view.press({ role: 'button', text: '确认暂停' })
    assert.deepEqual(sent, ['takeover.pause'])
    const text = words(view)
    assert.ok(text.includes('已暂停接管，两个配置文件已恢复为直连。'), text)
    assert.ok(text.includes('配置当前为智谱直连，插件不会修改该配置。再次点击“接管”后，请求将重新经过插件。'), text)
    assert.equal(view.find({ role: 'button', text: '接管' })?.disabled, false)
    assert.equal(view.find({ role: 'button', text: '暂停接管' }), null)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('接管中的几种情况各有一块说明：被改回直连、被切到别家、看不懂配置、MCP 没走插件', async () => {
  const cases: [Takeover, string[]][] = [
    [taken({ active: false, pointsTo: 'zhipu', host: 'open.bigmodel.cn' }), ['配置已恢复为直连', '插件将在数秒内自动重新接管。如需停止接管，请点击“暂停接管”。']],
    [
      taken({ active: false, pointsTo: 'other', host: 'api.other-vendor.example' }),
      ['Claude Code 已切换至其他服务商', '~/.claude/settings.json 当前指向 api.other-vendor.example，插件不会修改该配置；切回智谱后将自动重新接管。']
    ],
    [taken({ active: false, pointsTo: 'unknown', host: '' }), ['配置未指向插件', '插件无法读取 ~/.claude/settings.json，或无法识别其中的地址。']],
    [
      taken({ strayMcps: ['zread', 'web-reader'], note: { tone: 'info', text: 'zread 的配置被改回直连，插件已经改回走中转。' } }),
      ['已接管', '以下 MCP 未经过插件：zread、web-reader', 'zread 的配置被改回直连，插件已经改回走中转。']
    ],
    [
      taken({ note: { tone: 'danger', text: '模型请求已经走中转，但 MCP 还直连智谱' } }),
      ['模型请求已经走中转，但 MCP 还直连智谱']
    ]
  ]
  for (const [takeover, expected] of cases) {
    const backend = fakeBackend(fakeState({ accounts: [accountView('a', { name: '主力', next: true, quota: okQuota() })], takeover }))
    const view = await show(backend.host)
    try {
      // 哪种情况都留着“暂停接管”，不想让它管了随时能停。
      assert.ok(view.find({ role: 'button', text: '暂停接管' }), words(view))
      assert.equal(view.find({ role: 'button', text: '接管' }), null)
      for (const text of expected) assert.ok(words(view).includes(text), `${text}\n${words(view)}`)
      assert.equal(words(view).includes('未接管'), false, words(view))
      clean(view)
    } finally {
      await view.unmount()
    }
  }
})

test('中转没在听、或者配置指向别家时，“接管”是灰的，旁边写原因', async () => {
  const deaf = fakeBackend(
    fakeState({
      accounts: [accountView('a', { name: '主力', next: true, quota: okQuota() })],
      proxy: { ...fakeState().proxy, listening: false, error: 'listen EADDRINUSE: address already in use 127.0.0.1:15730' }
    })
  )
  const view = await show(deaf.host)
  try {
    assert.equal(view.find({ role: 'button', text: '接管' })?.disabled, true)
    assert.ok(words(view).includes('中转未运行，请先排除故障后再接管。'), words(view))
    clean(view)
  } finally {
    await view.unmount()
  }
  const elsewhere = fakeBackend(
    fakeState({ accounts: [accountView('a', { name: '主力', next: true, quota: okQuota() })], takeover: takeoverState({ pointsTo: 'other', host: 'api.other-vendor.example' }) })
  )
  const other = await show(elsewhere.host)
  try {
    assert.equal(other.find({ role: 'button', text: '接管' })?.disabled, true)
    assert.ok(words(other).includes('~/.claude/settings.json 当前指向 api.other-vendor.example，请先将 Claude Code 切回智谱。'), words(other))
    clean(other)
  } finally {
    await other.unmount()
  }
})

test('不可用的原因写在提示行里：额度不足是黄色，异常停用、暂时停用是红色；不再挂状态的牌子', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const until = now + 5 * MINUTE
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', {
          name: '账号 1',
          rank: 1,
          quota: okQuota(14300, 12000, now),
          skipped: { kind: 'low', detail: '5 小时额度剩余 5%，低于阈值 10%', until: null }
        }),
        accountView('b', { name: '账号 2', rank: 0, next: true, quota: okQuota(8000, 12000, now) }),
        accountView('c', {
          name: '账号 3',
          rank: 2,
          quota: okQuota(8000, 12000, now),
          skipped: { kind: 'error', detail: '额度已用完（HTTP 429 1308），待下一轮查询确认', until: null }
        }),
        accountView('d', {
          name: '账号 4',
          rank: 3,
          quota: okQuota(8000, 12000, now),
          skipped: { kind: 'backoff', detail: '连续 3 次请求异常（最近一次 HTTP 503 500）', until }
        })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    const text = words(view)
    // 额度不足的原因写出来，黄色，带警示图标。百分比还是红的。
    const low = view.find({ type: 'Callout', text: '5 小时额度剩余 5%，低于阈值 10%' })
    assert.equal(low?.props.tone, 'warning')
    assert.equal(low?.props.icon, 'warning')
    assert.equal(view.find({ text: '5%' })?.props.tone, 'danger')
    // 异常停用和暂时停用是红色，带错误的图标。暂时停用写到什么时候。
    const fault = view.find({ type: 'Callout', text: '额度已用完（HTTP 429 1308），待下一轮查询确认' })
    assert.equal(fault?.props.tone, 'danger')
    assert.equal(fault?.props.icon, 'error')
    const backoff = view.find({ type: 'Callout', text: /^连续 3 次请求异常/ })
    assert.equal(backoff?.props.tone, 'danger')
    assert.equal(backoff?.props.icon, 'error')
    assert.ok(text.includes(`连续 3 次请求异常（最近一次 HTTP 503 500），暂停使用至 ${clock(until, now)}`), text)
    // 提示行一共这三条：账号 2 没有原因，也没接管，所以没人有“还能用多久”。
    assert.equal(view.findAll({ type: 'Callout', text: /^按近期用量估算/ }).length, 0)
    // 只有账号 2 能切。
    assert.equal(view.findAll({ role: 'button', text: '设为接管后首选' }).length, 1)
    assert.equal(view.findAll({ role: 'button', text: '切换到该账号' }).length, 0)
    // 状态牌子没有了：面板上的牌子只剩中转状态。
    assert.deepEqual(
      view.findAll({ type: 'Badge' }).map((badge) => badge.text),
      ['中转运行中']
    )
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('换号记录和最近的请求里写了用了哪个号、换了几次', async () => {
  const backend = fakeBackend(
    fakeState({
      accounts: [accountView('a', { name: '账号 1', next: true, quota: okQuota() })],
      switches: [
        { at: AT, from: '账号 1', to: '账号 2', reason: '额度已用完（HTTP 429 1308）', kind: 'quota', path: '/api/anthropic/v1/messages' },
        { at: AT + 1000, from: '账号 1', to: '账号 2', reason: '触发限速（HTTP 429 1302）', kind: 'rate', path: '/api/anthropic/v1/messages' }
      ],
      log: [
        { at: AT, method: 'POST', path: '/api/anthropic/v1/messages', status: 200, ms: 1840, account: '账号 2', attempts: 2 },
        { at: AT + 1, method: 'POST', path: '/api/anthropic/v1/messages', status: 503, ms: 12, account: null, attempts: 3 },
        { at: AT + 2, method: 'GET', path: '/api/mcp/web_reader/mcp', status: 200, ms: 300, account: '账号 1', attempts: 1 }
      ]
    })
  )
  const view = await show(backend.host)
  try {
    const text = words(view)
    // 新的在前。
    assert.equal(view.findAll({ text: / 账号 1 → 账号 2$/ }).length, 2)
    assert.ok(text.indexOf('触发限速（HTTP 429 1302） · /api/anthropic/v1/messages') < text.indexOf('额度已用完（HTTP 429 1308） · /api/anthropic/v1/messages'), text)
    assert.equal(view.findAll({ text: '限速' }).length, 1)
    assert.equal(view.findAll({ text: '额度用完' }).length, 1)
    assert.ok(text.includes('使用 账号 2，切换 1 次账号'), text)
    assert.ok(text.includes('未使用任何账号'), text)
    assert.ok(text.includes('使用 账号 1'), text)
    clean(view)
  } finally {
    await view.unmount()
  }
})

test('面板连着真的后台程序：加一个号，额度和重置卡随后到；key 只在加密存储里', async () => {
  main.runtimeOptions.fetchQuota = async () => parsed(8000)
  // 后台程序查到一张 5 小时卡，20 小时后到期。
  main.runtimeOptions.fetchCards = async () => [{ tier: 'fiveHour' as const, expiresAt: Date.now() + 20 * HOUR, recordId: 1, grantType: 'DIRECT' }]
  const worker = await mountWorker(main)
  try {
    // 等中转真的在听，面板一打开就是准的状态。
    for (let i = 0; i < 50; i += 1) {
      if ((await worker.request('proxy.info')).listening) break
      await sleep(100)
    }
    const view = await mount(panel, { host: worker.host })
    try {
      assert.ok(words(view).includes('暂无账号'), words(view))
      await view.press({ role: 'button', text: '添加账号' })
      await view.type({ label: '显示名' }, '账号 1')
      await view.type({ label: 'API Key' }, 'fake key with spaces')
      await view.type({ label: '团队组织 ID' }, 'org-1')
      await view.type({ label: '团队项目 ID' }, 'proj-1')
      await view.press({ role: 'button', text: '保存' })
      // 后台程序拒绝的话，它写的原因原样回到面板上。
      assert.ok(view.find({ text: 'API Key 中不能含有空格，请检查是否复制有误' }), words(view))
      assert.ok(view.find({ text: '添加账号' }), words(view))
      await view.type({ label: 'API Key' }, 'fake-key-aaaaaaaaaaaaaaaa', { replace: true })
      await view.press({ role: 'button', text: '保存' })
      assert.ok(view.find({ text: '已添加' }), words(view))
      // 额度和重置卡是后台查的，查完才到面板上：重置卡一张列一行。
      let cardLines: string[] = []
      for (let i = 0; i < 50; i += 1) {
        await sleep(20)
        await view.post('state.changed', { at: Date.now() })
        cardLines = lines(view).filter((line) => line.includes(' 后到期'))
        if (cardLines.length > 0) break
      }
      const text = words(view)
      assert.ok(text.includes('账号 1'), text)
      assert.ok(text.includes('47%'), text)
      assert.ok(lines(view).includes('重置卡'), text)
      // 后台程序查到的是一张 20 小时后到期的 5 小时卡。查完到面板画出来隔了几百毫秒，所以是 20h 或 19h 多分钟。这一档用过，右边是能点的“使用”。
      assert.equal(cardLines.length, 1, text)
      assert.match(cardLines[0] ?? '', /^5 小时·(?:20h|19h 5\dm) 后到期使用$/)
      assert.equal(view.find({ role: 'button', text: '使用' })?.disabled, false)
      // 24 小时内到期，写成黄色。
      assert.equal(view.find({ text: / 后到期$/ })?.props.tone, 'warning')
      assert.equal(text.includes('fake-key-aaaaaaaaaaaaaaaa'), false)
      clean(view)
      const data = worker.host.data()
      assert.deepEqual(Object.keys(data.secrets).filter((name) => name.startsWith('account-key:')).length, 1)
      assert.equal(JSON.stringify(data.storage).includes('fake-key-aaaaaaaaaaaaaaaa'), false)
      const state: State = await worker.request('state.get')
      assert.deepEqual(state.accounts.map((account) => account.name), ['账号 1'])
      assert.equal(state.accounts[0].quota?.ok, true)
    } finally {
      await view.unmount()
    }
  } finally {
    await worker.deactivate()
  }
})

test('读数不全的号：刚加进来还没查、没有 API Key、额度查询失败、有的时间认不出来', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', { name: '还没查', rank: 0, next: true }),
        accountView('b', {
          name: '没 key 的',
          rank: 3,
          hasKey: false,
          quota: { at: now, ok: false, error: '该账号尚未配置 API Key', cards: null, cardsError: null, fiveHour: null, week: null, failures: 5, minutesLeft: null }
        }),
        accountView('c', {
          name: '认不出',
          rank: 1,
          quota: {
            ...okQuota(0, 12000, now),
            fiveHour: { usage: 15000, used: 0, left: 1, resetsAt: null },
            week: { usage: 66000, used: 12000, left: 54000 / 66000, resetsAt: now + 2 * HOUR },
            // 已经过去的一张写已到期，认不出到期时刻的排在最后。5 小时档一点没用过，那张卡的按钮是灰的。
            cards: [
              { tier: 'fiveHour', expiresAt: now - MINUTE, recordId: 1, grantType: 'DIRECT' },
              { tier: 'week', expiresAt: null, recordId: 2, grantType: 'GLOBAL' }
            ]
          }
        }),
        accountView('d', {
          name: '查失败',
          rank: 2,
          quota: { at: now, ok: false, error: '连接智谱超时', cards: null, cardsError: null, fiveHour: null, week: null, failures: 1, minutesLeft: null }
        })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    // 刚加进来还没查：只写“尚未查询额度”，没有进度条，重置卡那一块只有编辑和删除两个图标。它有 key，所以能切。
    assert.equal(cardText(view, '还没查'), '还没查设为接管后首选尚未查询额度')
    assert.deepEqual(childTypes(view, '还没查'), ['Row', 'Text', 'Separator', 'Row'])
    // 没有 API Key：一行黄色的提示，没有切换按钮，也没有 ⓘ。
    assert.equal(cardText(view, '没 key 的'), '没 key 的未配置 API Key，无法查询额度')
    assert.equal(view.find({ type: 'Callout', text: '未配置 API Key，无法查询额度' })?.props.tone, 'warning')
    // 额度查询失败：一行红色的提示，带着原因。
    assert.equal(cardText(view, '查失败'), '查失败设为接管后首选额度查询失败：连接智谱超时')
    assert.equal(view.find({ type: 'Callout', text: '额度查询失败：连接智谱超时' })?.props.tone, 'danger')
    // 认不出的那个号：没开始计时的档、已经过去的卡、认不出到期时刻的卡各有一句。ⓘ 里只写得出的一档，整个面板也只有这一个 ⓘ。
    // 5 小时档没用过，那张 5 小时卡的按钮是灰的，字是“无需重置”；每周档用过，那张卡的“使用”能点。
    assert.equal(cardText(view, '认不出'), '认不出设为接管后首选5 小时100%尚未开始计时每周82%2h 后重置重置卡5 小时·已到期无需重置每周·到期时间未知使用')
    assert.equal(view.find({ role: 'button', text: '无需重置' })?.disabled, true)
    assert.deepEqual(
      iconButtons(view, '查看具体时间').map((button) => button.props.tooltip),
      [`重置：每周 ${clock(now + 2 * HOUR, now)}。`]
    )
    assert.equal(view.find({ text: '已到期' })?.props.muted, true)
    assert.equal(view.find({ text: '到期时间未知' })?.props.muted, true)
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('“还能用多久”只给使用中的账号写，估不出就不写；卡片从上到下是头部、两档额度、提示行、分隔线、重置卡', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', { name: '在用', rank: 0, inUse: true, quota: { ...okQuota(8000, 12000, now), minutesLeft: 130 } }),
        accountView('b', { name: '乙', rank: 1, next: true, quota: { ...okQuota(8000, 12000, now), minutesLeft: 130 } }),
        accountView('c', { name: '丙', rank: 2, quota: okQuota(8000, 12000, now) }),
        accountView('d', {
          name: '有卡',
          rank: 3,
          quota: { ...okQuota(8000, 12000, now), cards: [{ tier: 'week', expiresAt: now + 2 * DAY, recordId: 2, grantType: 'GLOBAL' }] }
        })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    // 乙也估得出 130 分钟，但它没在用，不写。丙估不出，也不写。
    const estimates = view.findAll({ type: 'Callout', text: /^按近期用量估算/ })
    assert.deepEqual(
      estimates.map((item) => item.text),
      ['按近期用量估算，约 2h 10m 后用完']
    )
    // 默认样式的提示行（中性的色线），带信息的图标。
    assert.equal(estimates[0]?.props.icon, 'info')
    assert.equal(estimates[0]?.props.tone, 'neutral')
    // 卡片从上到下：头部一行、两档额度、提示行、分隔线、重置卡。有卡的时候重置卡是一个盒子（标题行加每张卡一行）。
    assert.deepEqual(childTypes(view, '在用'), ['Row', 'Box', 'Callout', 'Separator', 'Row'])
    assert.deepEqual(childTypes(view, '丙'), ['Row', 'Box', 'Separator', 'Row'])
    assert.deepEqual(childTypes(view, '有卡'), ['Row', 'Box', 'Separator', 'Box'])
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('“使用”能不能点照智谱官网的做法：这一档用过才能点；不能点时按钮是灰的，字换成原因', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const backend = fakeBackend(
    fakeState({
      accounts: [
        // 5 小时档一点没用过，每周档用过。
        accountView('a', {
          name: '甲',
          rank: 0,
          quota: {
            ...okQuota(0, 12000, now),
            fiveHour: { usage: 15000, used: 0, left: 1, resetsAt: null },
            cards: [
              { tier: 'fiveHour', expiresAt: now + 2 * DAY, recordId: 1, grantType: 'DIRECT' },
              { tier: 'week', expiresAt: now + 3 * DAY, recordId: 2, grantType: 'GLOBAL' }
            ]
          }
        }),
        // 显示上四舍五入是 100%，其实已经用了一点：照样能点。
        accountView('b', { name: '乙', rank: 1, quota: { ...okQuota(30, 12000, now), cards: [{ tier: 'fiveHour', expiresAt: now + 2 * DAY, recordId: 3, grantType: 'DIRECT' }] } }),
        // 额度没查到，重置卡查到了：卡照样列，按钮是灰的。
        accountView('c', {
          name: '丙',
          rank: 2,
          quota: { at: now, ok: false, error: '连接智谱超时', cards: [{ tier: 'week', expiresAt: now + 2 * DAY, recordId: 4, grantType: 'GLOBAL' }], cardsError: null, fiveHour: null, week: null, failures: 1, minutesLeft: null }
        }),
        // 一张认不出编号；另一张是周卡，可这个号没有每周这一档。5 小时那档总量是 0、也一点没用过：剩余比例算出来是 0，照样不能点。
        accountView('d', {
          name: '丁',
          rank: 3,
          quota: {
            ...okQuota(8000, 0, now),
            fiveHour: { usage: 0, used: 0, left: 0, resetsAt: null },
            week: null,
            cards: [
              { tier: 'week', expiresAt: null, recordId: null, grantType: '' },
              { tier: 'week', expiresAt: now + DAY, recordId: 5, grantType: 'GLOBAL' },
              { tier: 'fiveHour', expiresAt: now + 4 * DAY, recordId: 6, grantType: 'DIRECT' }
            ]
          }
        }),
        // 5 小时档的重置时刻已经过了，新一轮读数还没到：看到的已用量是旧的，不能点。
        accountView('e', {
          name: '戊',
          rank: 4,
          quota: {
            ...okQuota(8000, 12000, now),
            fiveHour: { usage: 15000, used: 9000, left: 0.4, resetsAt: now - 60_000 },
            cards: [{ tier: 'fiveHour', expiresAt: now + 2 * DAY, recordId: 7, grantType: 'DIRECT' }]
          }
        })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    const shown = lines(view).join(' | ')
    assert.ok(shown.includes('5 小时·2d 后到期无需重置'), shown)
    assert.ok(shown.includes('每周·3d 后到期使用'), shown)
    assert.ok(shown.includes('5 小时·2d 后到期使用'), shown)
    assert.equal(view.find({ text: '100%' })?.props.tone, 'success')
    assert.ok(shown.includes('每周·2d 后到期尚未查询额度'), shown)
    assert.ok(shown.includes('每周·到期时间未知不可用'), shown)
    assert.ok(shown.includes('每周·1d 后到期无此档位'), shown)
    assert.ok(shown.includes('5 小时·4d 后到期无需重置'), shown)
    assert.ok(shown.includes('5 小时·2d 后到期等待刷新'), shown)
    // 灰的按钮点不了；能点的“使用”只有两个。
    for (const grey of ['无需重置', '尚未查询额度', '不可用', '无此档位', '等待刷新']) {
      assert.equal(view.find({ role: 'button', text: grey })?.disabled, true, grey)
    }
    const usable = view.findAll({ role: 'button', text: '使用' })
    assert.equal(usable.length, 2, words(view))
    assert.equal(usable.some((button) => button.disabled), false)
    // 丙额度没查到：ⓘ 照样有，只写卡的到期时刻，不写两档的旧读数。
    assert.equal(
      iconButtons(view, '查看具体时间').map((button) => button.props.tooltip)[2],
      `重置卡到期：每周 ${clock(now + 2 * DAY, now)}。`
    )
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('点“使用”先问一句，再点一下才真去用；可以反悔；成了提示一句，那一行收回去', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  let state = fakeState({
    accounts: [
      accountView('a', {
        name: '甲',
        rank: 0,
        quota: {
          ...okQuota(8000, 12000, now),
          cards: [
            { tier: 'fiveHour', expiresAt: now + 2 * DAY, recordId: 1, grantType: 'DIRECT' },
            { tier: 'week', expiresAt: now + 3 * DAY, recordId: 2, grantType: 'GLOBAL' }
          ]
        }
      })
    ]
  })
  // 和真的后台程序一样：用掉了哪张，列表里就没那张了。
  const sent: { name: string; input: unknown }[] = []
  const backend = fakeBackend(state, {
    'state.get': () => state,
    'cards.use': (input) => {
      sent.push({ name: 'cards.use', input })
      const account = state.accounts[0]
      if (account.quota) {
        const quota = account.quota
        state = { ...state, accounts: [{ ...account, quota: { ...quota, cards: (quota.cards ?? []).filter((card) => card.recordId !== input.recordId) } }] }
      }
      return { ok: true as const, tier: 'week' as const }
    }
  })
  const view = await show(backend.host)
  try {
    assert.equal(view.findAll({ role: 'button', text: '使用' }).length, 2)
    // 第一下只是问一句：那一行换成问话和两个按钮，什么都没发出去。用了周卡，5 小时额度会一起回满，所以多问半句。
    await view.press(view.findAll({ role: 'button', text: '使用' })[1])
    assert.ok(lines(view).includes('确定使用每周重置卡？5 小时额度会一并重置。使用取消'), words(view))
    assert.equal(sent.length, 0)
    // 反悔：那一行变回原样。
    await view.press({ text: '取消' })
    assert.equal(view.find({ text: /确定使用/ }), null)
    assert.ok(lines(view).includes('每周·3d 后到期使用'), words(view))
    assert.equal(sent.length, 0)
    // 再点，这一回确认。原来那一行的按钮换成了确认行，所以“使用”还是两个：第一张卡的，加上确认行的。
    await view.press(view.findAll({ role: 'button', text: '使用' })[1])
    const buttons = view.findAll({ role: 'button', text: '使用' })
    assert.equal(buttons.length, 2, words(view))
    await view.press(buttons[1])
    // 发给后台程序的只有账号和那一张卡的编号，没有别的字段。
    assert.deepEqual(sent, [{ name: 'cards.use', input: { id: 'a', recordId: 2 } }])
    assert.deepEqual(Object.keys(sent[0].input as object).sort(), ['id', 'recordId'])
    const notices = nodes(view).filter((node) => node.type === 'Callout').map(nodeText)
    assert.ok(notices.includes('已使用每周重置卡。'), words(view))
    assert.equal(nodes(view).find((node) => node.type === 'Callout' && nodeText(node) === '已使用每周重置卡。')?.props?.tone, 'success')
    // 确认行收回去，用掉的那张卡也不在列表里了，另一张还在。
    assert.equal(view.find({ text: /确定使用/ }), null)
    assert.equal(words(view).includes('3d 后到期'), false, words(view))
    assert.ok(lines(view).includes('5 小时·2d 后到期使用'), words(view))
    // 5 小时卡的问话不带那半句。
    await view.press(view.findAll({ role: 'button', text: '使用' })[0])
    assert.ok(lines(view).includes('确定使用 5 小时重置卡？使用取消'), words(view))
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('没成时把后台程序写的原因原样显示，前面带上“使用失败：”；确认行收回去，卡还在', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const sent: { name: string; input: unknown }[] = []
  let reason = ''
  const backend = fakeBackend(
    fakeState({
      accounts: [accountView('a', { name: '甲', rank: 0, quota: { ...okQuota(8000, 12000, now), cards: [{ tier: 'week', expiresAt: now + 3 * DAY, recordId: 2, grantType: 'GLOBAL' }] } })]
    }),
    {
      'cards.use': (input) => {
        sent.push({ name: 'cards.use', input })
        return { ok: false, error: reason }
      }
    }
  )
  const view = await show(backend.host)
  try {
    // 智谱的原话、后台程序自己的说法，都原样接在“使用失败：”后面。连不上、超时不算这一种，见下一个测试。
    const reasons = ['指定的重置次数不可用，请刷新后重试', '该重置卡已不可用，列表已刷新', '系统繁忙']
    for (const text of reasons) {
      reason = text
      // 只有一张卡：点了一下以后，面板上那个“使用”就是确认行里的。
      await view.press(view.findAll({ role: 'button', text: '使用' })[0])
      assert.ok(lines(view).includes('确定使用每周重置卡？5 小时额度会一并重置。使用取消'), words(view))
      await view.press(view.findAll({ role: 'button', text: '使用' })[0])
      assert.deepEqual(sent[sent.length - 1], { name: 'cards.use', input: { id: 'a', recordId: 2 } })
      const notice = nodes(view).find((node) => node.type === 'Callout' && nodeText(node).startsWith('使用失败'))
      assert.equal(nodeText(notice), `使用失败：${text}`)
      assert.equal(notice?.props?.tone, 'danger')
      assert.equal(view.find({ text: /确定使用/ }), null)
      assert.ok(lines(view).includes('每周·3d 后到期使用'), words(view))
    }
    assert.equal(sent.length, reasons.length)
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('说不准那一张用没用掉时（连不上、超时）：后台程序写的那句话原样显示，黄色，不写成“使用失败”', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const text = '未能确认这张卡是否已使用：连接智谱超时。已重新查询额度和重置卡，请以列表为准。'
  const backend = fakeBackend(
    fakeState({
      accounts: [accountView('a', { name: '甲', rank: 0, quota: { ...okQuota(8000, 12000, now), cards: [{ tier: 'week', expiresAt: now + 3 * DAY, recordId: 2, grantType: 'GLOBAL' }] } })]
    }),
    { 'cards.use': () => ({ ok: false, uncertain: true, error: text }) }
  )
  const view = await show(backend.host)
  try {
    // 只有一张卡：两下都是确认行里的“使用”。
    await view.press(view.findAll({ role: 'button', text: '使用' })[0])
    await view.press(view.findAll({ role: 'button', text: '使用' })[0])
    const notice = nodes(view).find((node) => node.type === 'Callout' && nodeText(node) === text)
    assert.ok(notice, words(view))
    assert.equal(notice?.props?.tone, 'warning')
    assert.equal(nodes(view).some((node) => node.type === 'Callout' && nodeText(node).startsWith('使用失败')), false, words(view))
    assert.equal(view.find({ text: /确定使用/ }), null)
    // 卡还在列表里：用没用掉要看重查以后的列表，面板不自己猜。
    assert.ok(lines(view).includes('每周·3d 后到期使用'), words(view))
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

// 等后台程序回答的时候按钮是灰的，这一条在这里测不了：`press` 和 `settled()` 都要等面板稳定，
// 重画也是到那时才落到 `tree()` 上，所以“正在等回答”的中间状态看不到。

test('等不到后台程序的回答（等得太久，或者回答没送回来）：也算说不准，黄色提示一句，不写成“使用失败”；请求根本没送到的才写“使用失败”', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  let thrown: unknown = Object.assign(new Error('请求超时'), { code: 'timeout' })
  const backend = fakeBackend(
    fakeState({
      accounts: [accountView('a', { name: '甲', rank: 0, quota: { ...okQuota(8000, 12000, now), cards: [{ tier: 'week', expiresAt: now + 3 * DAY, recordId: 2, grantType: 'GLOBAL' }] } })]
    }),
    {
      'cards.use': () => {
        throw thrown
      }
    }
  )
  const view = await show(backend.host)
  try {
    const pressTwice = async () => {
      // 只有一张卡：两下都是确认行里的“使用”。
      await view.press(view.findAll({ role: 'button', text: '使用' })[0])
      await view.press(view.findAll({ role: 'button', text: '使用' })[0])
    }
    const text = '未能确认这张卡是否已使用：没有收到后台程序的回答。请稍后查看额度和重置卡列表。'
    const noAnswer = () => {
      const notice = nodes(view).find((node) => node.type === 'Callout' && nodeText(node) === text)
      assert.ok(notice, words(view))
      assert.equal(notice?.props?.tone, 'warning')
      assert.equal(nodes(view).some((node) => node.type === 'Callout' && nodeText(node).startsWith('使用失败')), false, words(view))
    }
    await pressTwice()
    noAnswer()
    // 认不出的出错（比如后台程序做到一半停了）：不知道卡用没用掉，同样按说不准处理。
    thrown = Object.assign(new Error('和后台程序的连接断了'), { code: 'worker_gone' })
    await pressTwice()
    noAnswer()
    // 请求根本没送到后台程序：卡肯定没用过，照旧写成“使用失败”。
    thrown = Object.assign(new Error('插件没有这个权限'), { code: 'not_permitted' })
    await pressTwice()
    const failure = nodes(view).find((node) => node.type === 'Callout' && nodeText(node) === '使用失败：插件没有这个权限')
    assert.ok(failure, words(view))
    assert.equal(failure?.props?.tone, 'danger')
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('没有 API Key 的号，存着的旧重置卡不列出来：没有“使用”，也没有 ⓘ', async () => {
  const now = Date.now()
  const unfreeze = freezeNow(now)
  const backend = fakeBackend(
    fakeState({
      accounts: [
        accountView('a', {
          name: '甲',
          hasKey: false,
          quota: { at: now, ok: false, error: '该账号尚未配置 API Key', cards: [{ tier: 'week', expiresAt: now + 2 * DAY, recordId: 2, grantType: 'GLOBAL' }], cardsError: null, fiveHour: null, week: null, failures: 1, minutesLeft: null }
        })
      ]
    })
  )
  const view = await show(backend.host)
  try {
    assert.equal(cardText(view, '甲'), '甲未配置 API Key，无法查询额度')
    assert.equal(view.findAll({ role: 'button', text: '使用' }).length, 0)
    assert.equal(iconButtons(view, '查看具体时间').length, 0)
    assert.equal(words(view).includes('重置卡'), false, words(view))
    clean(view)
  } finally {
    await view.unmount()
    unfreeze()
  }
})

test('卡片上的倒计时自己走：时钟一走就重画，不用等轮询；面板关掉时定时器也停', async () => {
  let now = Date.now()
  panel.panelOptions.now = () => now
  panel.panelOptions.tickMs = 20
  const backend = fakeBackend(
    fakeState({ accounts: [accountView('a', { name: '甲', quota: { ...okQuota(8000, 12000, now), cards: [{ tier: 'week', expiresAt: now + 90 * MINUTE, recordId: 2, grantType: 'GLOBAL' }] } })] })
  )
  const view = await show(backend.host)
  try {
    assert.ok(lines(view).includes('5 小时47%2h 后重置'), words(view))
    assert.ok(words(view).includes('1h 30m 后到期'), words(view))
    // 过了 31 分钟。后台程序没有新状态来（没发 state.changed），面板靠自己的时钟重画。
    now += 31 * MINUTE
    // 测试套件把重画攒着，要调 settled 才落到画出来的树上；真的 Orca 里不用等谁，时钟一走就重画。
    for (let i = 0; i < 100 && !lines(view).includes('5 小时47%1h 29m 后重置'); i += 1) {
      await sleep(20)
      await view.settled()
    }
    assert.ok(lines(view).includes('5 小时47%1h 29m 后重置'), words(view))
    assert.ok(words(view).includes('59m 后到期'), words(view))
    // 面板没人看的时候不重画；重新露出来时马上重画一次。
    await view.setVisible(false)
    now += 60 * MINUTE
    await sleep(80)
    await view.settled()
    assert.ok(lines(view).includes('5 小时47%1h 29m 后重置'), words(view))
    await view.setVisible(true)
    await view.settled()
    assert.ok(lines(view).includes('5 小时47%29m 后重置'), words(view))
    clean(view)
  } finally {
    await view.unmount()
    panel.panelOptions.tickMs = 15_000
    panel.panelOptions.now = () => Date.now()
  }
  // 面板关掉以后定时器清掉了，不会拖着进程不放。基线是这个文件一加载时数的，前面哪个测试漏了定时器这里也会多出来。
  await sleep(60)
  assert.equal(timeouts(), TIMEOUT_BASELINE, process.getActiveResourcesInfo().join(','))
})
