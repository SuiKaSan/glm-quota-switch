// 面板：接管状态、账号列表（按使用顺序排）、添加和编辑账号、设置、中转最近的请求、切换记录。
// 界面上的文字一律用书面语，不写口语。
import {
  atom,
  Badge,
  Box,
  Button,
  Callout,
  EmptyState,
  Heading,
  IconButton,
  Input,
  Progress,
  Row,
  Separator,
  Stack,
  Text,
  env,
  plugin,
  read,
  set,
  update,
  type OrcaNode,
  type PanelContext,
  type PluginRequestArgs,
  type PluginRequestOutput,
  type PluginRequests,
  type ReadonlyAtom,
  type Tone
} from 'orca'
import { clock as clockAt, exactTimes, expiresSoon, expiryText, shortDuration, TIER_NAME } from './cardtime'
import type { AccountInput, AccountView, Failure, ProxyLogEntry, QuotaBand, ResetCard, State, SwitchEvent } from './protocol'

/**
 * 测试时换掉的四样：Orca 界面的语言、“现在”是几点、时钟隔多久走一次、成功类的提示挂多久。
 * 卡片上的倒计时按“现在”算，时钟一走就重画，不跟轮询间隔走。
 */
export const panelOptions = {
  locale: (): string => env.locale,
  now: (): number => Date.now(),
  tickMs: 15_000,
  noticeMs: 10_000
}

/** 后台程序的最新状态，问到之前是 null。 */
const state = atom<State | null>(null)
/** 提示条上现在挂着的一句话：做成了什么，或者出了什么错。 */
const notice = atom<{ text: string; tone: Tone } | null>(null)
/** 成功类的提示自己消失用的计时器。换了新的提示、面板关掉时清掉。 */
let noticeTimer: ReturnType<typeof setTimeout> | undefined

/**
 * 在提示条上挂一句话。成功类的挂满 panelOptions.noticeMs 毫秒自己消失，人看一眼就够了；
 * 出错和“说不准”的留到下一次操作。这中间要是换了别的话，旧的计时器不会把新的清掉。
 */
function show(entry: { text: string; tone: Tone }): void {
  if (noticeTimer !== undefined) clearTimeout(noticeTimer)
  set(notice, entry)
  if (entry.tone !== 'success') return
  noticeTimer = setTimeout(() => {
    noticeTimer = undefined
    if (read(notice) === entry) set(notice, null)
  }, panelOptions.noticeMs)
}
const busy = atom(false)
/** 正在填的账号表单。没有表单时是 null。 */
const form = atom<(AccountInput & { id?: string }) | null>(null)
/** 等着确认删除的账号 id。 */
const removing = atom<string | null>(null)
/** 等着确认“使用”的那张重置卡：哪个账号的、列表里的哪一张。没有要确认的是 null。 */
const using = atom<{ id: string; recordId: string | number } | null>(null)
/** 设置的草稿，还是输入框里的文字。null 表示跟着后台程序的设置走。 */
const draft = atom<{ thresholdPercent: string; pollSeconds: string } | null>(null)
/** 时钟走了几下。面板渲染时读一下它，时钟一走整块面板就重画，卡片上的倒计时跟着变。 */
const tick = atom(0)
/** 面板现在有没有人看。setup 里记下来，渲染时读一下：面板重新露出来时马上重画，倒计时不会停在旧的数上。 */
let visibility: ReadonlyAtom<boolean> | null = null

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 问后台程序一件事。它回答“没做成”时，把写的原因当错抛出来，提示条上显示原话。
 * 后台程序抛出来的错到了面板只剩一句笼统的话，所以原因要放在回答里带过来。
 */
async function ask<K extends keyof PluginRequests>(
  name: K,
  ...args: PluginRequestArgs<K>
): Promise<Exclude<PluginRequestOutput<K>, Failure>> {
  const reply = await plugin.request(name, ...args)
  const bad = reply as Partial<Failure>
  if (bad.ok === false) throw new Error(bad.error ?? '后台程序没说原因')
  return reply as Exclude<PluginRequestOutput<K>, Failure>
}

async function refresh(): Promise<void> {
  try {
    const latest = await plugin.request('state.get')
    set(state, latest)
    if (read(draft) === null) set(draft, { thresholdPercent: String(latest.settings.thresholdPercent), pollSeconds: String(latest.settings.pollSeconds) })
  } catch (error) {
    show({ text:`无法获取后台程序状态：${describe(error)}`, tone: 'danger' })
  }
}

/** 做一件要等后台程序的事：做完或者出了错都重新拉一次状态。 */
async function act(work: () => Promise<void>): Promise<void> {
  set(busy, true)
  try {
    await work()
  } catch (error) {
    show({ text:describe(error), tone: 'danger' })
  } finally {
    set(busy, false)
    await refresh()
  }
}

