// 定时查额度：快照长什么样，失败怎么数，什么时候提醒，什么时候估“还能用多久”。
import { assert, test } from 'orca/testing'
import { FAILURES_BEFORE_NOTICE, Poller } from './poller'
import { Store } from './store'
import { fakeStoreHost } from './test-helpers'
import type { QuotaSnapshot, ResetCard } from './protocol'
import type { ParsedQuota } from './zhipu'

const MINUTE = 60 * 1000
const T0 = 1798470000000
/** 两档都隔几天才重置，这些测试里估出来的时间都比它短。 */
const RESET_5 = T0 + 5 * 24 * 60 * MINUTE
const RESET_WEEK = T0 + 3 * 24 * 60 * MINUTE

function parsed(used5: number): ParsedQuota {
  return {
    fiveHour: { usage: 15000, used: used5, left: (15000 - used5) / 15000, resetsAt: RESET_5 },
    week: { usage: 66000, used: used5 * 2, left: (66000 - used5 * 2) / 66000, resetsAt: RESET_WEEK }
  }
}

/** 重置卡查询的开关：fail 为 true 时每次都报错。 */
type CardsSwitch = { fail: boolean }

/** 假的重置卡读数：一张 5 小时卡 20 分钟后到期，一张每周卡 3 天后到期。编号一个是文字、一个是数字。 */
const CARDS: ResetCard[] = [
  { tier: 'fiveHour', expiresAt: T0 + 20 * MINUTE, recordId: 'five-1', grantType: 'DIRECT' },
  { tier: 'week', expiresAt: T0 + 3 * 24 * 60 * MINUTE, recordId: 1002, grantType: 'GLOBAL' }
]

/** 建一个管着三个号的 Poller。fetch 记下每次查的是哪个号，查到什么由 behaviour 定。重置卡默认查到 CARDS 那两张。 */
async function setup(behaviour: (key: string) => Promise<ParsedQuota>, cards: CardsSwitch = { fail: false }) {
  const { host, secrets } = fakeStoreHost()
  const store = await Store.load(host)
  const a = await store.saveAccount({ name: '账号 1', key: 'key-a', orgId: 'org-a', projectId: 'proj-a' })
  const b = await store.saveAccount({ name: '账号 2', key: 'key-b', orgId: 'org-b', projectId: 'proj-b' })
  const c = await store.saveAccount({ name: '账号 3', key: 'key-c', orgId: 'org-c', projectId: 'proj-c' })
  const asked: { key: string; orgId: string; projectId: string }[] = []
  const polls: { failed: string[] }[] = []
  let now = T0
  const poller = new Poller({
    store,
    fetchQuota: async (key, orgId, projectId) => {
      asked.push({ key, orgId, projectId })
      return behaviour(key)
    },
    fetchCards: async () => {
      if (cards.fail) throw new Error('智谱返回：系统繁忙')
      return CARDS
    },
    onPoll: (result) => {
      polls.push(result)
    },
    now: () => now
  })
  return { poller, store, secrets, ids: [a.id, b.id, c.id], asked, polls, advance: (ms: number) => void (now += ms) }
}

test('查一遍：每个号一份快照，查完通知一次', async () => {
  const { poller, store, ids, asked, polls } = await setup(async (key) => parsed(key === 'key-a' ? 1000 : 2000))
  assert.equal(poller.startedAt, null)
  await poller.poll()
  assert.equal(asked.length, 3)
  assert.deepEqual(asked[0], { key: 'key-a', orgId: 'org-a', projectId: 'proj-a' })
  const first = store.snapshots()[ids[0]]
  assert.equal(first?.at, T0)
  assert.equal(first?.ok, true)
  assert.equal(first?.error, null)
  assert.equal(first?.fiveHour?.used, 1000)
  assert.equal(first?.failures, 0)
  assert.equal(first?.minutesLeft, null)
  assert.deepEqual(first?.cards, CARDS)
  assert.equal(first?.cardsError, null)
  assert.deepEqual(polls, [{ failed: [] }])
  assert.equal(poller.startedAt, T0)
  assert.equal(poller.finishedAt, T0)
})

