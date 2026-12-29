// 账号卡片上时间的写法：倒计时、具体时刻、ⓘ 里那句、重置卡的到期说明。
import { assert, test } from 'orca/testing'
import { clock, exactTimes, expiresSoon, expiryText, shortDuration } from './cardtime'
import type { QuotaSnapshot, ResetCard } from './protocol'

const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** 固定的“现在”。按本地时间取，断言里的期望值也按本地时间算，换时区也对。 */
const NOW = new Date(2026, 11, 29, 12, 0, 0).getTime()
const at = (year: number, month: number, day: number, hour: number, minute: number): number => new Date(year, month - 1, day, hour, minute).getTime()

/** 和实现里同一个写法的时分，期望值用它拼，断言的重点放在“写不写月日”上。 */
const timeOf = (time: number): string => new Date(time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })

/** 一张重置卡。这里只用到档位和到期时刻，编号和发放类型随手填。 */
const card = (tier: 'fiveHour' | 'week', expiresAt: number | null): ResetCard => ({ tier, expiresAt, recordId: 1, grantType: 'DIRECT' })

/** 一份查到了的额度，两档和重置卡由调用的人给。 */
function quota(bands: Partial<Pick<QuotaSnapshot, 'fiveHour' | 'week'>> = {}, cards: QuotaSnapshot['cards'] = []): QuotaSnapshot {
  return { at: NOW, ok: true, error: null, fiveHour: null, week: null, failures: 0, minutesLeft: null, cards, cardsError: null, ...bands }
}

test('时长写成 d、h、m，一直写到分钟；为 0 的单位省掉', () => {
  assert.equal(shortDuration(25 * MINUTE), '25m')
  assert.equal(shortDuration(4 * HOUR + 30 * MINUTE), '4h 30m')
  assert.equal(shortDuration(5 * HOUR), '5h')
  assert.equal(shortDuration(3 * DAY + 12 * HOUR + 30 * MINUTE), '3d 12h 30m')
  assert.equal(shortDuration(5 * DAY + 3 * HOUR), '5d 3h')
  assert.equal(shortDuration(DAY), '1d')
  assert.equal(shortDuration(DAY + 30 * MINUTE), '1d 30m')
  // 向下取整到分钟：差一秒不到 2 小时，写 1h 59m。
  assert.equal(shortDuration(2 * HOUR - SECOND), '1h 59m')
  assert.equal(shortDuration(23 * HOUR + 59 * MINUTE + 59 * SECOND), '23h 59m')
  // 不足一分钟按 1 分钟算，时长是 0 或负数也一样。
  assert.equal(shortDuration(30 * SECOND), '1m')
  assert.equal(shortDuration(0), '1m')
  assert.equal(shortDuration(-5 * MINUTE), '1m')
})

test('具体时刻：当天只写时分，不是今天在前面加上月/日', () => {
  assert.equal(clock(at(2026, 12, 29, 20, 15), NOW), timeOf(at(2026, 12, 29, 20, 15)))
  assert.equal(clock(at(2027, 1, 2, 8, 30), NOW), `1/2 ${timeOf(at(2027, 1, 2, 8, 30))}`)
  assert.equal(clock(at(2026, 12, 28, 23, 59), NOW), `12/28 ${timeOf(at(2026, 12, 28, 23, 59))}`)
})

test('ⓘ 里写出每个时间的具体时刻，先是两档的重置时刻，再是重置卡的到期时刻', () => {
  const five = at(2026, 12, 30, 0, 30)
  const week = at(2027, 1, 2, 8, 30)
  const cardA = at(2026, 12, 31, 4, 20)
  const cardB = at(2027, 1, 1, 16, 40)
  const snapshot = quota(
    {
      fiveHour: { usage: 15000, used: 1000, left: 0.9, resetsAt: five },
      week: { usage: 66000, used: 1000, left: 0.9, resetsAt: week }
    },
    [card('fiveHour', cardA), card('week', cardB)]
  )
  assert.equal(exactTimes(snapshot, NOW), `重置：5 小时 ${clock(five, NOW)}，每周 ${clock(week, NOW)}。重置卡到期：5 小时 ${clock(cardA, NOW)}，每周 ${clock(cardB, NOW)}。`)
  // 只有重置时刻，或者只有重置卡，就只写那一句。
  assert.equal(exactTimes(quota({ week: { usage: 66000, used: 1, left: 0.9, resetsAt: week } }, []), NOW), `重置：每周 ${clock(week, NOW)}。`)
  assert.equal(exactTimes(quota({}, [card('week', cardB)]), NOW), `重置卡到期：每周 ${clock(cardB, NOW)}。`)
})

test('ⓘ 里不写没开始计时的档、已经过去的时刻、认不出到期时刻的卡；一句都没有就不出 ⓘ', () => {
  assert.equal(
    exactTimes(
      quota(
        { fiveHour: { usage: 15000, used: 1, left: 1, resetsAt: null }, week: { usage: 66000, used: 1, left: 1, resetsAt: NOW - MINUTE } },
        [card('fiveHour', null), card('week', NOW - MINUTE)]
      ),
      NOW
    ),
    null
  )
  // 重置卡一次都没查到（cards 是 null）也不出错。
  assert.equal(exactTimes({ ...quota(), cards: null }, NOW), null)
})

test('一张重置卡的到期说明：还有多久、认不出来、已经过去；24 小时内到期算“快到期”', () => {
  assert.equal(expiryText(card('fiveHour', NOW + 9 * HOUR + 30 * MINUTE), NOW), '9h 30m 后到期')
  assert.equal(expiryText(card('week', NOW + 2 * DAY + 5 * HOUR), NOW), '2d 5h 后到期')
  assert.equal(expiryText(card('week', null), NOW), '到期时间未知')
  assert.equal(expiryText(card('week', NOW - MINUTE), NOW), '已到期')
  assert.equal(expiresSoon(card('fiveHour', NOW + 9 * HOUR), NOW), true)
  // 刚好 24 小时也算。
  assert.equal(expiresSoon(card('week', NOW + DAY), NOW), true)
  assert.equal(expiresSoon(card('week', NOW + DAY + MINUTE), NOW), false)
  assert.equal(expiresSoon(card('week', null), NOW), false)
  assert.equal(expiresSoon(card('week', NOW - MINUTE), NOW), false)
})