function startAdd(): void {
  const accounts = read(state)?.accounts ?? []
  // 几个号在同一个团队下，组织 ID 和项目 ID 默认沿用最后一个号的。
  const last = accounts[accounts.length - 1]
  set(notice, null)
  set(removing, null)
  set(using, null)
  set(form, { name: '', key: '', orgId: last?.orgId ?? '', projectId: last?.projectId ?? '' })
}

function startEdit(account: AccountView): void {
  set(notice, null)
  set(removing, null)
  set(using, null)
  set(form, { id: account.id, name: account.name, key: '', orgId: account.orgId, projectId: account.projectId })
}

function patchForm(patch: Partial<AccountInput>): void {
  const current = read(form)
  if (current) set(form, { ...current, ...patch })
}

/** 表单里还缺什么。新增时 key 必填；改的时候不填就是不改。 */
function missingFields(current: AccountInput & { id?: string }): string[] {
  const missing: string[] = []
  if (!current.name.trim()) missing.push('显示名')
  if (!current.id && !current.key?.trim()) missing.push('API Key')
  if (!current.orgId.trim()) missing.push('团队组织 ID')
  if (!current.projectId.trim()) missing.push('团队项目 ID')
  return missing
}

async function saveForm(): Promise<void> {
  const current = read(form)
  if (!current) return
  const key = current.key?.trim() ?? ''
  await act(async () => {
    // 没填的字段不要带。undefined 不是合法的 JSON，带上它 Orca 会把整个请求判成无效。
    await ask('accounts.save', {
      ...(current.id ? { id: current.id } : {}),
      name: current.name.trim(),
      ...(key ? { key } : {}),
      orgId: current.orgId.trim(),
      projectId: current.projectId.trim()
    })
    set(form, null)
    show({ text:current.id ? '已修改' : '已添加', tone: 'success' })
  })
}

async function removeAccount(id: string): Promise<void> {
  set(removing, null)
  await act(async () => {
    await ask('accounts.remove', { id })
    show({ text:'已删除', tone: 'success' })
  })
}

/** 手动切换：接下来用这个账号。未接管时，设定的只是“接管以后先用哪个账号”。 */
async function useAccount(account: AccountView): Promise<void> {
  const active = read(state)?.takeover.active ?? false
  await act(async () => {
    await ask('accounts.use', { id: account.id })
    show({
      text: active
        ? `已切换至 ${account.name}，后续请求将使用该账号。`
        : `已将 ${account.name} 设为接管后的首选账号。当前未接管，使用中的账号不变。`,
      tone: 'success'
    })
  })
}

async function importAccounts(): Promise<void> {
  await act(async () => {
    const result = await ask('accounts.import')
    if (result.added === 0 && result.skipped === 0 && result.failed === 0) {
      show({ text:'未在 CC Switch 中找到智谱账号，可点击“添加账号”手动添加。', tone: 'warning' })
      return
    }
    // 只说发生过的事，没发生的不提。
    const parts: string[] = []
    if (result.added > 0) parts.push(`已导入 ${result.added} 个账号`)
    if (result.skipped > 0) parts.push(`${result.skipped} 个已存在，已跳过`)
    if (result.failed > 0) parts.push(`${result.failed} 个因 CC Switch 中未填写团队组织 ID 和项目 ID，未导入`)
    if (result.renamed > 0) parts.push(`${result.renamed} 个已更新为 CC Switch 中的名称`)
    show({ text:`${parts.join('；')}。`, tone: result.added > 0 || result.renamed > 0 ? 'success' : 'warning' })
  })
}

async function refreshQuota(): Promise<void> {
  // 智谱慢的时候一次查询要等十几秒，把等待的时间放宽。
  await act(async () => {
    await ask('quota.refresh', undefined, { timeoutMs: 25000 })
  })
}

/** 点了某张重置卡右边的“使用”：先问一句，这一行换成问话和两个按钮。 */
function askUse(account: AccountView, card: ResetCard): void {
  if (card.recordId === null) return
  set(notice, null)
  set(removing, null)
  set(using, { id: account.id, recordId: card.recordId })
}

/**
 * 请求根本没送到后台程序的几种回答：没有权限，或者后台程序里没有这个请求。Orca 的出错码没有列全，
 * 认得的有 not_permitted、capability_denied、unknown_method、timeout 四个。只有前三个能肯定卡没用过，写成“使用失败”。
 */
const NOT_SENT = new Set(['not_permitted', 'capability_denied', 'unknown_method'])
/** 等不到后台程序的回答：等得太久，或者回答没送回来（比如后台程序做到一半停了）。后台程序那边可能已经把卡用掉了，所以不写成“使用失败”。 */
const NO_ANSWER = '未能确认这张卡是否已使用：没有收到后台程序的回答。请稍后查看额度和重置卡列表。'

