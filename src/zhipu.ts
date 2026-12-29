// 智谱的额度接口、重置卡列表接口和用重置卡的接口。官方文档没写：前两个的格式出自 CC Switch 的源码和 sub2api 的实现，
// 2026-12-28 用四个号验证过；用卡的写法出自智谱官网前端的代码（2026-12-29 读的），还没在真的智谱上调过。
import type { QuotaBand, ResetCard } from './protocol'

const QUOTA_URL = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2'
const CARDS_URL = 'https://open.bigmodel.cn/api/biz/customer-package-reset/list?targetType=TEAM'
const USE_URL = 'https://open.bigmodel.cn/api/biz/customer-package-reset/use'
/** 等智谱回应多久。测试里可以调短，好走通超时那一条路。 */
export const zhipuOptions = { timeoutMs: 15_000 }
/** 北京时间比 UTC 快几个小时。智谱给的不带时区的时间都按它算。 */
const BEIJING_OFFSET_HOURS = 8

/** 额度接口整理出来的样子。 */
export interface ParsedQuota {
  fiveHour: QuotaBand | null
  week: QuotaBand | null
}

interface RawLimit {
  type?: unknown
  unit?: unknown
  usage?: unknown
  currentValue?: unknown
  nextResetTime?: unknown
}

function band(limit: RawLimit): QuotaBand {
  const usage = Number(limit.usage)
  const used = Number(limit.currentValue)
  // currentValue 会略超 usage，remaining 被压成 0，所以剩余比例自己算。
  const left = usage > 0 ? Math.max(0, Math.min(1, (usage - used) / usage)) : 0
  const reset = Number(limit.nextResetTime)
  return { usage, used, left, resetsAt: Number.isFinite(reset) && reset > 0 ? reset : null }
}

/** 把额度接口的返回体整理成两档。认不出来就抛错，原因写给用户看。 */
export function parseQuota(body: unknown): ParsedQuota {
  const data = (body as { data?: { limits?: unknown } } | null)?.data
  const limits = (data as { limits?: unknown } | undefined)?.limits
  // key 对、但组织 ID 或项目 ID 不对（或者没带）时，智谱照样说成功，只是 data 是空的（2026-12-28 试过）。
  if (!Array.isArray(limits)) throw new Error('智谱未返回额度数据，请检查团队组织 ID 和团队项目 ID 是否正确')
  let fiveHour: QuotaBand | null = null
  let week: QuotaBand | null = null
  for (const limit of limits as RawLimit[]) {
    // 国内版把 TOKENS_LIMIT 改名成了 CREDIT_LIMIT，两个都认。
    if (limit?.type !== 'CREDIT_LIMIT' && limit?.type !== 'TOKENS_LIMIT') continue
    // 两档靠 unit 区分：3 是 5 小时，6 是每周。不能按重置时间排序。
    if (limit.unit === 3) fiveHour = band(limit)
    else if (limit.unit === 6) week = band(limit)
  }
  if (!fiveHour && !week) throw new Error('返回数据中没有可识别的额度档位')
  return { fiveHour, week }
}

/**
 * 智谱给的到期时间是“2026-12-30 08:00:00”，不带时区，按北京时间（东八区）算。
 * 认不出来返回 null。给出的要是毫秒时间戳，就原样当时间戳用。
 */
export function parseCardExpiry(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? value : null
  if (typeof value !== 'string') return null
  const match = /^(\d{4})-(\d{1,2})-(\d{1,2})[T ](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(value.trim())
  if (!match) return null
  const [year, month, day, hour, minute, second] = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5]), Number(match[6] ?? 0)]
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null
  const ms = Date.UTC(year, month - 1, day, hour - BEIJING_OFFSET_HOURS, minute, second)
  // 2 月 30 日这样的日子 Date.UTC 会顺到下个月，不算认出来：按北京时间拆回去核对一遍。
  const back = new Date(ms + BEIJING_OFFSET_HOURS * 3600_000)
  const same =
    back.getUTCFullYear() === year &&
    back.getUTCMonth() === month - 1 &&
    back.getUTCDate() === day &&
    back.getUTCHours() === hour &&
    back.getUTCMinutes() === minute &&
    back.getUTCSeconds() === second
  return same ? ms : null
}

/** 重置卡按到期时刻从近到远排，认不出到期时刻的排在最后。同时到期的保持原来的先后。 */
export function sortCards(cards: readonly ResetCard[]): ResetCard[] {
  return [...cards].sort((left, right) => {
    if (left.expiresAt === right.expiresAt) return 0
    if (left.expiresAt === null) return 1
    if (right.expiresAt === null) return -1
    return left.expiresAt - right.expiresAt
  })
}

