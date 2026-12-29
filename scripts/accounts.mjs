// 几个验证脚本共用的小工具：读账号、查额度、等记账稳定。不打印密钥，也不打印账号名（账号名里带着手机号）。
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const QUOTA_URL = 'https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2'
export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
export const used = (q) => `${q.five}/${q.week}`

/** 账号：key 加团队组织 ID 和项目 ID。当前号是 ~/.claude/settings.json 里正在用的那个。 */
export function readAccounts() {
  const currentKey = String(JSON.parse(readFileSync(join(homedir(), '.claude', 'settings.json'), 'utf8')).env?.ANTHROPIC_AUTH_TOKEN ?? '').trim()
  // 只读 CC Switch 的数据库，按它面板上的排列顺序。
  const db = new DatabaseSync(join(homedir(), '.cc-switch', 'cc-switch.db'), { readOnly: true })
  const rows = db.prepare("SELECT sort_index, settings_config, meta FROM providers WHERE app_type = 'claude' ORDER BY sort_index").all()
  db.close()
  const out = []
  for (const row of rows) {
    let config, meta
    try {
      config = JSON.parse(row.settings_config)
      meta = JSON.parse(row.meta)
    } catch {
      continue
    }
    const key = String(config?.env?.ANTHROPIC_AUTH_TOKEN ?? '').trim()
    if (!key) continue
    out.push({
      key,
      org: String(meta?.usage_script?.teamOrganizationId ?? ''),
      project: String(meta?.usage_script?.teamProjectId ?? ''),
      isCurrent: key === currentKey
    })
  }
  return out
}

export async function rawQuota(account) {
  const res = await fetch(QUOTA_URL, {
    headers: { authorization: account.key, 'bigmodel-organization': account.org, 'bigmodel-project': account.project },
    signal: AbortSignal.timeout(15000)
  })
  return res.json()
}

/** 两档额度的已用量（积分）。five 是 5 小时，week 是每周。 */
export async function quotaOf(account) {
  const json = await rawQuota(account)
  if (!json.success) throw new Error(`额度接口失败：code ${json.code}`)
  const out = { five: 0, week: 0, fiveLeft: 0, weekLeft: 0 }
  for (const limit of json.data.limits) {
    if (limit.unit === 3) Object.assign(out, { five: Number(limit.currentValue), fiveLeft: Number(limit.remaining) / Number(limit.usage) })
    else if (limit.unit === 6) Object.assign(out, { week: Number(limit.currentValue), weekLeft: Number(limit.remaining) / Number(limit.usage) })
  }
  return out
}

/** 把看着像 ID 的长串换成它的位数，别的原样保留。 */
export function mask(value) {
  if (Array.isArray(value)) return value.map(mask)
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mask(v)]))
  if (typeof value === 'string' && value.length >= 16 && !/[^\x00-\x7F]/.test(value) && !value.startsWith('http')) return `<${value.length} 位>`
  return value
}

/**
 * 等记账稳定。记账有延迟，大请求的账分好几笔、拖好几分钟才记完。
 * 连续 stableSeconds 秒读数不变才算稳，最多等 maxSeconds 秒。onChange 用来打印中途的变化。
 */
export async function waitStable(account, { stableSeconds = 45, maxSeconds = 900, label = '', onChange } = {}) {
  let last = await quotaOf(account)
  let calmMs = 0
  const started = Date.now()
  while (calmMs < stableSeconds * 1000 && Date.now() - started < maxSeconds * 1000) {
    await sleep(5000)
    const now = await quotaOf(account)
    if (now.five === last.five && now.week === last.week) calmMs += 5000
    else {
      onChange?.(last, now)
      calmMs = 0
    }
    last = now
  }
  return { quota: last, stable: calmMs >= stableSeconds * 1000, waitedMs: Date.now() - started }
}