/**
 * 把用卡的请求发给后台程序。后台程序调用前要重新查一遍卡片和额度，用完还要等智谱记账再重查：
 * 每一步最多等 15 秒，一次用卡最坏 62 秒左右（列表、额度、用卡各 15 秒，等 2 秒，重查时额度和卡片同时问，再 15 秒）。
 * Orca 规定面板最多等 120 秒（写大了它不认，请求发不出去），就用这个上限。
 */
const requestUse = (id: string, recordId: string | number) => plugin.request('cards.use', { id, recordId }, { timeoutMs: 120000 })

/** 确认以后真去用这张卡。成了、没成、说不准，各给一句话。后台程序用完会重查额度和卡片，这里照例再拉一次状态。 */
async function spendCard(account: AccountView, card: ResetCard): Promise<void> {
  // 只认还在等确认的那一张。确认行收回去以后再来的点击（比如连点了两下）不会再发一次请求。
  const pending = read(using)
  if (!pending || pending.id !== account.id || pending.recordId !== card.recordId) return
  set(using, null)
  const name = `${TIER_NAME[card.tier]}重置卡`
  await act(async () => {
    let reply: Awaited<ReturnType<typeof requestUse>>
    try {
      // 不用 ask()：它会把所有没做成的回答都变成一句报错，认不出“说不准”那一种。
      reply = await requestUse(account.id, pending.recordId)
    } catch (error) {
      // 认不出“请求没送到”的一律按说不准处理：宁可让人多看一眼列表，也不把已经用掉的卡说成“使用失败”。
      const code = (error as { code?: unknown }).code
      if (typeof code === 'string' && NOT_SENT.has(code)) show({ text:`使用失败：${describe(error)}`, tone: 'danger' })
      else show({ text:NO_ANSWER, tone: 'warning' })
      return
    }
    if (reply.ok !== false) {
      // “5 小时”是数字开头，前面留一个空格；“每周”前面不留。
      show({ text:`已使用${/^[0-9]/.test(name) ? ' ' : ''}${name}。`, tone: 'success' })
    } else if ('uncertain' in reply && reply.uncertain === true) {
      // 连不上、超时，这一张用没用掉说不准。后台程序已经写好一句完整的话，原样显示，不写成“使用失败”。
      show({ text:reply.error, tone: 'warning' })
    } else {
      show({ text:`使用失败：${reply.error}`, tone: 'danger' })
    }
  })
}

async function saveSettings(): Promise<void> {
  const current = read(draft)
  if (!current) return
  const thresholdPercent = Number(current.thresholdPercent)
  const pollSeconds = Number(current.pollSeconds)
  if (!Number.isInteger(thresholdPercent) || thresholdPercent < 1 || thresholdPercent > 50) {
    show({ text:'阈值须为 1 至 50 之间的整数。', tone: 'danger' })
    return
  }
  if (!Number.isInteger(pollSeconds) || pollSeconds < 10 || pollSeconds > 3600) {
    show({ text:'轮询间隔须为 10 至 3600 之间的整数（秒）。', tone: 'danger' })
    return
  }
  set(notice, null)
  await act(async () => {
    await ask('settings.save', { thresholdPercent, pollSeconds })
    set(draft, null)
    show({ text:'设置已保存', tone: 'success' })
  })
}

/** 等着确认的那一下：接管，还是暂停接管。 */
const confirming = atom<'start' | 'pause' | null>(null)

async function takeOver(): Promise<void> {
  set(confirming, null)
  await act(async () => {
    const result = await ask('takeover.start')
    show({
      text: result.note?.tone === 'danger' ? `接管完成，有一项未生效：${result.note.text}` : '接管完成。MCP 需在新开的 Claude Code 会话中才会经过插件。',
      tone: 'success'
    })
  })
}

async function pauseTakeover(): Promise<void> {
  const before = read(state)?.takeover.pointsTo
  set(confirming, null)
  await act(async () => {
    const result = await ask('takeover.pause')
    if (result.note?.tone === 'danger') show({ text:`已暂停接管，有一项未写回：${result.note.text}`, tone: 'warning' })
    else show({ text:before === 'other' ? '已暂停接管。配置原指向其他服务商，插件未做改动。' : '已暂停接管，两个配置文件已恢复为直连。', tone: 'success' })
  })
}

/** 面板第一次渲染之前跑一次。返回的函数在面板关掉或重载时调。 */
export function setup(ctx: PanelContext): (() => void) | undefined {
  ctx.subscriptions.push(
    plugin.on('state.changed', () => {
      void refresh()
    })
  )
  visibility = ctx.visible
  void refresh()
  // 卡片上的倒计时自己走，不跟轮询间隔走。只是本地重画，不问后台程序；面板没人看时不画，关掉或者重载时停掉。
  const timer = setInterval(() => {
    if (read(ctx.visible)) update(tick, (count) => count + 1)
  }, panelOptions.tickMs)
  const stop = (): void => {
    clearInterval(timer)
    if (noticeTimer !== undefined) clearTimeout(noticeTimer)
    noticeTimer = undefined
  }
  ctx.signal.addEventListener('abort', stop)
  return stop
}

