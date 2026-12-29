// 插件自己存的东西：账号（key 另外放加密存储）、设置、每个号最近一次的额度。
// 这个文件里所有会改数据的操作排成一队做，面板连点两下也不会互相覆盖。
import { randomUUID } from 'node:crypto'
import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import type { Account, AccountInput, QuotaSnapshot, Settings } from './protocol'

/** Store 只用得到 Orca 给的存储和加密存储这两样，方便测试时换成假的。 */
export type StoreHost = Pick<OrcaWorkerApi, 'storage' | 'secrets'>

/** 存进去的都是普通的 JSON 对象，类型上转一下。 */
function toJson(value: unknown): JsonValue {
  return value as JsonValue
}

const ACCOUNTS_KEY = 'accounts'
const SETTINGS_KEY = 'settings'
const SNAPSHOTS_KEY = 'snapshots'
/** 插件管不管 Claude Code 的配置文件。后台程序重启以后要还记得。 */
const MODE_KEY = 'takeover'

/** 插件管不管 Claude Code 的两个配置文件：off 没接管过，on 在管，paused 用户点了暂停。 */
export type TakeoverMode = 'off' | 'on' | 'paused'

function parseMode(raw: unknown): TakeoverMode {
  const mode = (raw && typeof raw === 'object' ? (raw as Record<string, unknown>).mode : raw) as unknown
  return mode === 'on' || mode === 'paused' ? mode : 'off'
}
/** 加密存储里每个号的 key 存的名字。 */
const keyName = (id: string) => `account-key:${id}`

export const DEFAULT_SETTINGS: Settings = { thresholdPercent: 10, pollSeconds: 60 }
/** 设置能填的范围。 */
const LIMITS = {
  thresholdPercent: [1, 50],
  pollSeconds: [10, 3600]
} as const

type StoredAccount = {
  id: string
  name: string
  orgId: string
  projectId: string
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** 把存过的设置补齐、夹进范围里。存坏了也不至于打不开面板。 */
export function normalizeSettings(raw: unknown): Settings {
  const source = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const pick = (name: keyof typeof LIMITS): number => {
    const [low, high] = LIMITS[name]
    const value = Number(source[name])
    if (!Number.isFinite(value)) return DEFAULT_SETTINGS[name]
    return Math.min(high, Math.max(low, Math.round(value)))
  }
  return { thresholdPercent: pick('thresholdPercent'), pollSeconds: pick('pollSeconds') }
}

function cleanText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function parseAccounts(raw: unknown): StoredAccount[] {
  if (!Array.isArray(raw)) return []
  const out: StoredAccount[] = []
  for (const item of raw as unknown[]) {
    const id = cleanText((item as { id?: unknown })?.id)
    if (!id) continue
    out.push({
      id,
      name: cleanText((item as { name?: unknown })?.name) || '未命名账号',
      orgId: cleanText((item as { orgId?: unknown })?.orgId),
      projectId: cleanText((item as { projectId?: unknown })?.projectId)
    })
  }
  return out
}

function parseSnapshots(raw: unknown): Record<string, QuotaSnapshot> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = raw as Record<string, QuotaSnapshot>
  for (const snapshot of Object.values(out)) {
    if (!snapshot || typeof snapshot !== 'object') continue
    // 旧版本存的重置卡是两档各几个数，没有每张卡的到期时刻；再后一版有到期时刻，没有每张卡的编号，面板上的“使用”用不了。
    // 两种都当没查过，下一轮查完就是新的了。
    if (snapshot.cards !== null && !Array.isArray(snapshot.cards)) snapshot.cards = null
    else if (Array.isArray(snapshot.cards) && snapshot.cards.some((card) => !card || !('recordId' in card))) snapshot.cards = null
  }
  return out
}

export class Store {
  private accounts: StoredAccount[] = []
  private withKey = new Set<string>()
  private current: Settings = { ...DEFAULT_SETTINGS }
  private mode: TakeoverMode = 'off'
  private saved: Record<string, QuotaSnapshot> = {}
  private queue: Promise<unknown> = Promise.resolve()

  private constructor(private readonly host: StoreHost) {}

  /** 从插件的存储里把东西读出来。 */
  static async load(host: StoreHost): Promise<Store> {
    const store = new Store(host)
    store.accounts = parseAccounts(await host.storage.get(ACCOUNTS_KEY))
    store.current = normalizeSettings(await host.storage.get(SETTINGS_KEY))
    store.mode = parseMode(await host.storage.get(MODE_KEY).catch(() => null))
    store.saved = parseSnapshots(await host.storage.get(SNAPSHOTS_KEY))
    // 只留还在的号的额度。
    for (const id of Object.keys(store.saved)) if (!store.accounts.some((account) => account.id === id)) delete store.saved[id]
    for (const account of store.accounts) if (await store.readKey(account.id)) store.withKey.add(account.id)
    return store
  }

  private readKey(id: string): Promise<string | null> {
    return this.host.secrets.get(keyName(id)).then(
      (value) => (typeof value === 'string' && value ? value : null),
      () => null
    )
  }

  /** 排队做一件会改数据的事。 */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private async writeAccounts(): Promise<void> {
    await this.host.storage.set(ACCOUNTS_KEY, toJson(this.accounts))
  }

