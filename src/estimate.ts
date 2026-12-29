// 估“按最近的用量还能用多久”。纯计算，不发请求。
import type { QuotaBand, QuotaSnapshot } from './protocol'

/** 估“还能用多久”要用的一次读数。 */
export interface UsageSample {
  at: number
  fiveHour: QuotaBand | null
  week: QuotaBand | null
}

/** 往前看多久的读数。智谱的记账分好几笔、拖几分钟才记完，看短了估出来的数会忽大忽小。 */
export const RATE_WINDOW_MS = 30 * 60 * 1000
/** 两次读数至少隔多久才算得出速度。 */
export const RATE_MIN_SPAN_MS = 10 * 60 * 1000

/** 两次读数是不是同一个周期里的。过了重置时刻已用量会掉回去，不能拿来算速度。 */
function samePeriod(a: QuotaBand | null, b: QuotaBand): boolean {
  return a !== null && a.resetsAt !== null && a.resetsAt === b.resetsAt
}

/**
 * 按最近的读数估还能用多少分钟，两档里先用完的那一档说了算。
 * 最近没有用量、或者读数还不够久时返回 null。
 *
 * @param samples 这个号历次的读数，顺序不限
 * @param now 现在的时刻，毫秒时间戳
 */
export function estimateMinutesLeft(samples: readonly UsageSample[], now: number): number | null {
  const sorted = samples
    .filter((sample) => Number.isFinite(sample.at) && sample.at <= now && sample.at >= now - RATE_WINDOW_MS)
    .sort((a, b) => a.at - b.at)
  const last = sorted[sorted.length - 1]
  if (!last) return null
  let best: number | null = null
  for (const name of ['fiveHour', 'week'] as const) {
    const latest = last[name]
    if (!latest) continue
    const earlier = sorted.find((sample) => sample.at <= last.at - RATE_MIN_SPAN_MS && samePeriod(sample[name], latest))
    const before = earlier?.[name]
    if (!earlier || !before) continue
    const used = latest.used - before.used
    if (used <= 0) continue
    const minutes = Math.max(0, latest.usage - latest.used) / (used / (last.at - earlier.at)) / 60000
    // 重置比用完来得早的话，这一档撑得到重置，不拿它当限制。
    if (latest.resetsAt !== null && (latest.resetsAt - last.at) / 60000 < minutes) continue
    if (best === null || minutes < best) best = minutes
  }
  return best === null ? null : Math.round(best)
}

/** 把一份额度快照变成一个读数。 */
export function toSample(snapshot: QuotaSnapshot): UsageSample {
  return { at: snapshot.at, fiveHour: snapshot.fiveHour, week: snapshot.week }
}