function clock(at: number): string {
  return clockAt(at, panelOptions.now())
}

const chinese = (): boolean => panelOptions.locale().toLowerCase().startsWith('zh')

/** 重置时刻写倒计时（“4h 30m 后重置”）。Orca 界面的语言不是中文时换成“resets in …”。 */
function resetText(resetsAt: number | null): string {
  if (resetsAt === null) return '尚未开始计时'
  const left = resetsAt - panelOptions.now()
  // 重置时刻已经过了、新一轮的读数还没查回来。
  if (left <= 0) return '等待刷新'
  return chinese() ? `${shortDuration(left)} 后重置` : `resets in ${shortDuration(left)}`
}

/**
 * 一档额度，占两行：上面是档名、剩余百分比、重置时刻，下面是占满一行的进度条。
 * 两档的进度条一样长。百分比按剩余量上色，线和状态栏一样。
 * 三段文字都不许被挤窄：字号一大，“5 小时”这样的词就会被折成两行。
 */
function bandBlock(label: string, band: QuotaBand | null, threshold: number): OrcaNode {
  if (!band) {
    return (
      <Row gap="sm">
        <Text muted size="xs">
          {label}
        </Text>
        <Text muted size="xs">
          无此档位
        </Text>
      </Row>
    )
  }
  const left = Math.round(band.left * 100)
  const tone: Tone = band.left < threshold ? 'danger' : band.left < threshold * 2 ? 'warning' : 'success'
  return (
    <Box direction="column" gap="xs">
      <Row gap="sm" align="center">
        <Box shrink={false}>
          <Text muted size="xs">
            {label}
          </Text>
        </Box>
        <Box shrink={false}>
          <Text size="md" weight="semibold" tone={tone}>
            {`${left}%`}
          </Text>
        </Box>
        <Box grow />
        <Box shrink={false}>
          <Text muted size="xs">
            {resetText(band.resetsAt)}
          </Text>
        </Box>
      </Row>
      <Progress label={`${label}额度剩余比例`} labelHidden value={left} />
    </Box>
  )
}

/**
 * 进度条下面的提示行，有内容才出现，只用得上 Orca 提示行的标题那一行。
 * 不可用的原因排最前，其次是没查到额度的原因；使用中的账号估得出还能用多久时，写一行预计用完的时间。
 */
function noteLine(account: AccountView): OrcaNode | null {
  const quota = account.quota
  if (account.skipped) {
    const low = account.skipped.kind === 'low'
    const until = account.skipped.until === null ? '' : `，暂停使用至 ${clock(account.skipped.until)}`
    return <Callout tone={low ? 'warning' : 'danger'} icon={low ? 'warning' : 'error'} title={`${account.skipped.detail}${until}`} />
  }
  if (!account.hasKey) return <Callout tone="warning" icon="warning" title="未配置 API Key，无法查询额度" />
  if (quota && !quota.ok) return <Callout tone="danger" icon="error" title={`额度查询失败：${quota.error ?? '原因未知'}`} />
  if (!quota) {
    return (
      <Text muted size="xs">
        尚未查询额度
      </Text>
    )
  }
  // 只给使用中的账号估还能用多久，估不出就不写。
  if (account.inUse && quota.minutesLeft !== null) {
    return <Callout tone="neutral" icon="info" title={`按近期用量估算，约 ${shortDuration(quota.minutesLeft * 60_000)} 后用完`} />
  }
  return null
}

/** 卡片右上角：使用中的账号挂实心的“使用中”，其余能用的账号是切换按钮，不可用的账号空着。 */
function headerTail(account: AccountView, busyNow: boolean, takenOver: boolean): OrcaNode | null {
  if (account.inUse) return <Badge tone="accent">使用中</Badge>
  if (!account.hasKey || account.skipped) return null
  return (
    <Button size="xs" disabled={busyNow} onPress={() => useAccount(account)}>
      {takenOver ? '切换到该账号' : '设为接管后首选'}
    </Button>
  )
}

/** 卡片上列出来的重置卡。没有 API Key 的号、或者这一次没查到时不列：说不准那一张还在不在，列出来就带着“使用”按钮。 */
function listedCards(account: AccountView): ResetCard[] {
  const quota = account.quota
  if (!account.hasKey || !quota || quota.cardsError) return []
  return quota.cards ?? []
}