  /** 账号列表，按面板上的顺序。返回的是副本。 */
  list(): Account[] {
    return this.accounts.map((account) => ({ ...account, hasKey: this.withKey.has(account.id) }))
  }

  /** 某个号的 key。没有或读不出来时是 null。只给后台程序内部用，不能发给面板。 */
  keyOf(id: string): Promise<string | null> {
    if (!this.accounts.some((account) => account.id === id)) return Promise.resolve(null)
    return this.readKey(id)
  }

  /** 抹掉一个号的 key，抹不掉也不吭声：用在收尾的时候，别盖住真正的错。 */
  private async forgetKey(id: string): Promise<void> {
    this.withKey.delete(id)
    await this.host.secrets.delete(keyName(id)).catch(() => undefined)
  }

  private async persistKey(id: string, key: string | undefined): Promise<void> {
    if (key === undefined) return
    if (key) await this.host.secrets.set(keyName(id), key)
    else await this.host.secrets.delete(keyName(id))
    if (key) this.withKey.add(id)
    else this.withKey.delete(id)
  }

  /** 新增账号（没有 id）或修改账号（有 id）。返回改完的样子。 */
  saveAccount(input: AccountInput & { id?: string }): Promise<Account> {
    return this.exclusive(async () => {
      const name = cleanText(input.name)
      const orgId = cleanText(input.orgId)
      const projectId = cleanText(input.projectId)
      // 改账号时空的 key 等于没填，就是不改。
      const key = cleanText(input.key) || undefined
      if (!name) throw new Error('显示名不能为空')
      if (key !== undefined && /\s/.test(key)) throw new Error('API Key 中不能含有空格，请检查是否复制有误')
      const existing = input.id ? this.accounts.find((account) => account.id === input.id) : undefined
      if (input.id && !existing) throw new Error('未找到该账号，可能已被删除')
      if (!existing && !key) throw new Error('API Key 不能为空')
      if (!existing && (!orgId || !projectId)) throw new Error('团队组织 ID 和团队项目 ID 均为必填项')

      let account: StoredAccount
      if (existing) {
        account = existing
      } else {
        account = { id: randomUUID(), name, orgId, projectId }
      }
      // 先存 key。加密存储坏了的话到这里就停，内存里的列表和存储都还没动，不留半个账号。
      await this.persistKey(account.id, key)
      if (existing) {
        account.name = name
        if (orgId) account.orgId = orgId
        if (projectId) account.projectId = projectId
      } else {
        this.accounts.push(account)
      }
      try {
        await this.writeAccounts()
      } catch (error) {
        // 新账号的列表没写进去，刚存的 key 也没人认得了，抹掉。
        if (!existing) await this.forgetKey(account.id)
        throw error
      }
      return { ...account, hasKey: this.withKey.has(account.id) }
    })
  }

  removeAccount(id: string): Promise<void> {
    return this.exclusive(async () => {
      const index = this.accounts.findIndex((account) => account.id === id)
      if (index < 0) return
      this.accounts.splice(index, 1)
      delete this.saved[id]
      await this.host.secrets.delete(keyName(id))
      this.withKey.delete(id)
      await this.writeAccounts()
      await this.host.storage.set(SNAPSHOTS_KEY, toJson(this.saved))
    })
  }

  /** 把一个号挪到最前面。手动切换用：排在最前的、够线的号就是下一个请求用的。 */
  moveToFront(id: string): Promise<void> {
    return this.exclusive(async () => {
      const index = this.accounts.findIndex((account) => account.id === id)
      if (index < 0) throw new Error('未找到该账号，可能已被删除')
      // 已经在最前面，什么都不用写。
      if (index === 0) return
      const [account] = this.accounts.splice(index, 1)
      this.accounts.unshift(account)
      await this.writeAccounts()
    })
  }

  settings(): Settings {
    return { ...this.current }
  }

  /** 插件管不管 Claude Code 的配置文件。 */
  takeoverMode(): TakeoverMode {
    return this.mode
  }

  saveTakeoverMode(mode: TakeoverMode): Promise<void> {
    return this.exclusive(async () => {
      await this.host.storage.set(MODE_KEY, toJson({ mode }))
      this.mode = mode
    })
  }

  /** 改设置。只改填了的项，值会被夹进范围里。 */
  saveSettings(patch: Partial<Settings>): Promise<Settings> {
    return this.exclusive(async () => {
      const next = normalizeSettings({ ...this.current, ...patch })
      this.current = next
      await this.host.storage.set(SETTINGS_KEY, toJson(next))
      return { ...next }
    })
  }

  /** 每个号最近一次查到的额度，按账号 id 放。 */
  snapshots(): Record<string, QuotaSnapshot> {
    return this.saved
  }

  /** 一轮查完后把结果存下来，后台程序重启了面板上也还有数可看。 */
  saveSnapshots(next: Record<string, QuotaSnapshot>): Promise<void> {
    return this.exclusive(async () => {
      const known = new Set(this.accounts.map((account) => account.id))
      this.saved = Object.fromEntries(Object.entries({ ...this.saved, ...next }).filter(([id]) => known.has(id)))
      await this.host.storage.set(SNAPSHOTS_KEY, toJson(this.saved))
    })
  }
}
