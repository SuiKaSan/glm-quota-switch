// 面板和后台程序之间的约定，两边都读这个文件。
// 面板不能加载带 Node 接口的模块，所以这个文件里只能有类型，不能有运行时代码，也不能引用别的带 Node 接口的文件。

export {}

/** 中转每处理完一个请求记下的一行。 */
export interface ProxyLogEntry {
  at: number
  method: string
  path: string
  /** 回给客户端的状态码；没等到上游响应是 0。 */
  status: number
  ms: number
  /** 最后用的那个号的显示名。请求没发出去（被中转挡下），或者连智谱都没连上时是 null。 */
  account: string | null
  /** 这个请求试了几个号。1 就是没换号。 */
  attempts: number
}

/** 中转换了一次号。 */
export interface SwitchEvent {
  at: number
  from: string
  to: string
  /** 为什么换，写给人看的。 */
  reason: string
  /** 属于哪一种：被限速、额度用完、出错。 */
  kind: 'rate' | 'quota' | 'fault'
  /** 请求的路径，不带查询串。 */
  path: string
}

/** 现在为什么不选中转这个号。选它的时候是 null。 */
export interface Skipped {
  /** 额度不够线；报错以后先停用，等下一轮确认；连续出错，停几分钟。 */
  kind: 'low' | 'error' | 'backoff'
  /** 原因，写给人看的。 */
  detail: string
  /** 停到什么时候，毫秒时间戳。只有 backoff 有。 */
  until: number | null
}

/** 中转的状态。不含密钥。 */
export interface ProxyInfo {
  port: number
  listening: boolean
  /** 监听失败时的原因。 */
  error: string | null
  upstream: string
  /** 现在中转用的 key 从哪儿来。 */
  keySource: string
}

/** 一个账号。key 不在这里：它存在插件的加密存储里，永远不发给面板。 */
export interface Account {
  id: string
  /** 显示名，自己起的。 */
  name: string
  /** 团队组织 ID。 */
  orgId: string
  /** 团队项目 ID。 */
  projectId: string
  hasKey: boolean
}

/** 新增或修改账号时填的内容。修改时 key 可以不填，不填就是不改。 */
export interface AccountInput {
  name: string
  key?: string
  orgId: string
  projectId: string
}

/** 一档额度，5 小时的或每周的。数字都是积分。 */
export interface QuotaBand {
  /** 总量。 */
  usage: number
  /** 已用。 */
  used: number
  /** 剩多少，0 到 1。 */
  left: number
  /** 重置时刻，毫秒时间戳。这一档还没开始用时是 null。 */
  resetsAt: number | null
}

/** 一张还能用的重置卡。用过和过期的不算。 */
export interface ResetCard {
  /** 哪一档的卡：5 小时的，或每周的。 */
  tier: 'fiveHour' | 'week'
  /** 到期时刻，毫秒时间戳。智谱给的到期时间认不出来时是 null。 */
  expiresAt: number | null
  /** 智谱给这一张卡的编号，原样留着（是数字就是数字，是文字就是文字）。用卡时要带回去。列表里没给时是 null，这样的卡用不了。 */
  recordId: string | number | null
  /** 智谱给的发放类型，用卡时也要带回去。没给时是空串。 */
  grantType: string
}

/** 查到的一个号的额度，和它的重置卡。 */
export interface QuotaSnapshot {
  /** 上次查的时刻，毫秒时间戳。 */
  at: number
  ok: boolean
  /** 查不到时的原因。 */
  error: string | null
  fiveHour: QuotaBand | null
  week: QuotaBand | null
  /** 连续查失败了几次。 */
  failures: number
  /**
   * 按最近的用量估计还能用多少分钟。最近没有用量，或者刚开始用还估不出来时是 null。
   * 智谱的记账会拖几分钟才记完，这个数只能当参考。
   */
  minutesLeft: number | null
  /** 最近一次查到的还能用的重置卡，按到期时刻从近到远。一次都没查到时是 null。 */
  cards: ResetCard[] | null
  /** 最近一次查重置卡没查到时的原因。查到了是 null；没查到时 cards 留着上一次的数。 */
  cardsError: string | null
}

/** 面板上看到的一个号：账号加上它的额度、现在是不是在用、中转下一个请求会不会用它。 */
export interface AccountView extends Account {
  /** 还没查过时是 null。 */
  quota: QuotaSnapshot | null
  /**
   * 现在实际在用的号。接管时是中转排头的那个号；没接管时是 key 和 ~/.claude/settings.json 里一样的那个号。
   */
  inUse: boolean
  /** 中转的下一个请求会用它。没接管时它和 inUse 可能不是同一个号。 */
  next: boolean
  /** 现在为什么不选它。没有 key 的号也是 null。 */
  skipped: Skipped | null
  /**
   * 在面板上排第几位，从 0 数。在用的号排第一，接下来中转会用的号排第二，以此类推；没有 key 的排在最后。
   * accounts 这个数组本身是插件的存储顺序（新加的在后面，手动切换会把那个号挪到最前面），面板不按它排。
   */
  rank: number
}