/** 重置卡的标题行：左边是“重置卡”和它的情况，右边是 ⓘ、编辑、删除。额度和重置卡都没查过时左边什么都不写。 */
function resetTitleRow(account: AccountView, busyNow: boolean): OrcaNode {
  const quota = account.quota
  const cards = listedCards(account)
  // ⓘ 里写卡片上每个时间的具体时刻：两档只在额度读得到时写（读不到时留着的是旧读数），卡只写列出来的那些。
  const tip = account.hasKey && quota ? exactTimes({ ...quota, fiveHour: quota.ok ? quota.fiveHour : null, week: quota.ok ? quota.week : null, cards }, panelOptions.now()) : null
  let lead: OrcaNode = null
  if (account.hasKey && quota?.cardsError) {
    lead = [
      <Text key="label" size="xs" muted>
        重置卡
      </Text>,
      <Text key="state" size="xs" tone="danger">
        {`查询失败：${quota.cardsError}`}
      </Text>
    ]
  } else if (cards.length > 0) {
    lead = <Text size="xs" muted>重置卡</Text>
  } else if (account.hasKey && quota?.ok && quota.cards === null) {
    lead = [
      <Text key="label" size="xs" muted>
        重置卡
      </Text>,
      <Text key="state" size="xs" muted>
        待查询
      </Text>
    ]
  } else if (account.hasKey && quota?.cards && quota.cards.length === 0) {
    lead = [
      <Text key="label" size="xs" muted>
        重置卡
      </Text>,
      <Text key="state" size="xs" muted>
        无可用卡
      </Text>
    ]
  }
  return (
    <Row gap="sm" align="center">
      {lead}
      <Box grow />
      {tip ? <IconButton size="xs" icon="info" label="查看具体时间" tooltip={tip} /> : null}
      <IconButton size="xs" icon="edit" label="编辑" disabled={busyNow} onPress={() => startEdit(account)} />
      <IconButton size="xs" icon="delete" label="删除" disabled={busyNow} onPress={() => askRemove(account)} />
    </Row>
  )
}

function askRemove(account: AccountView): void {
  set(using, null)
  set(removing, account.id)
}

/**
 * 这张卡的“使用”能不能点。能点是 null；不能点时返回写在按钮上的那几个字。
 * 照智谱官网的做法：这一档一点额度都没用过就不用重置。用没取整的剩余比例比，取整后显示 100% 的其实可能已经用了一点。
 */
function useGate(account: AccountView, card: ResetCard): string | null {
  const quota = account.quota
  if (card.recordId === null) return '不可用'
  if (!account.hasKey || !quota?.ok) return '尚未查询额度'
  const band = quota[card.tier]
  if (!band) return '无此档位'
  // 重置时刻已经过了、新一轮读数还没到。这时看到的已用量是旧的，先不让点；后台程序调用前也会再查一遍额度。
  if (band.resetsAt !== null && band.resetsAt <= panelOptions.now()) return '等待刷新'
  // 两个条件都看：总量是 0 时剩余比例算出来也是 0，可其实一点没用过。
  return band.used > 0 && band.left < 1 ? null : '无需重置'
}

/**
 * 一张重置卡一行：“每周 · 2d 5h 后到期”，右边是“使用”。24 小时内到期的写成黄色。
 * 不能用的卡，按钮是灰的，字换成不能用的原因（灰的按钮不响应鼠标，悬停提示出不来）。
 * 这张卡正等着确认时，这一行换成问话和两个按钮。
 */
function cardRow(account: AccountView, card: ResetCard, index: number, busyNow: boolean): OrcaNode {
  const pending = read(using)
  if (pending?.id === account.id && pending.recordId === card.recordId) return useConfirmRow(account, card, busyNow)
  const now = panelOptions.now()
  const gate = useGate(account, card)
  return (
    <Row key={`${card.tier}-${String(card.recordId ?? index)}`} gap="sm" align="center">
      <Text size="xs">{TIER_NAME[card.tier]}</Text>
      <Text size="xs" muted>
        ·
      </Text>
      <Box shrink={false}>
        <Text size="xs" {...(expiresSoon(card, now) ? { tone: 'warning' as const } : { muted: true })}>
          {expiryText(card, now)}
        </Text>
      </Box>
      <Box grow />
      <Button size="xs" disabled={busyNow || gate !== null} onPress={() => askUse(account, card)}>
        {gate ?? '使用'}
      </Button>
    </Row>
  )
}

/** 等着确认的那一行：问一句，再点“使用”才真去用。用了周卡，5 小时额度会一起回满，所以多写半句。 */
function useConfirmRow(account: AccountView, card: ResetCard, busyNow: boolean): OrcaNode {
  return (
    <Row gap="xs" align="center" wrap>
      <Text size="xs">{card.tier === 'week' ? '确定使用每周重置卡？5 小时额度会一并重置。' : '确定使用 5 小时重置卡？'}</Text>
      <Button size="xs" disabled={busyNow} onPress={() => spendCard(account, card)}>
        使用
      </Button>
      <Button size="xs" variant="ghost" disabled={busyNow} onPress={() => set(using, null)}>
        取消
      </Button>
    </Row>
  )
}

