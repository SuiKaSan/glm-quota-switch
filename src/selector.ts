// 选号：每个请求按什么顺序试哪些号，某个号出错以后怎么处置。纯逻辑，不发请求。
import type { QuotaSnapshot, Skipped } from './protocol'

/** 选号时看到的一个号。没有 key 的号不进来。 */
export interface Contender {
  id: string
  name: string
  key: string
  /** 最近一次查到的额度，没查过是 null。 */
  quota: QuotaSnapshot | null
}

/** 一个请求在一个号上试出来的结果。 */
export type Outcome =
  | { kind: 'ok'; detail: string }
  /** 速率限制一类的 429（1302）。这个请求换下一个号，出错的号照常参与选号。 */
  | { kind: 'rate'; detail: string }
  /** 额度用完（429 1308）。这个请求换下一个号，出错的号停用到下一轮轮询确认。 */
  | { kind: 'quota'; detail: string }
  /**
   * 超时、连接失败、401、403、404、408、409、451 和 5xx。这个请求换下一个号，出错的号先停用，
   * 额度够线却连续出错就停几分钟。
   * said 是上游在错误返回体里说的话，只在返回体里没有数字错误码时才有，跟着换号原因走。
   */
  | { kind: 'fault'; detail: string; said?: string }
  /** 请求本身有问题的 4xx（400 等）。不换号，报错原样交给客户端。 */
  | { kind: 'bad'; detail: string }

/** 请求本身有问题、换哪个号都一样的状态码。照 CC Switch 的标准。 */
const NO_SWITCH = new Set([400, 405, 406, 413, 414, 415, 422, 501])

/** 智谱的错误码：模型接口和 MCP 接口放在 error.code，是字符串；额度接口放在 code，是数字。 */
function errorCode(body: unknown): string | null {
  const error = (body as { error?: { code?: unknown } } | null)?.error
  const raw = error?.code ?? (body as { code?: unknown } | null)?.code
  if (raw === undefined || raw === null || raw === '') return null
  const code = String(raw)
  return /^\d+$/.test(code) ? code : null
}

/** 换号原因里最多带多少个字的上游原话。 */
const SAID_LIMIT = 80

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** JSON 返回体里写着原因的那几个位置：JSON-RPC 的 error.message、智谱格式的 error.message，或者 message、msg、一个字符串的 error。 */
function saidOf(body: unknown): string | null {
  if (body === null || typeof body !== 'object') return null
  const error = (body as { error?: unknown }).error
  const places = [error !== null && typeof error === 'object' ? (error as { message?: unknown }).message : error, (body as { message?: unknown }).message, (body as { msg?: unknown }).msg]
  for (const place of places) {
    if (typeof place === 'string' && place.trim() !== '') return place.trim()
  }
  return null
}

/**
 * 上游在错误返回体里说的话，压成一行，最多 80 个字。返回体是 JSON 时只取里面写原因的那一句，别的取开头。
 * 用在返回体里没有数字错误码的失败上：2026-12-30 联网搜索的 MCP 接口回过两次 500，返回体没留下来，事后查不出原因。
 */
export function errorExcerpt(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  if (flat === '') return ''
  const said = (saidOf(jsonOf(flat)) ?? flat).replace(/\s+/g, ' ').trim()
  return said.length > SAID_LIMIT ? `${said.slice(0, SAID_LIMIT)}…` : said
}

/**
 * 按上游回的状态码和返回体，判断要不要换号、出错号怎么处置。body 是解析过的 JSON，解析不出来是 null。
 * excerpt 是返回体的原话（errorExcerpt 的结果），有数字错误码时用不上，没有时跟着换号原因走。
 */
export function classify(status: number, body: unknown, excerpt = ''): Outcome {
  if (status < 400) return { kind: 'ok', detail: '' }
  const code = errorCode(body)
  const detail = code ? `HTTP ${status} ${code}` : `HTTP ${status}`
  if (NO_SWITCH.has(status)) return { kind: 'bad', detail }
  // 1302 是限速，跟额度没关系；别的没见过的 429 也当限速处理，不停用。
  if (status === 429) return { kind: code === '1308' ? 'quota' : 'rate', detail }
  return code || excerpt === '' ? { kind: 'fault', detail } : { kind: 'fault', detail, said: excerpt }
}

/** 换号的原因，写给人看的。 */
export function reasonText(outcome: Outcome): string {
  switch (outcome.kind) {
    case 'ok':
      return '成功'
    case 'rate':
      return `触发限速（${outcome.detail}）`
    case 'quota':
      return `额度已用完（${outcome.detail}）`
    case 'bad':
      return `请求无效（${outcome.detail}）`
    case 'fault':
      // 上游说了话就带上：面板的切换记录和状态里都看得到，下次出错查得出原因。
      return outcome.said ? `请求异常（${outcome.detail}）：${outcome.said}` : `请求异常（${outcome.detail}）`
  }
}

/** 连续出错几次算“这个号有问题”，停它几分钟。1308 不算，额度用完不是号坏了。 */
export const FAULTS_BEFORE_BACKOFF = 3
export const BACKOFF_MS = 5 * 60 * 1000

export interface SelectorOptions {
  /** 线，百分比。5 小时额度或周额度剩不到它就不用这个号。 */
  thresholdPercent: () => number
  /** 现在的时刻，毫秒时间戳。测试时换掉。 */
  now?: () => number
}

/** report 的回答：这个请求要不要换下一个号；各个号的状态有没有变（变了要刷新面板和状态栏）。 */
export interface Verdict {
  moveOn: boolean
  changed: boolean
}

