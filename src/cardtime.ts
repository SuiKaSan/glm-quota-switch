// 账号卡片上时间的写法：倒计时（“3d 12h 30m”）、具体时刻（“12/30 00:30”）、ⓘ 里那句提示。
// 纯计算，不发请求。面板不能加载带 Node 接口的模块，所以这个文件里只引用类型。
import type { QuotaSnapshot, ResetCard } from './protocol'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
/** 一天多少分钟、一小时多少分钟。 */
const MINUTES_PER_DAY = 1440
const MINUTES_PER_HOUR = 60

/** 两档额度的名字，卡片上都这么叫。 */
export const TIER_NAME = { fiveHour: '5 小时', week: '每周' } as const

/**
 * 把一段时长写成“3d 12h 30m”：d 是天，h 是小时，m 是分钟，向下取整到分钟。
 * 为 0 的单位省掉（“5d 3h”“4h 30m”），不到一小时只写分钟（“25m”）。
 * 不足一分钟按 1 分钟算，时长是 0 或负数也写“1m”。
 */
export function shortDuration(ms: number): string {
  const minutes = Math.max(1, Math.floor(ms / MINUTE))
  const days = Math.floor(minutes / MINUTES_PER_DAY)
  const hours = Math.floor((minutes % MINUTES_PER_DAY) / MINUTES_PER_HOUR)
  const rest = minutes % MINUTES_PER_HOUR
  return [days ? `${days}d` : '', hours ? `${hours}h` : '', rest || (days === 0 && hours === 0) ? `${rest}m` : ''].filter(Boolean).join(' ')
}

/** 具体时刻：当天只写时和分，不是今天在前面加上“月/日”。now 是“现在”，测试时换掉。 */
export function clock(at: number, now: number = Date.now()): string {
  const date = new Date(at)
  const time = date.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  return date.toDateString() === new Date(now).toDateString() ? time : `${date.getMonth() + 1}/${date.getDate()} ${time}`
}

/**
 * ⓘ 里那句：卡片上每个时间的具体时刻，写成
 * “重置：5 小时 12/30 00:30，每周 1/2 08:30。重置卡到期：5 小时 12/31 04:20，每周 1/1 16:40。”
 * 没开始计时的档、已经过去的时刻、认不出到期时刻的卡不写。一句都写不出来时返回 null。
 */
export function exactTimes(quota: QuotaSnapshot, now: number = Date.now()): string | null {
  const resets: string[] = []
  for (const tier of ['fiveHour', 'week'] as const) {
    const at = quota[tier]?.resetsAt
    if (typeof at === 'number' && at > now) resets.push(`${TIER_NAME[tier]} ${clock(at, now)}`)
  }
  const expiring: string[] = []
  for (const card of quota.cards ?? []) if (card.expiresAt !== null && card.expiresAt > now) expiring.push(`${TIER_NAME[card.tier]} ${clock(card.expiresAt, now)}`)
  const parts: string[] = []
  if (resets.length > 0) parts.push(`重置：${resets.join('，')}`)
  if (expiring.length > 0) parts.push(`重置卡到期：${expiring.join('，')}`)
  return parts.length > 0 ? `${parts.join('。')}。` : null
}

/** 一张重置卡还有多久到期，写给人看的几句话。认不出到期时刻、已经过去的各有一句。 */
export function expiryText(card: ResetCard, now: number = Date.now()): string {
  if (card.expiresAt === null) return '到期时间未知'
  const left = card.expiresAt - now
  if (left <= 0) return '已到期'
  return `${shortDuration(left)} 后到期`
}

/** 24 小时内到期的卡值得先看见，卡片上把它写成黄色。 */
export function expiresSoon(card: ResetCard, now: number = Date.now()): boolean {
  return card.expiresAt !== null && card.expiresAt > now && card.expiresAt - now <= DAY
}