function confirmRow(account: AccountView, busyNow: boolean): OrcaNode {
  return (
    <Row gap="xs" align="center">
      <Text size="xs">确定删除该账号？</Text>
      <Button size="xs" tone="danger" disabled={busyNow} onPress={() => removeAccount(account.id)}>
        删除
      </Button>
      <Button size="xs" variant="ghost" onPress={() => set(removing, null)}>
        取消
      </Button>
    </Row>
  )
}

/**
 * 卡片底下那一块：重置卡有一张列一行，每行右边是“使用”，标题行右边是图标按钮。
 * 查询失败时只写原因，不列上一次查到的卡（可能已经用掉了）。
 */
function resetBlock(account: AccountView, busyNow: boolean): OrcaNode {
  if (read(removing) === account.id) return confirmRow(account, busyNow)
  const title = resetTitleRow(account, busyNow)
  const cards = listedCards(account)
  if (cards.length === 0) return title
  return (
    <Box direction="column" gap="xs">
      {title}
      {cards.map((card, index) => cardRow(account, card, index, busyNow))}
    </Box>
  )
}

const SWITCH_NAME = { rate: '限速', quota: '额度用完', fault: '异常' } as const

/**
 * 一个账号的卡片，从上到下：头部、两档额度、提示行、分隔线、重置卡。
 * 使用中的账号整块用主题色描边和铺底，一眼能找到。顺位不写，卡片按使用顺序排。
 */
function accountCard(account: AccountView, threshold: number, takenOver: boolean): OrcaNode {
  const quota = account.quota
  const busyNow = read(busy)
  // 有 key、额度也查到了，才画两档额度。
  const readable = account.hasKey && quota?.ok === true
  return (
    <Box
      key={account.id}
      direction="column"
      gap="sm"
      padding="md"
      radius="md"
      border={account.inUse ? 'accent' : true}
      background={account.inUse ? 'accent' : 'card'}
    >
      <Row justify="between" gap="sm">
        <Text weight="semibold" truncate>
          {account.name}
        </Text>
        {headerTail(account, busyNow, takenOver)}
      </Row>
      {readable && quota ? (
        <Box direction="column" gap="sm">
          {bandBlock('5 小时', quota.fiveHour, threshold)}
          {bandBlock('每周', quota.week, threshold)}
        </Box>
      ) : null}
      {noteLine(account)}
      <Separator />
      {resetBlock(account, busyNow)}
    </Box>
  )
}

function accountForm(): OrcaNode {
  const current = read(form)
  if (!current) return null
  const missing = missingFields(current)
  return (
    <Stack gap="sm">
      <Heading level={3}>{current.id ? '编辑账号' : '添加账号'}</Heading>
      <Input label="显示名" value={current.name} placeholder="将显示在面板和状态栏中" onChange={(value) => patchForm({ name: value })} />
      <Input
        label="API Key"
        type="password"
        value={current.key}
        placeholder={current.id ? '留空表示不修改' : '智谱的 API Key'}
        onChange={(value) => patchForm({ key: value })}
      />
      <Input label="团队组织 ID" value={current.orgId} onChange={(value) => patchForm({ orgId: value })} />
      <Input label="团队项目 ID" value={current.projectId} onChange={(value) => patchForm({ projectId: value })} />
      <Text muted size="xs">
        两个 ID 可在智谱团队管理后台用量页的网址中找到。API Key 保存在插件的加密存储中，保存后不再显示。
      </Text>
      <Row gap="xs" align="center" wrap>
        <Button size="sm" disabled={read(busy) || missing.length > 0} onPress={saveForm}>
          保存
        </Button>
        <Button size="sm" variant="ghost" onPress={() => set(form, null)}>
          取消
        </Button>
        {missing.length > 0 ? (
          <Text tone="warning" size="xs">
            {`待填写：${missing.join('、')}`}
          </Text>
        ) : null}
      </Row>
    </Stack>
  )
}

function settingsBody(): OrcaNode {
  const current = read(draft)
  if (!current) return null
  return (
    <Stack gap="sm">
      <Input label="阈值（%）" value={current.thresholdPercent} onChange={(value) => set(draft, { ...current, thresholdPercent: value })} />
      <Text muted size="xs">
        5 小时额度或周额度剩余低于该百分比时，跳过该账号。
      </Text>
      <Input label="轮询间隔（秒）" value={current.pollSeconds} onChange={(value) => set(draft, { ...current, pollSeconds: value })} />
      <Row gap="xs">
        <Button size="sm" disabled={read(busy)} onPress={saveSettings}>
          保存设置
        </Button>
      </Row>
    </Stack>
  )
}