test('查不到时留着上一次的两档，只留报错的第一行', async () => {
  let down = false
  const { poller, store, ids } = await setup(async () => {
    if (down) throw new Error(`智谱返回：系统繁忙\n${'很长的第二行。'.repeat(60)}`)
    return parsed(1000)
  })
  await poller.poll()
  down = true
  await poller.poll()
  const snapshot: QuotaSnapshot | undefined = store.snapshots()[ids[0]]
  assert.equal(snapshot?.ok, false)
  assert.equal(snapshot?.error, '智谱返回：系统繁忙')
  assert.equal(snapshot?.fiveHour?.used, 1000)
  assert.equal(snapshot?.week?.used, 2000)
  assert.equal(snapshot?.failures, 1)
  assert.equal(snapshot?.minutesLeft, null)
  assert.equal(JSON.stringify(snapshot).includes('很长的第二行'), false)
})

test('重置卡和额度各查各的：卡没查到就留着上一次的数、写上原因；额度没查到不影响卡', async () => {
  const cards: CardsSwitch = { fail: false }
  let quotaDown = false
  const { poller, store, ids, polls } = await setup(
    async () => {
      if (quotaDown) throw new Error('连接智谱超时')
      return parsed(1000)
    },
    cards
  )
  await poller.poll()
  assert.deepEqual(store.snapshots()[ids[0]]?.cards, CARDS)
  cards.fail = true
  await poller.poll()
  assert.equal(store.snapshots()[ids[0]]?.ok, true)
  assert.deepEqual(store.snapshots()[ids[0]]?.cards, CARDS)
  assert.equal(store.snapshots()[ids[0]]?.cardsError, '智谱返回：系统繁忙')
  // 卡查不到不算“查不到额度”，不提醒。
  assert.deepEqual(polls.at(-1), { failed: [] })
  cards.fail = false
  quotaDown = true
  await poller.poll()
  assert.equal(store.snapshots()[ids[0]]?.ok, false)
  assert.equal(store.snapshots()[ids[0]]?.cardsError, null)
  assert.deepEqual(store.snapshots()[ids[0]]?.cards, CARDS)
})

test('重置卡一次都没查到时，面板上看到的是“还没查”，不是 0 张', async () => {
  const { poller, store, ids } = await setup(async () => parsed(1000), { fail: true })
  await poller.poll()
  assert.equal(store.snapshots()[ids[0]]?.cards, null)
  assert.equal(store.snapshots()[ids[0]]?.cardsError, '智谱返回：系统繁忙')
})

test('连续失败够了次数才提醒，而且只提醒一次；好了以后再坏会再提醒', async () => {
  assert.equal(FAILURES_BEFORE_NOTICE, 3)
  let down = true
  const { poller, store, ids, polls } = await setup(async (key) => {
    if (down && key === 'key-b') throw new Error('连接智谱超时')
    return parsed(1000)
  })
  await poller.poll()
  await poller.poll()
  assert.equal(store.snapshots()[ids[1]]?.failures, 2)
  assert.deepEqual(polls, [{ failed: [] }, { failed: [] }])
  await poller.poll()
  assert.deepEqual(polls[2], { failed: ['账号 2'] })
  await poller.poll()
  assert.deepEqual(polls[3], { failed: [] })
  assert.equal(store.snapshots()[ids[1]]?.failures, 4)
  down = false
  await poller.poll()
  assert.equal(store.snapshots()[ids[1]]?.ok, true)
  assert.equal(store.snapshots()[ids[1]]?.failures, 0)
  down = true
  for (let i = 0; i < 3; i += 1) await poller.poll()
  assert.deepEqual(polls.slice(5), [{ failed: [] }, { failed: [] }, { failed: ['账号 2'] }])
})