/**
 * 把重置卡列表的返回体整理成还能用的卡，每张带是哪一档、什么时候到期、这一张的编号和发放类型，按到期时刻从近到远。
 * 过期的卡还留在列表里，available 是 false，所以只收 available 为 true 的。
 * 编号（recordId）是数字就留数字，是文字就留文字，用卡时要原样带回去；别的样子（没有、对象）记成 null，这样的卡用不了。
 */
export function parseCards(body: unknown): ResetCard[] {
  const data = (body as { data?: { fiveHourResets?: unknown; weekResets?: unknown } } | null)?.data
  // data 没有时算没查到。额度接口在组织 ID、项目 ID 不对时 data 就是空的；重置卡接口在这种情况下的返回没单独试过，按一样的规矩办。
  if (!data || typeof data !== 'object' || Object.keys(data).length === 0) throw new Error('智谱未返回重置卡列表，请检查团队组织 ID 和团队项目 ID 是否正确')
  const usable = (list: unknown, tier: ResetCard['tier']): ResetCard[] =>
    Array.isArray(list)
      ? list
          .filter((item) => (item as { available?: unknown } | null)?.available === true)
          .map((item) => {
            const raw = item as { expireTime?: unknown; recordId?: unknown; grantType?: unknown }
            const recordId = typeof raw.recordId === 'number' || typeof raw.recordId === 'string' ? raw.recordId : null
            return { tier, expiresAt: parseCardExpiry(raw.expireTime), recordId, grantType: typeof raw.grantType === 'string' ? raw.grantType : '' }
          })
      : []
  return sortCards([...usable(data.fiveHourResets, 'fiveHour'), ...usable(data.weekResets, 'week')])
}

/**
 * 鉴权失败时智谱照样回 HTTP 200，只能在返回体里看 success 和 code。
 * 没带 Authorization 是 code 1001，key 不对是 code 401（“令牌已过期或验证不正确”），2026-12-28 试过。
 */
function describeFailure(code: unknown, msg: unknown): string {
  const text = msg === undefined ? '' : String(msg)
  const detail = text || `code ${String(code)}`
  if (code === 1001 || code === 401 || /Authorization|令牌|token/i.test(text)) return `智谱未识别该 API Key，请检查是否复制有误（${detail}）`
  return `智谱返回：${detail}`
}

/** 报错里不能出现 key。智谱要是把 key 原样回在报错信息里，换成星号。 */
function scrub(text: string, key: string): string {
  return key ? text.split(key).join('***') : text
}

/** 智谱一次回答里和成败有关的三个字段。鉴权失败时它照样回 HTTP 200，只能看这三个。 */
interface Reply {
  success?: unknown
  code?: unknown
  msg?: unknown
}

/**
 * fetch 没拿到回应时，写一句给人看的原因。
 * 超时最好认：这个 signal 只有超时才会中止，它中止了就是超时。再看一眼报错里的字样，是为了测试，也为了别的运行时。
 * 连不上的时候 Node 只说一句“fetch failed”，真正的原因（ECONNREFUSED、ENOTFOUND 这些）在 cause 里，有就带上。
 */
function unreachableText(error: unknown, signal: AbortSignal): string {
  const outer = error instanceof Error ? error : null
  const cause = (error as { cause?: unknown } | null)?.cause
  const inner = cause instanceof Error ? cause : null
  const said = [outer?.message, inner?.message, typeof cause === 'string' ? cause : ''].filter(Boolean).join(' ')
  if (signal.aborted || /timeout|abort|timed out/i.test(said)) return '连接智谱超时'
  const code = cause !== null && typeof cause === 'object' && typeof (cause as { code?: unknown }).code === 'string' ? (cause as { code: string }).code : ''
  const detail = code || inner?.message || (typeof cause === 'string' ? cause : '') || outer?.message || String(error ?? '未知错误')
  return `无法连接智谱：${detail.split('\n')[0]}`
}

/**
 * 带着一个号的 key 和两个 ID 去问智谱，拿回它的回答。
 * 连不上、超时、回答不是 JSON 时抛错，错误信息里不带 key。回答自己说没成时不在这里抛：
 * 查额度、查列表的由 askZhipu 按固定的说法报错，用卡的要把智谱的原话带回去。
 */
