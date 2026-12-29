// 从 CC Switch 导入账号。只读它的数据库，读一次就不再碰；插件不写它的数据库。
// 这是可选功能，CC Switch 没装或者库打不开都不影响别的。
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

/** CC Switch 里一个智谱团队版供应商。 */
export interface CcSwitchProvider {
  /** 在 CC Switch 里起的名字。 */
  name: string
  key: string
  orgId: string
  projectId: string
}

export interface CcSwitchRead {
  /** 两个 ID 都齐的供应商，按 CC Switch 面板上的顺序。 */
  providers: CcSwitchProvider[]
  /** 是智谱的号、但 meta 里缺组织 ID 或项目 ID 的个数。 */
  missingIds: number
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

/** 从一行 provider 记录里读出要的东西。不是智谱的返回 undefined。 */
export function parseProvider(row: { name?: unknown; settings_config?: unknown; meta?: unknown }): CcSwitchProvider | 'missing-ids' | undefined {
  let config: { env?: Record<string, unknown> } = {}
  let meta: { usage_script?: Record<string, unknown> } = {}
  try {
    config = JSON.parse(String(row.settings_config ?? '{}'))
    meta = JSON.parse(String(row.meta ?? '{}'))
  } catch {
    return undefined
  }
  // 智谱团队版的地址和个人版一样，靠地址认出来是智谱就行。
  if (!String(config.env?.ANTHROPIC_BASE_URL ?? '').includes('bigmodel.cn')) return undefined
  const key = text(config.env?.ANTHROPIC_AUTH_TOKEN)
  if (!key) return undefined
  const orgId = text(meta.usage_script?.teamOrganizationId)
  const projectId = text(meta.usage_script?.teamProjectId)
  if (!orgId || !projectId) return 'missing-ids'
  return { name: text(row.name), key, orgId, projectId }
}

/** 读 CC Switch 的数据库。文件不在就返回空。 */
export function readCcSwitch(file: string = join(homedir(), '.cc-switch', 'cc-switch.db')): CcSwitchRead {
  if (!existsSync(file)) return { providers: [], missingIds: 0 }
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    const rows = db
      .prepare("SELECT name, settings_config, meta FROM providers WHERE app_type = 'claude' ORDER BY sort_index")
      .all() as { name?: unknown; settings_config?: unknown; meta?: unknown }[]
    const providers: CcSwitchProvider[] = []
    let missingIds = 0
    for (const row of rows) {
      const parsed = parseProvider(row)
      if (parsed === 'missing-ids') missingIds += 1
      else if (parsed) providers.push(parsed)
    }
    return { providers, missingIds }
  } finally {
    db.close()
  }
}
