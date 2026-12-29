// “还能用多久”的估算。纯计算，不发请求。
import { assert, test } from 'orca/testing'
import { estimateMinutesLeft, RATE_MIN_SPAN_MS, RATE_WINDOW_MS, toSample, type UsageSample } from './estimate'
import type { QuotaBand, QuotaSnapshot } from './protocol'

const MINUTE = 60 * 1000
const NOW = 1798470000000
/** 两档的重置时刻都放在 6 小时后，比这些测试里估出来的用完时间晚。 */
const RESET = NOW + 6 * 60 * MINUTE

function band(usage: number, used: number, resetsAt: number | null = RESET): QuotaBand {
  return { usage, used, left: Math.max(0, Math.min(1, (usage - used) / usage)), resetsAt }
}

/** minutesAgo 分钟前的一次读数。每周档默认用得比 5 小时档慢。 */
function sample(minutesAgo: number, used5: number, usedWeek = used5 * 2): UsageSample {
  const at = NOW - minutesAgo * MINUTE
  return { at, fiveHour: band(15000, used5), week: band(66000, usedWeek) }
}

test('读数不够就不估：一次都没有、只有一次、隔得太近、没用量的档', async () => {
  assert.equal(estimateMinutesLeft([], NOW), null)
  assert.equal(estimateMinutesLeft([sample(0, 2000)], NOW), null)
  assert.equal(RATE_MIN_SPAN_MS, 10 * MINUTE)
  // 隔 9 分钟不算，正好 10 分钟才算。
  assert.equal(estimateMinutesLeft([sample(9, 1000), sample(0, 2000)], NOW), null)
  assert.equal(estimateMinutesLeft([sample(10, 1000), sample(0, 2000)], NOW), 130)
  // 已用量没涨，或者掉下去了（中间重置过），都不算。
  assert.equal(estimateMinutesLeft([sample(10, 3000), sample(0, 3000)], NOW), null)
})

test('按速度算两档各自还能用多久，取先用完的那一档', async () => {
  // 5 小时档：10 分钟用了 1000，剩 13000，还能 130 分钟。每周档还能 310 分钟。
  assert.equal(estimateMinutesLeft([sample(10, 1000), sample(0, 2000)], NOW), 130)
  // 每周档烧得快：10 分钟用了 16000，剩 40000，还能 25 分钟。
  assert.equal(estimateMinutesLeft([sample(10, 1000, 10000), sample(0, 1500, 26000)], NOW), 25)
})

test('只看最近 30 分钟的读数，取窗口里最早的那次算速度', async () => {
  assert.equal(RATE_WINDOW_MS, 30 * MINUTE)
  // 能比的两次读数都在 30 分钟以外，不估。
  assert.equal(estimateMinutesLeft([sample(60, 0), sample(40, 100), sample(0, 5000)], NOW), null)
  // 20 分钟前到现在的速度是每分钟 200，剩 10000，还能 50 分钟。拿 5 分钟前那次算会得出 25，是错的。
  assert.equal(estimateMinutesLeft([sample(20, 1000), sample(5, 3000), sample(0, 5000)], NOW), 50)
})

test('过了重置时刻的两次读数不比，已用量会掉回去', async () => {
  const beforeReset = { at: NOW - 10 * MINUTE, fiveHour: band(15000, 14000, NOW - 5 * MINUTE), week: band(66000, 2000) }
  const afterReset = { at: NOW, fiveHour: band(15000, 100, RESET), week: band(66000, 4000) }
  // 每周档是同一个周期里的，照常估：10 分钟用了 2000，剩 62000，还能 310 分钟。
  assert.equal(estimateMinutesLeft([beforeReset, afterReset], NOW), 310)
})

test('重置比用完来得早的档不算限制', async () => {
  // 5 小时档还能用 130 分钟，60 分钟后就重置，不算；每周档还能 310 分钟，说了算。
  const early = [
    { at: NOW - 10 * MINUTE, fiveHour: band(15000, 1000, NOW + 60 * MINUTE), week: band(66000, 2000) },
    { at: NOW, fiveHour: band(15000, 2000, NOW + 60 * MINUTE), week: band(66000, 4000) }
  ]
  assert.equal(estimateMinutesLeft(early, NOW), 310)
  // 两档都撑得到重置，就不估。
  const bothEarly = [
    { at: NOW - 10 * MINUTE, fiveHour: band(15000, 1000, NOW + 60 * MINUTE), week: band(66000, 10000, NOW + 10 * MINUTE) },
    { at: NOW, fiveHour: band(15000, 2000, NOW + 60 * MINUTE), week: band(66000, 26000, NOW + 10 * MINUTE) }
  ]
  assert.equal(estimateMinutesLeft(bothEarly, NOW), null)
})

test('还没开始计时的 5 小时档没有重置时刻，不拿它算；以后的读数不认', async () => {
  const noReset = (minutesAgo: number, used5: number): UsageSample => ({
    at: NOW - minutesAgo * MINUTE,
    fiveHour: band(15000, used5, null),
    week: band(66000, used5 * 2)
  })
  // 只剩每周档能算：310 分钟。
  assert.equal(estimateMinutesLeft([noReset(10, 1000), noReset(0, 2000)], NOW), 310)
  assert.equal(estimateMinutesLeft([sample(10, 1000), sample(-5, 9000)], NOW), null)
})

test('toSample 把快照变成一次读数', async () => {
  const quota: QuotaSnapshot = {
    at: NOW,
    ok: true,
    error: null,
    cards: null,
    cardsError: null,
    fiveHour: band(15000, 8000),
    week: null,
    failures: 0,
    minutesLeft: 130
  }
  assert.deepEqual(toSample(quota), { at: NOW, fiveHour: band(15000, 8000), week: null })
})