/** 一次轮询查完以后的结果：是不是刚开始“所有号都不够线”。 */
export interface PollResult {
  allLow: boolean
}

interface Pause {
  reason: string
}

/** 两个额度里较低的那个剩余比例。没有读数的档当满的算。 */
function lowest(quota: QuotaSnapshot | null): number {
  if (!quota) return 1
  return Math.min(quota.fiveHour?.left ?? 1, quota.week?.left ?? 1)
}

function percentOf(band: QuotaSnapshot['fiveHour']): string {
  return `${Math.round((band?.left ?? 1) * 100)}%`
}

export class Selector {
  /** 报错以后先停用的号，等下一轮轮询确认。key 是账号 id。 */
  private readonly paused = new Map<string, Pause>()
  /** 连续出错几次。成功一次就清零。 */
  private readonly faults = new Map<string, number>()
  /** 连续出错够了次数，停到这个时刻。 */
  private readonly backoff = new Map<string, { until: number; reason: string }>()
  private allLowNotified = false

  constructor(private readonly options: SelectorOptions) {}

  private get now(): () => number {
    return this.options.now ?? Date.now
  }

  private isLow(account: Contender, threshold: number): boolean {
    return lowest(account.quota) < threshold
  }

  /** 现在为什么不选这个号。选它的时候是 null。 */
  skipped(account: Contender): Skipped | null {
    const thresholdPercent = this.options.thresholdPercent()
    const threshold = thresholdPercent / 100
    if (this.isLow(account, threshold)) {
      const quota = account.quota
      const low = [
        quota?.fiveHour && quota.fiveHour.left < threshold ? `5 小时额度剩余 ${percentOf(quota.fiveHour)}` : '',
        quota?.week && quota.week.left < threshold ? `周额度剩余 ${percentOf(quota.week)}` : ''
      ].filter(Boolean)
      return { kind: 'low', detail: `${low.join('、')}，低于阈值 ${thresholdPercent}%`, until: null }
    }
    const backoff = this.backoff.get(account.id)
    if (backoff && backoff.until > this.now()) return { kind: 'backoff', detail: backoff.reason, until: backoff.until }
    if (this.paused.has(account.id)) return { kind: 'error', detail: `${this.paused.get(account.id)?.reason}，待下一轮查询确认`, until: null }
    return null
  }

  /**
   * 按尝试顺序排好的号，排在最前的就是下一个请求会用的。
   * 够线的按传入的顺序排在前面（后台程序给的是使用顺序）；不够线的跟在后面，剩得多的在前；报错停用的排在最后，也是剩得多的在前。
   */
  order(accounts: readonly Contender[]): Contender[] {
    const tier = (account: Contender): number => {
      const skipped = this.skipped(account)
      return skipped === null ? 0 : skipped.kind === 'low' ? 1 : 2
    }
    const rank = new Map(accounts.map((account) => [account.id, tier(account)]))
    // 排序是稳定的：同一档里顺序不变。
    return [...accounts].sort((a, b) => {
      const by = (rank.get(a.id) ?? 0) - (rank.get(b.id) ?? 0)
      if (by !== 0) return by
      // 不够线的和停用的里面，剩得多的在前。
      return (rank.get(a.id) ?? 0) > 0 ? lowest(b.quota) - lowest(a.quota) : 0
    })
  }

  /** 一个请求在某个号上试完了。 */
  report(id: string, outcome: Outcome): Verdict {
    switch (outcome.kind) {
      case 'ok': {
        // 成功过一次，就说明它现在能用。停几分钟的惩罚照旧，到时间自己解除。
        const changed = this.paused.delete(id)
        this.faults.delete(id)
        return { moveOn: false, changed }
      }
      case 'bad':
        return { moveOn: false, changed: false }
      case 'rate':
        return { moveOn: true, changed: false }
      case 'quota': {
        const changed = this.paused.get(id)?.reason !== reasonText(outcome)
        this.paused.set(id, { reason: reasonText(outcome) })
        return { moveOn: true, changed }
      }
      default: {
        const changed = this.paused.get(id)?.reason !== reasonText(outcome)
        this.paused.set(id, { reason: reasonText(outcome) })
        const faults = (this.faults.get(id) ?? 0) + 1
        if (faults >= FAULTS_BEFORE_BACKOFF) {
          this.faults.set(id, 0)
          this.backoff.set(id, { until: this.now() + BACKOFF_MS, reason: `连续 ${FAULTS_BEFORE_BACKOFF} 次请求异常（最近一次 ${outcome.detail}）` })
          return { moveOn: true, changed: true }
        }
        this.faults.set(id, faults)
        return { moveOn: true, changed }
      }
    }
  }

  /**
   * 一轮轮询查完以后调用。被报错停用的号，这一轮读到了额度就按额度说话：够线就放回来，
   * 不够线交给“额度不够线”接着管。没读到额度就先不放。
   */
  afterPoll(accounts: readonly Contender[]): PollResult {
    for (const id of [...this.paused.keys()]) {
      const quota = accounts.find((account) => account.id === id)?.quota
      if (quota?.ok) this.paused.delete(id)
    }
    // 所有的号都不到线时提醒一次。等有号回到线以上，才可能再提醒。
    const threshold = this.options.thresholdPercent() / 100
    const allLow = accounts.length > 0 && accounts.every((account) => this.isLow(account, threshold))
    const justNow = allLow && !this.allLowNotified
    this.allLowNotified = allLow
    return { allLow: justNow }
  }

  /** 一个号被删了以后，把它的记录也丢掉。 */
  forget(id: string): void {
    this.paused.delete(id)
    this.faults.delete(id)
    this.backoff.delete(id)
  }
}
