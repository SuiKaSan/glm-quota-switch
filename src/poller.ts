// 定时查每个号的额度和重置卡，把结果记下来。查询本身可以换成假的，方便测试。
import { estimateMinutesLeft, toSample, type UsageSample } from './estimate'
import type { Account, QuotaSnapshot, ResetCard } from './protocol'
import type { Store } from './store'
import type { ParsedQuota } from './zhipu'

export type QuotaFetcher = (key: string, orgId: string, projectId: string) => Promise<ParsedQuota>
export type CardFetcher = (key: string, orgId: string, projectId: string) => Promise<ResetCard[]>

export interface PollerOptions {
  store: Store
  fetchQuota: QuotaFetcher
  /** 查重置卡（每张带是哪一档、什么时候到期），和额度同一轮查。 */
  fetchCards: CardFetcher
  /** 每次查完调一次。failed 是连续失败够了次数、而且还没提醒过用户的号的名字。 */
  onPoll?: (result: { failed: string[] }) => void
  /** 现在的时刻，毫秒时间戳。测试时换掉。 */
  now?: () => number
}

/** 连续失败几次算“这个号查不到额度”，要提醒用户。 */
export const FAILURES_BEFORE_NOTICE = 3
/** 每个号留多少次读数用来估速度。一分钟一次的话够一个多小时。 */
const HISTORY_LIMIT = 90

function message(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).split('\n')[0].slice(0, 300)
}

/** 重置卡跟着上一次的快照走：这一轮查到了会再改。 */
function carried(before: QuotaSnapshot | null): Pick<QuotaSnapshot, 'cards' | 'cardsError'> {
  return { cards: before?.cards ?? null, cardsError: before?.cardsError ?? null }
}

/**
 * 这个号现在查不了（没有 key、缺 ID）。上一次查到的重置卡不带过来：
 * 查不了就说不准那一张还在不在，列出来的话面板上会有“使用”按钮。两档读数照旧留着。
 */
function withoutCards(snapshot: QuotaSnapshot): QuotaSnapshot {
  return { ...snapshot, cards: null, cardsError: null }
}

/** 查到了，整理成一份快照。“还能用多久”由 Poller 随后补上。 */
export function okSnapshot(quota: ParsedQuota, at: number, before: QuotaSnapshot | null = null): QuotaSnapshot {
  return {
    at,
    ok: true,
    error: null,
    fiveHour: quota.fiveHour,
    week: quota.week,
    failures: 0,
    minutesLeft: null,
    ...carried(before)
  }
}

/** 没查到。上一次查到的两档留着给面板显示，但这份快照本身不算数。 */
export function failedSnapshot(before: QuotaSnapshot | null, error: string, at: number): QuotaSnapshot {
  return {
    at,
    ok: false,
    error,
    fiveHour: before?.fiveHour ?? null,
    week: before?.week ?? null,
    failures: (before?.failures ?? 0) + 1,
    minutesLeft: null,
    ...carried(before)
  }
}

/** 一次查询的结果：查到了，或者带着原因没查到。 */
type Fetched<T> = { ok: true; value: T } | { ok: false; error: string }

async function settle<T>(work: Promise<T>): Promise<Fetched<T>> {
  try {
    return { ok: true, value: await work }
  } catch (error) {
    return { ok: false, error: message(error) }
  }
}

export class Poller {
  /** 这一轮查额度开始的时刻；没在查是 null。 */
  startedAt: number | null = null
  /** 上一轮查完的时刻；还没查过是 null。 */
  finishedAt: number | null = null

  private readonly history = new Map<string, UsageSample[]>()
  private readonly notified = new Set<string>()
  private active = false
  private generation = 0
  private running: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(private readonly options: PollerOptions) {}

  private get now(): () => number {
    return this.options.now ?? Date.now
  }

  /** 先立刻查一遍，然后按设置里的间隔一直查下去。 */
  start(): void {
    this.active = true
    void this.loop(++this.generation)
  }

  stop(): void {
    this.active = false
    this.generation += 1
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }

  /** 间隔改了以后调用，下一轮按新的间隔排。 */
  reschedule(): void {
    if (this.active) void this.loop(++this.generation)
  }

  private async loop(generation: number): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    while (this.active && generation === this.generation) {
      await this.poll()
      if (!this.active || generation !== this.generation) return
      const ms = this.options.store.settings().pollSeconds * 1000
      await new Promise<void>((resolve) => {
        this.timer = setTimeout(resolve, ms)
        // 计时器别一个人撑着进程。
        ;(this.timer as unknown as { unref?: () => void }).unref?.()
      })
    }
  }

  /** 查一遍所有的号。已经在查时就跟着等那一遍，不重复查。 */
  poll(): Promise<void> {
    this.running ??= this.run(undefined).finally(() => {
      this.running = null
    })
    return this.running
  }

  /** 只查一个号，马上查。加了一个号、用了一张重置卡以后用。 */
  async refresh(id: string): Promise<void> {
    const account = this.options.store.list().find((item) => item.id === id)
    if (account) await this.run([account])
  }

  /** 一个号被删了以后把它的读数和提醒记录也丢掉。 */
  forget(id: string): void {
    this.history.delete(id)
    this.notified.delete(id)
  }

  private async run(only: Account[] | undefined): Promise<void> {
    const store = this.options.store
    const at = this.now()
    this.startedAt = at
    const accounts = only ?? store.list()
    const previous = store.snapshots()
    const results = await Promise.all(
      accounts.map(async (account): Promise<{ account: Account; snapshot: QuotaSnapshot }> => {
        const before = previous[account.id] ?? null
        const key = await store.keyOf(account.id)
        if (!key) return { account, snapshot: withoutCards(failedSnapshot(before, '该账号尚未配置 API Key', at)) }
        if (!account.orgId || !account.projectId) return { account, snapshot: withoutCards(failedSnapshot(before, '尚未填写团队组织 ID 和团队项目 ID', at)) }
        // 额度和重置卡各问各的，一个没问到不影响另一个。
        const [quota, cards] = await Promise.all([
          settle(this.options.fetchQuota(key, account.orgId, account.projectId)),
          settle(this.options.fetchCards(key, account.orgId, account.projectId))
        ])
        const snapshot = quota.ok ? okSnapshot(quota.value, at, before) : failedSnapshot(before, quota.error, at)
        if (cards.ok) Object.assign(snapshot, { cards: cards.value, cardsError: null })
        else snapshot.cardsError = cards.error
        return { account, snapshot }
      })
    )
    const next: Record<string, QuotaSnapshot> = {}
    const failed: string[] = []
    for (const { account, snapshot } of results) {
      if (snapshot.ok) {
        const samples = [...(this.history.get(account.id) ?? []), toSample(snapshot)].slice(-HISTORY_LIMIT)
        this.history.set(account.id, samples)
        snapshot.minutesLeft = estimateMinutesLeft(samples, snapshot.at)
        this.notified.delete(account.id)
      } else if (snapshot.failures >= FAILURES_BEFORE_NOTICE && !this.notified.has(account.id)) {
        this.notified.add(account.id)
        failed.push(account.name)
      }
      next[account.id] = snapshot
    }
    await store.saveSnapshots(next)
    this.finishedAt = this.now()
    this.options.onPoll?.({ failed })
  }
}