test('forget 以后之前的提醒记录清掉，再查不到会重新提醒', async () => {
  const { poller, ids, polls } = await setup(async () => {
    throw new Error('连接智谱超时')
  })
  for (let i = 0; i < 3; i += 1) await poller.poll()
  assert.deepEqual(polls[2].failed, ['账号 1', '账号 2', '账号 3'])
  poller.forget(ids[0])
  await poller.poll()
  assert.deepEqual(polls[3].failed, ['账号 1'])
})

test('key 丢了的号不发请求，面板上能看到原因；上一次查到的重置卡不再带过来', async () => {
  const { poller, store, secrets, ids, asked } = await setup(async () => parsed(1000))
  await poller.poll()
  assert.deepEqual(store.snapshots()[ids[2]]?.cards, CARDS)
  delete secrets[`account-key:${ids[2]}`]
  await poller.poll()
  assert.deepEqual(asked.slice(3).map((call) => call.key), ['key-a', 'key-b'])
  const third = store.snapshots()[ids[2]]
  assert.equal(third?.ok, false)
  assert.equal(third?.error, '该账号尚未配置 API Key')
  assert.equal(third?.failures, 1)
  // 查不了就说不准那一张还在不在，列出来的话面板上会有“使用”按钮。两档读数照旧留着。
  assert.equal(third?.cards, null)
  assert.equal(third?.cardsError, null)
  assert.equal(third?.fiveHour?.used, 1000)
  // 连着查不到还是照旧数失败次数。
  await poller.poll()
  assert.equal(store.snapshots()[ids[2]]?.failures, 2)
})

test('“还能用多久”：隔了 10 分钟以上、已用量在涨才估，只看最近 30 分钟', async () => {
  let used5 = 1000
  const { poller, store, ids, advance } = await setup(async () => parsed(used5))
  const estimate = (): number | null | undefined => store.snapshots()[ids[0]]?.minutesLeft
  await poller.poll()
  assert.equal(estimate(), null)
  // 10 分钟用了 1000，剩 13000：还能 130 分钟。
  advance(10 * MINUTE)
  used5 = 2000
  await poller.poll()
  assert.equal(estimate(), 130)
  // 从头算 15 分钟用了 1500：还能 125 分钟。
  advance(5 * MINUTE)
  used5 = 2500
  await poller.poll()
  assert.equal(estimate(), 125)
  // 第一次读数出了 30 分钟窗口，从第二次算起：30 分钟用了 1000，还能 360 分钟。
  advance(25 * MINUTE)
  used5 = 3000
  await poller.poll()
  assert.equal(estimate(), 360)
  // 没再用量就不估了。
  advance(10 * MINUTE)
  await poller.poll()
  assert.equal(estimate(), null)
})

test('refresh 只查指定的那个号，别的号的快照不动', async () => {
  let usedB = 2000
  const { poller, store, ids, asked } = await setup(async (key) => parsed(key === 'key-a' ? 1000 : usedB))
  await poller.poll()
  asked.length = 0
  usedB = 5000
  await poller.refresh(ids[1])
  assert.deepEqual(asked.map((call) => call.key), ['key-b'])
  assert.equal(store.snapshots()[ids[0]]?.fiveHour?.used, 1000)
  assert.equal(store.snapshots()[ids[1]]?.fiveHour?.used, 5000)
  // 第三个号没被点名的，还是上一次的数。
  assert.equal(store.snapshots()[ids[2]]?.fiveHour?.used, 2000)
  await poller.refresh('没有这个号')
  assert.equal(asked.length, 1)
})

test('同时在查时跟着等那一遍，不重复查', async () => {
  const { poller, asked } = await setup(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    return parsed(1000)
  })
  await Promise.all([poller.poll(), poller.poll(), poller.poll()])
  assert.equal(asked.length, 3)
})

test('start 以后立刻查一遍，隔够设置的间隔才查下一遍；stop 以后不再查', async () => {
  const { poller, store, asked } = await setup(async () => parsed(1000))
  await store.saveSettings({ pollSeconds: 10 })
  poller.start()
  await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(asked.length, 3)
  await new Promise((resolve) => setTimeout(resolve, 300))
  assert.equal(asked.length, 3)
  poller.stop()
})
