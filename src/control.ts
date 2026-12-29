// 接管：用户在面板上点了“接管”或“暂停接管”，插件去改 Claude Code 的两个配置文件。
// 接管期间盯着这两个文件，被改回去就改回来。
import { BACKUP_SUFFIX, backupOnce, readJsonFile, rewriteJsonFile, stamp, type TextFile } from './configfiles'
import type { Takeover, TakeoverNote } from './protocol'
import type { TakeoverMode } from './store'
import {
  CLAUDE_PATH,
  ZHIPU_ORIGIN,
  mcpsAreDirect,
  strayMcps,
  takeOverMcps,
  takeOverSettings,
  tokenOf,
  whereSettingsPoint,
  writeDirectMcps,
  writeDirectSettings,
  type PointsTo
} from './takeover'

const SETTINGS_LABEL = '~/.claude/settings.json'
const CLAUDE_LABEL = '~/.claude.json'
/** 同一种提醒多久内不重复发。有东西反复改文件时不至于弹个没完。 */
const NOTICE_COOLDOWN_MS = 10 * 60 * 1000

/** Control 只用得到这几样外面来的东西，测试时全可以换成假的。 */
export interface ControlOptions {
  settingsPath: string
  claudeJsonPath: string
  /** 中转的地址，比如 http://127.0.0.1:15730，结尾不带斜杠。 */
  proxyOrigin: () => string
  /** 中转是不是在听。没在听就不让接管：接管了请求没地方去。 */
  listening: () => boolean
  /** 列表里有没有带 key 的号。 */
  hasAccount: () => Promise<boolean>
  /** 插件的本地口令。 */
  token: () => Promise<string>
  /** 暂停时写回直连用的 key：排头第一个带 key 的号。一个都没有时返回 null。 */
  directKey: () => Promise<string | null>
  loadMode: () => Promise<TakeoverMode>
  saveMode: (mode: TakeoverMode) => Promise<void>
  notify: (body: string) => void
  log: (line: string) => void
}

function reason(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error)
  return text.split('\n')[0].slice(0, 300)
}

/** 还没看过文件时的状态。 */
const UNSEEN: Takeover = { active: false, mode: 'off', pointsTo: 'unknown', host: '', strayMcps: [], note: null }

export class Control {
  private mode: TakeoverMode = 'off'
  private view: Takeover = UNSEEN
  /** 上一次发某种提醒的时刻。 */
  private noticedAt = new Map<string, number>()
  /** 上一次看过时两个文件的印记。没变就不用再看。 */
  private lastMark: string | undefined
  private queue: Promise<unknown> = Promise.resolve()

  constructor(private readonly options: ControlOptions) {}

  /** 给面板看的状态。 */
  status(): Takeover {
    return { ...this.view, strayMcps: [...this.view.strayMcps] }
  }

  /** 后台程序启动时调一次：读回上次存的模式，看一眼文件。 */
  async init(): Promise<void> {
    this.mode = await this.options.loadMode().catch(() => 'off')
    await this.tick()
  }

  /** 用户点了“接管”。做不成时抛错，错里是原因。 */
  start(): Promise<Takeover> {
    return this.exclusive(async () => {
      if (!this.options.listening()) throw new Error('中转尚未运行，请先排除故障后再接管')
      if (!(await this.options.hasAccount())) throw new Error('列表中没有已配置 API Key 的账号。接管后请求将无账号可用，请先添加账号')
      const origin = this.proxyOrigin()
      const settings = readJsonFile(this.options.settingsPath)
      if (!settings) throw new Error(`${SETTINGS_LABEL} 不存在，未接管`)
      const where = whereSettingsPoint(settings.json, origin)
      if (where.pointsTo === 'other') throw new Error(`${SETTINGS_LABEL} 当前指向 ${where.host}，并非智谱。请先将 Claude Code 切回智谱后再接管`)
      if (where.pointsTo === 'unknown') throw new Error(`无法识别 ${SETTINGS_LABEL} 中的 ANTHROPIC_BASE_URL，未接管`)
      const token = await this.options.token()
      const mcpProblem = await this.takeOverFiles(token)
      await this.options.saveMode('on')
      this.mode = 'on'
      this.view = { ...this.view, mode: 'on', note: null }
      this.lastMark = undefined
      if (mcpProblem) this.announce('mcp', 'danger', mcpProblem, true)
      await this.scan()
      this.options.log(mcpProblem ? `接管完成，MCP 配置未修改：${mcpProblem}` : '接管完成：Claude Code 的模型请求和 MCP 均经过中转')
      return this.status()
    })
  }