function requestList(entries: readonly ProxyLogEntry[]): OrcaNode {
  if (entries.length === 0) {
    return (
      <Text muted size="xs">
        暂无经过中转的请求
      </Text>
    )
  }
  return (
    <Stack gap="xs">
      {entries
        .slice(-5)
        .reverse()
        .map((entry, index) => (
          <Stack key={`${entry.at}-${index}`} gap="xs">
            <Row justify="between" gap="sm">
              <Text size="xs" truncate>
                {`${clock(entry.at)} ${entry.method} ${entry.path}`}
              </Text>
              <Badge tone={entry.status >= 200 && entry.status < 400 ? 'success' : 'danger'}>
                {`${entry.status === 0 ? '无响应' : entry.status} ${entry.ms}ms`}
              </Badge>
            </Row>
            <Text muted size="xs">
              {entry.account === null ? '未使用任何账号' : `使用 ${entry.account}${entry.attempts > 1 ? `，切换 ${entry.attempts - 1} 次账号` : ''}`}
            </Text>
          </Stack>
        ))}
    </Stack>
  )
}

function switchList(events: readonly SwitchEvent[]): OrcaNode {
  if (events.length === 0) {
    return (
      <Text muted size="xs">
        暂无切换记录
      </Text>
    )
  }
  return (
    <Stack gap="xs">
      {events
        .slice(-8)
        .reverse()
        .map((event, index) => (
          <Stack key={`${event.at}-${index}`} gap="xs">
            <Row justify="between" gap="sm">
              <Text size="xs" weight="medium">
                {`${clock(event.at)} ${event.from} → ${event.to}`}
              </Text>
              <Badge tone={event.kind === 'quota' ? 'warning' : 'neutral'}>{SWITCH_NAME[event.kind]}</Badge>
            </Row>
            <Text muted size="xs" truncate>
              {`${event.reason} · ${event.path}`}
            </Text>
          </Stack>
        ))}
    </Stack>
  )
}

/** 插件读不了 settings.json 时，面板上的那一句。 */
const CANNOT_READ_SETTINGS = '插件无法读取 ~/.claude/settings.json，或无法识别其中的地址。'

/** 置顶的接管状态，和“接管”“暂停接管”的按钮。 */
function controlBlock(current: State): OrcaNode {
  const takeover = current.takeover
  const busyNow = read(busy)
  const next = current.accounts.find((account) => account.next)
  const managing = takeover.mode === 'on'
  let tone: Tone = 'warning'
  let title = takeover.mode === 'paused' ? '已暂停接管' : '未接管'
  let text: string
  if (managing && takeover.active) {
    tone = 'success'
    title = '已接管'
    // 哪个账号在用，卡片上有“使用中”。MCP 要新开会话才经过插件这件事只在刚接管那一下要紧，写在一次性的提示里。
    text = 'Claude Code 的模型请求和 MCP 均经过插件。'
  } else if (managing && takeover.pointsTo === 'zhipu') {
    tone = 'danger'
    title = '配置已恢复为直连'
    text = '插件将在数秒内自动重新接管。如需停止接管，请点击“暂停接管”。'
  } else if (managing && takeover.pointsTo === 'other') {
    tone = 'danger'
    title = 'Claude Code 已切换至其他服务商'
    text = `~/.claude/settings.json 当前指向 ${takeover.host}，插件不会修改该配置；切回智谱后将自动重新接管。`
  } else if (managing) {
    tone = 'danger'
    title = '配置未指向插件'
    text = CANNOT_READ_SETTINGS
  } else {
    const order = next
      ? `接管后，每个请求使用排在最前的额度充足账号，额度用完后自动切换至下一个，当前为 ${next.name}。`
      : '列表中没有已配置 API Key 的账号，添加后才能接管。'
    text =
      takeover.mode === 'paused' ? `配置当前为智谱直连，插件不会修改该配置。再次点击“接管”后，请求将重新经过插件。${order}` : `Claude Code 当前直连智谱，请求不经过插件。${order}`
  }
  return (
    <Stack gap="xs">
      <Callout tone={tone} title={title}>
        {text}
      </Callout>
      {takeover.strayMcps.length > 0 ? (
        <Text tone="danger" size="xs">
          {`以下 MCP 未经过插件：${takeover.strayMcps.join('、')}`}
        </Text>
      ) : null}
      {takeover.note ? <Callout tone={takeover.note.tone === 'danger' ? 'danger' : 'neutral'}>{takeover.note.text}</Callout> : null}
      {managing ? pauseButtons(current, busyNow) : startButtons(current, busyNow)}
    </Stack>
  )
}