async function send(
  url: string,
  key: string,
  orgId: string,
  projectId: string,
  init: { method: 'GET' | 'POST'; body?: string } = { method: 'GET' }
): Promise<{ ok: boolean; status: number; reply: Reply | null }> {
  const signal = AbortSignal.timeout(zhipuOptions.timeoutMs)
  let res: Response
  try {
    res = await fetch(url, {
      method: init.method,
      headers: {
        Authorization: key,
        'bigmodel-organization': orgId,
        'bigmodel-project': projectId,
        ...(init.body === undefined ? {} : { 'Content-Type': 'application/json' })
      },
      ...(init.body === undefined ? {} : { body: init.body }),
      signal
    })
  } catch (error) {
    throw new Error(scrub(unreachableText(error, signal), key))
  }
  let body: unknown = null
  try {
    body = await res.json()
  } catch {
    // 下面按没看懂回答处理。
  }
  return { ok: res.ok, status: res.status, reply: body as Reply | null }
}

/** 带着一个号的 key 和两个 ID 去问智谱。失败就抛错，错误信息里不带 key。 */
async function askZhipu(url: string, key: string, orgId: string, projectId: string): Promise<unknown> {
  const { ok, status, reply } = await send(url, key, orgId, projectId)
  if (!ok || reply?.success !== true) {
    throw new Error(scrub(describeFailure(reply?.code ?? status, reply?.msg ?? `HTTP ${status}`), key))
  }
  return reply
}

/** 查一个号的额度。 */
export function fetchQuota(key: string, orgId: string, projectId: string): Promise<ParsedQuota> {
  return askZhipu(QUOTA_URL, key, orgId, projectId).then(parseQuota)
}

/** 查一个号还有哪些重置卡能用。 */
export function fetchCards(key: string, orgId: string, projectId: string): Promise<ResetCard[]> {
  return askZhipu(CARDS_URL, key, orgId, projectId).then(parseCards)
}

/** 用一张重置卡要带的四样，前三样从卡片列表里那一条来。requestId 每次调用新生成一个，由调用的人给。 */
export interface UseCardInput {
  tier: ResetCard['tier']
  recordId: string | number
  grantType: string
  requestId: string
}

/**
 * 用卡的结果。没成时 reason 是原因。
 * uncertain 是 true 表示这一张用没用掉说不准：连不上、超时，或者智谱没有明确回一句没成（回答看不懂、
 * success 不是 false）。只有智谱明说 success 是 false 才算确定没成，所以别把它当成普通的失败去重试。
 */
export type UseCardResult = { ok: true } | { ok: false; reason: string; uncertain: boolean }

/** 两档的卡在用卡接口里叫的名字。 */
const RESET_TYPE = { fiveHour: 'FIVE_HOUR', week: 'WEEK' } as const

/**
 * 用一张重置卡。只认回答里 code 是 200 而且 success 是 true，智谱官网的前端就是这么判断的。
 * 没成时不抛错，reason 是智谱的原话（msg），没有原话时写 code 或者 HTTP 状态。其中一句要认得出来：
 * “指定的重置次数不可用，请刷新后重试”，意思是这张卡已经不在了。
 * 智谱明说 success 是 false 的才算确定没成（uncertain 是 false）。连不上、超时、回答看不懂、
 * success 不是 false 的，这一张用没用掉说不准（uncertain 是 true），这里都不重试。
 */
export async function useResetCard(key: string, orgId: string, projectId: string, card: UseCardInput): Promise<UseCardResult> {
  const body = JSON.stringify({
    targetType: 'TEAM',
    resetType: RESET_TYPE[card.tier],
    recordId: card.recordId,
    grantType: card.grantType,
    requestId: card.requestId
  })
  let answer: Awaited<ReturnType<typeof send>>
  try {
    answer = await send(USE_URL, key, orgId, projectId, { method: 'POST', body })
  } catch (error) {
    // 连不上、超时。请求可能已经到了智谱，这一张用没用掉说不准。send 报的错里已经不带 key。
    return { ok: false, reason: error instanceof Error ? error.message : String(error), uncertain: true }
  }
  const { ok, status, reply } = answer
  if (ok && reply?.code === 200 && reply.success === true) return { ok: true }
  const text = reply?.msg === undefined ? '' : String(reply.msg)
  const reason = scrub(text || (reply ? `code ${String(reply.code ?? '未知')}` : `HTTP ${status}`), key)
  return { ok: false, reason, uncertain: reply?.success !== false }
}