  /** 用户点了“暂停接管”。接管中的话两个文件写回直连，之后不再盯着它们。做不成时抛错。 */
  pause(): Promise<Takeover> {
    return this.exclusive(async () => {
      const origin = this.proxyOrigin()
      let problem: string | null = null
      let settings: TextFile | null = null
      if (this.mode === 'on') {
        try {
          settings = readJsonFile(this.options.settingsPath)
        } catch (error) {
          problem = `${SETTINGS_LABEL} 未写回直连（${reason(error)}）`
        }
      }
      // 没接管过、或者配置被切到别家去了，都不碰文件：前者没什么可暂停的，后者是用户自己切的。
      const where = settings ? whereSettingsPoint(settings.json, origin) : null
      if (settings && where && (where.pointsTo === 'proxy' || where.pointsTo === 'zhipu')) {
        const original = await this.originalSettings()
        // key 用排头第一个带 key 的号。一个都没有时退回备份里原来的 key。
        const key = (await this.options.directKey()) ?? original.token
        if (!key) {
          throw new Error(`列表中没有已配置 API Key 的账号，无法确定写回配置的 API Key。请先添加账号再暂停，或手动将 ${SETTINGS_LABEL} 改回直连`)
        }
        await this.rewrite(
          this.options.settingsPath,
          SETTINGS_LABEL,
          (file) => writeDirectSettings(file.json, original.baseUrl, key),
          (json) => whereSettingsPoint(json, origin).pointsTo === 'zhipu' && tokenOf(json) === key
        )
        try {
          await this.writeMcpsDirect(key)
        } catch (error) {
          problem = `MCP 配置未写回直连（${reason(error)}）`
        }
      }
      await this.options.saveMode('paused')
      this.mode = 'paused'
      this.view = { ...this.view, mode: 'paused', note: null }
      this.lastMark = undefined
      if (problem) this.announce('pause', 'danger', problem, true)
      await this.scan()
      this.options.log(problem ? `已暂停接管，有一项未写回：${problem}` : '已暂停接管：两个配置文件已写回直连')
      return this.status()
    })
  }

  /** 看一眼两个文件。接管中被改回去的，改回来。返回给面板看的状态有没有变。 */
  tick(): Promise<boolean> {
    return this.exclusive(async () => {
      const mark = `${stamp(this.options.settingsPath)}|${stamp(this.options.claudeJsonPath)}`
      if (mark === this.lastMark) return false
      const before = JSON.stringify(this.view)
      await this.scan()
      if (this.mode === 'on') await this.heal()
      // 配置切到别家去了的话没有东西可做，记住印记，文件不变就不再读。
      // 别的情况没恢复好（包括中转还没在听）就不记，每一轮都再试。
      const settled =
        this.mode !== 'on' ||
        this.view.pointsTo === 'other' ||
        (this.view.active && this.view.strayMcps.length === 0 && this.options.listening())
      this.lastMark = settled ? mark : undefined
      return JSON.stringify(this.view) !== before
    })
  }