/** 没接管时的按钮：点一下先问一句，确认了才去改配置文件。 */
function startButtons(current: State, busyNow: boolean): OrcaNode {
  const takeover = current.takeover
  const blocked = !current.proxy.listening
    ? current.proxy.error
      ? '中转未运行，请先排除故障后再接管。'
      : '中转启动中，启动完成后才能接管。'
    : takeover.pointsTo === 'other'
      ? `~/.claude/settings.json 当前指向 ${takeover.host}，请先将 Claude Code 切回智谱。`
      : takeover.pointsTo === 'unknown'
        ? CANNOT_READ_SETTINGS
        : ''
  // 列表里没有已配置 API Key 的账号时，接管了请求也没账号可用。原因写在上面的说明里，这里不重复。
  const canStart = blocked === '' && current.accounts.some((account) => account.hasKey)
  if (read(confirming) === 'start') {
    return (
      <Row gap="xs" align="center" wrap>
        <Text size="xs">即将把 ~/.claude/settings.json 和 ~/.claude.json 改为经过插件，修改前将在原文件旁各保留一份备份。是否确认？</Text>
        <Button size="sm" disabled={busyNow} onPress={takeOver}>
          确认接管
        </Button>
        <Button size="sm" variant="ghost" onPress={() => set(confirming, null)}>
          取消
        </Button>
      </Row>
    )
  }
  return (
    <Row gap="xs" align="center" wrap>
      <Button size="sm" disabled={busyNow || !canStart} onPress={() => set(confirming, 'start')}>
        接管
      </Button>
      {blocked ? (
        <Text tone="warning" size="xs">
          {blocked}
        </Text>
      ) : null}
    </Row>
  )
}

/** 接管中的按钮：暂停也要先问一句，它会把配置文件写回去。 */
function pauseButtons(current: State, busyNow: boolean): OrcaNode {
  const next = current.accounts.find((account) => account.next)
  if (read(confirming) === 'pause') {
    return (
      <Row gap="xs" align="center" wrap>
        <Text size="xs">{`暂停后两个文件将恢复为直连，API Key 使用${next ? ` ${next.name} 的` : '备份中原有的'}。是否确认？`}</Text>
        <Button size="sm" disabled={busyNow} onPress={pauseTakeover}>
          确认暂停
        </Button>
        <Button size="sm" variant="ghost" onPress={() => set(confirming, null)}>
          取消
        </Button>
      </Row>
    )
  }
  return (
    <Row gap="xs" align="center" wrap>
      <Button size="sm" variant="outline" disabled={busyNow} onPress={() => set(confirming, 'pause')}>
        暂停接管
      </Button>
    </Row>
  )
}

/** 右上角中转状态的小牌子：连接中、启动中、运行中、未运行。 */
function proxyBadge(current: State | null): OrcaNode {
  let text = '连接中'
  let tone: Tone = 'neutral'
  if (current) {
    if (current.proxy.listening) {
      text = '中转运行中'
      tone = 'success'
    } else if (current.proxy.error) {
      text = '中转未运行'
      tone = 'danger'
    } else {
      text = '中转启动中'
    }
  }
  return <Badge tone={tone}>{text}</Badge>
}

export default function Panel(): OrcaNode {
  // 读一下时钟和“有没有人看”：时钟一走，或者面板重新露出来，整块面板重画，卡片上的倒计时跟着变。
  read(tick)
  if (visibility) read(visibility)
  const current = read(state)
  const busyNow = read(busy)
  const message = read(notice)
  const accounts = current?.accounts ?? []
  const polling = current !== null && current.poll.startedAt !== null && (current.poll.finishedAt === null || current.poll.finishedAt < current.poll.startedAt)
  return (
    <Stack gap="md">
      <Row justify="between" gap="sm">
        <Heading level={2}>账号</Heading>
        {proxyBadge(current)}
      </Row>
      {current && !current.proxy.listening && current.proxy.error ? (
        <Callout tone="danger" title="中转未运行">
          {current.proxy.error}
        </Callout>
      ) : null}
      {current ? controlBlock(current) : null}
      {message ? <Callout tone={message.tone}>{message.text}</Callout> : null}
      {accounts.length === 0 ? <EmptyState title="暂无账号" description="可点击“添加账号”手动添加，或从 CC Switch 导入。" /> : null}
      {/* 后台程序给的是存储顺序，这里按 rank 排成使用顺序。 */}
      {[...accounts]
        .sort((left, right) => left.rank - right.rank)
        .map((account) => accountCard(account, (current?.settings.thresholdPercent ?? 10) / 100, current?.takeover.active ?? false))}
      <Row gap="xs" wrap>
        <Button size="sm" icon="add" disabled={busyNow} onPress={startAdd}>
          添加账号
        </Button>
        <Button size="sm" variant="outline" disabled={busyNow} onPress={importAccounts}>
          从 CC Switch 导入
        </Button>
        <Button size="sm" variant="ghost" icon="refresh" disabled={busyNow || polling} onPress={refreshQuota}>
          刷新额度
        </Button>
      </Row>
      {accountForm()}
      <Separator />
      <Heading level={2}>设置</Heading>
      {settingsBody()}
      <Separator />
      <Heading level={2}>最近的请求</Heading>
      {requestList(current?.log ?? [])}
      <Separator />
      <Heading level={2}>切换记录</Heading>
      {switchList(current?.switches ?? [])}
      <Text muted size="xs">
        {current === null ? '' : polling ? '正在查询额度' : current.poll.finishedAt === null ? '尚未查询额度' : `上次查询：${clock(current.poll.finishedAt)}`}
      </Text>
    </Stack>
  )
}