export interface Settings {
  /** 5 小时额度或周额度剩不到这个百分比，就跳过这个号。 */
  thresholdPercent: number
  /** 多久查一次额度，秒。 */
  pollSeconds: number
}

/** 一条说明：插件刚自动处理了一件事，或者有件事没做成。 */
export interface TakeoverNote {
  /** info 是处理好了，danger 是没做成，要人来看。 */
  tone: 'info' | 'danger'
  text: string
}

/** 接管的现状，不含密钥。 */
export interface Takeover {
  /** Claude Code 的模型请求现在是不是真的走插件：settings.json 指向中转，口令也对。 */
  active: boolean
  /** 插件管不管那两个配置文件：没接管过、在管、用户点了暂停。 */
  mode: 'off' | 'on' | 'paused'
  /** ~/.claude/settings.json 里的地址现在指向谁。 */
  pointsTo: 'proxy' | 'zhipu' | 'other' | 'unknown'
  /** 指向的那一家，写给人看的，比如 open.bigmodel.cn。 */
  host: string
  /** 归插件管、但没走中转的 MCP 的名字。 */
  strayMcps: string[]
  /** 最近一次自动处理的事，或者没做成的事。 */
  note: TakeoverNote | null
}

/** 后台程序当前的状态，不含密钥。 */
export interface State {
  accounts: AccountView[]
  settings: Settings
  proxy: ProxyInfo
  takeover: Takeover
  /** 最近的换号，新的在后面。 */
  switches: SwitchEvent[]
  /** 中转最近处理过的请求，新的在后面。 */
  log: ProxyLogEntry[]
  poll: {
    /** 这一轮查额度开始的时刻；没在查是 null。 */
    startedAt: number | null
    /** 上一轮查完的时刻；还没查过是 null。 */
    finishedAt: number | null
  }
}

/**
 * 后台程序回答“没做成”。error 是写给用户看的原因，不带密钥。
 * 后台程序抛出来的错到了面板只剩一句笼统的话（比如 Invalid input），原因会丢，所以要放在回答里带过来。
 */
export interface Failure {
  ok: false
  error: string
}

declare module 'orca' {
  interface PluginRequests {
    /** 面板要的全部状态。 */
    'state.get': { output: State }
    /** 改设置。只改填了的项。 */
    'settings.save': { input: Partial<Settings>; output: Settings | Failure }
    /** 新增账号（不带 id）或修改账号（带 id）。 */
    'accounts.save': { input: AccountInput & { id?: string }; output: AccountView | Failure }
    'accounts.remove': { input: { id: string }; output: { ok: true } | Failure }
    /** 手动切换：接下来用这个号。会把它挪到使用顺序的最前面。 */
    'accounts.use': { input: { id: string }; output: { ok: true } | Failure }
    /**
     * 用这个号的一张重置卡。recordId 是卡片列表里那一张卡的编号，原样带回来。
     * 后台程序会先重新查一遍列表，确认那一张还能用才真去用；用完（或者没成）立刻重查这个号的额度和卡片。
     * 没做成时 error 是写给用户看的原因，不带密钥。uncertain 是 true 表示这一张用没用掉说不准
     * （连不上、超时，或者智谱没有明确回一句没成），这时 error 已经是一句完整的话，面板原样显示。
     */
    'cards.use': {
      input: { id: string; recordId: string | number }
      output: { ok: true; tier: ResetCard['tier'] } | Failure | { ok: false; error: string; uncertain: true }
    }
    /** 从 CC Switch 导入账号。只读一次它的数据库。 */
    'accounts.import': { output: { added: number; skipped: number; failed: number; renamed: number } | Failure }
    /** 立刻查一遍额度，不等下一轮。 */
    'quota.refresh': { output: { ok: true } | Failure }
    /** 接管：把 Claude Code 的两个配置文件改成走插件。 */
    'takeover.start': { output: Takeover | Failure }
    /** 暂停接管：把两个配置文件写回直连。 */
    'takeover.pause': { output: Takeover | Failure }
    /** 中转的状态。 */
    'proxy.info': { output: ProxyInfo }
    /** 中转最近处理过的请求。 */
    'proxy.log': { output: { entries: ProxyLogEntry[] } }
    /** 中转认的本地口令。开发期从命令行手测中转时用，面板不请求它。 */
    'proxy.token': { output: { token: string } }
  }
  interface PluginPanelEvents {
    /** 状态变了（额度查完了、账号改了、设置改了、中转处理了请求）。面板收到后重新请求 state.get。 */
    'state.changed': { at: number }
  }
}