  /** 接管、暂停、盯文件排成一队做，不会一个写到一半另一个插进来。 */
  private exclusive<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task)
    this.queue = run.catch(() => undefined)
    return run
  }

  private proxyOrigin(): string {
    return this.options.proxyOrigin().replace(/\/+$/, '')
  }

  /** 读两个文件，算出现在的状态。读不了的文件当作不知道指向谁；原因到接管或暂停的时候再报。 */
  private async scan(): Promise<void> {
    const origin = this.proxyOrigin()
    let pointsTo: PointsTo = 'unknown'
    let host = ''
    let active = false
    let stray: string[] = []
    try {
      const settings = readJsonFile(this.options.settingsPath)
      if (settings) {
        const where = whereSettingsPoint(settings.json, origin)
        pointsTo = where.pointsTo
        host = where.host
        active = pointsTo === 'proxy' && tokenOf(settings.json) === (await this.options.token())
      }
    } catch {
      pointsTo = 'unknown'
      host = ''
      active = false
    }
    if (active) {
      try {
        const claudeJson = readJsonFile(this.options.claudeJsonPath)
        if (claudeJson) stray = strayMcps(claudeJson.json, origin, await this.options.token())
      } catch {
        stray = []
      }
    }
    this.view = { active, mode: this.mode, pointsTo, host, strayMcps: stray, note: this.view.note }
  }

  /** 接管中：settings.json 被改回直连就重新接管，MCP 被改回直连就改回中转。 */
  private async heal(): Promise<void> {
    // 中转还没在听就不去改配置：改了请求也没地方去。等它在听了，下一轮再处理。
    if (!this.options.listening()) return
    const token = await this.options.token()
    if (this.view.pointsTo === 'zhipu' || (this.view.pointsTo === 'proxy' && !this.view.active)) {
      try {
        const mcpProblem = await this.takeOverFiles(token)
        this.announce('settings', 'info', '配置已恢复为直连，插件已重新接管。', true)
        if (mcpProblem) this.announce('mcp', 'danger', mcpProblem, true)
      } catch (error) {
        this.announce('settings', 'danger', `配置已恢复为直连，插件自动重新接管失败：${reason(error)}`, true)
        return
      }
      await this.scan()
    }
    if (!this.view.active || this.view.strayMcps.length === 0) return
    try {
      const fixed = await this.fixMcps(token)
      if (fixed.length > 0) this.announce('mcp', 'info', `${fixed.join('、')} 的配置已恢复为直连，插件已改回经过中转。`, false)
    } catch (error) {
      this.announce('mcp', 'danger', `MCP 配置未能改为经过中转：${reason(error)}`, true)
    }
    await this.scan()
  }

  /**
   * 接管要写的两处。settings.json 必须写成，写不成就抛错。
   * MCP 那一处写不成不拦住接管，原因返回去给面板看：模型请求已经走中转了，只有 MCP 还直连。
   */
  private async takeOverFiles(token: string): Promise<string | null> {
    const origin = this.proxyOrigin()
    try {
      await this.rewrite(
        this.options.settingsPath,
        SETTINGS_LABEL,
        (file) => {
          backupOnce(this.options.settingsPath, file.text)
          return takeOverSettings(file.json, origin, token)
        },
        (json) => whereSettingsPoint(json, origin).pointsTo === 'proxy' && tokenOf(json) === token
      )
    } catch (error) {
      throw new Error(`${SETTINGS_LABEL} 未能改为经过中转（${reason(error)}）`)
    }
    try {
      await this.fixMcps(token)
      return null
    } catch (error) {
      return `模型请求已经过中转，但 MCP 仍直连智谱（${reason(error)}）`
    }
  }

  /** 把归插件管的 MCP 改成走中转。返回动了哪几个。文件读不了、写不成时抛错。 */
  private async fixMcps(token: string): Promise<string[]> {
    const origin = this.proxyOrigin()
    const changed: string[] = []
    await this.rewrite(
      this.options.claudeJsonPath,
      CLAUDE_LABEL,
      (file) => {
        backupOnce(this.options.claudeJsonPath, file.text)
        const result = takeOverMcps(file.json, origin, token)
        changed.length = 0
        changed.push(...result.changed)
        return result.json
      },
      (json) => strayMcps(json, origin, token).length === 0
    )
    return changed
  }

  /** 暂停时把归插件管的 MCP 写回直连，认证换成那个号的 key。 */
  private async writeMcpsDirect(apiKey: string): Promise<void> {
    const origin = this.proxyOrigin()
    const original = this.readBackup(this.options.claudeJsonPath)
    await this.rewrite(
      this.options.claudeJsonPath,
      CLAUDE_LABEL,
      (file) => writeDirectMcps(file.json, origin, apiKey, original?.json ?? null).json,
      (json) => mcpsAreDirect(json, origin, apiKey)
    )
  }

  /** 一个文件的备份。没有备份、备份读不出来、备份不是 JSON 时都是 null。 */
  private readBackup(path: string): TextFile | null {
    try {
      return readJsonFile(path + BACKUP_SUFFIX)
    } catch {
      return null
    }
  }

  /** 备份里的 settings.json：接管以前写的地址和 key。没有备份、备份读不出来、备份指向的不是智谱时，地址用智谱的标准地址，key 是空。 */
  private async originalSettings(): Promise<{ baseUrl: string; token: string }> {
    const standard = { baseUrl: ZHIPU_ORIGIN + CLAUDE_PATH, token: '' }
    const original = this.readBackup(this.options.settingsPath)
    if (!original) return standard
    const base = (original.json as { env?: { ANTHROPIC_BASE_URL?: unknown } } | null)?.env?.ANTHROPIC_BASE_URL
    if (typeof base !== 'string' || whereSettingsPoint(original.json, this.proxyOrigin()).pointsTo !== 'zhipu') return standard
    return { baseUrl: base.trim(), token: tokenOf(original.json) }
  }

  private rewrite(path: string, label: string, change: (file: TextFile) => unknown, verify: (json: unknown) => boolean): Promise<void> {
    return rewriteJsonFile(path, label, change, verify)
  }

  /**
   * 挂一条说明到面板上。新说明顶替旧的：上一次没做成的事这次做成了，红字就撤掉。
   * 没做成的事记进日志。loud 时再弹一条通知，同一种 10 分钟内只弹一次。
   */
  private announce(kind: string, tone: TakeoverNote['tone'], text: string, loud: boolean): void {
    this.view = { ...this.view, note: { tone, text } }
    if (tone === 'danger') this.options.log(text)
    if (!loud) return
    const now = Date.now()
    if (now - (this.noticedAt.get(`${kind}:${tone}`) ?? 0) < NOTICE_COOLDOWN_MS) return
    if (this.noticedAt.size > 20) this.noticedAt.clear()
    this.noticedAt.set(`${kind}:${tone}`, now)
    this.options.notify(text)
  }
}
