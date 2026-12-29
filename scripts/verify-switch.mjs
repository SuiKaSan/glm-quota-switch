// 验证“同一个会话中途换号”：两个号的 key 交替着发同一段对话，看智谱认不认上一个号留下的带签名的思考块。
// 直接调智谱，不经过中转，因为中转现在只会用当前号。另一个号从 CC Switch 的数据库里只读出来，挑剩得最多的那个。
// 会花两个号的额度，当前号 3 个小请求，另一个号 2 个。不改任何配置文件，不打印任何密钥，也不打印账号名。
//
//   node --no-warnings scripts/verify-switch.mjs            跑一遍
//   node --no-warnings scripts/verify-switch.mjs --quota    只查每个号的额度，不发请求
import { quotaOf, rawQuota, readAccounts, sleep } from './accounts.mjs'

// 配置里写的是 glm-5.4[1m]。[1m] 是 Claude Code 自己的标记，智谱只认去掉它的名字。
const MODEL = 'glm-5.4'
const UPSTREAM = 'https://open.bigmodel.cn/api/anthropic/v1/messages'
const accounts = readAccounts()
const nameOf = (index) => (accounts[index].isCurrent ? '当前号' : `第 ${index + 1} 个号`)

async function showQuota() {
  for (const [index, account] of accounts.entries()) {
    try {
      const q = await quotaOf(account)
      console.log(
        `${nameOf(index)}：5 小时已用 ${q.five}（剩 ${Math.round(q.fiveLeft * 100)}%），周已用 ${q.week}（剩 ${Math.round(q.weekLeft * 100)}%）`
      )
    } catch (error) {
      console.log(`${nameOf(index)}查额度失败：${error.message.split('\n')[0]}`)
    }
  }
}

if (process.argv[2] === '--quota') {
  await showQuota()
  process.exit(0)
}

const currentIndex = accounts.findIndex((account) => account.isCurrent)
if (currentIndex < 0) throw new Error('settings.json 里的 key 不在 CC Switch 的供应商里，查不到组织 ID 和项目 ID')
const current = accounts[currentIndex]
const others = []
for (const account of accounts.filter((account) => !account.isCurrent)) {
  try {
    others.push({ ...account, quota: await quotaOf(account) })
  } catch (error) {
    console.log(`有一个号查额度失败：${error.message.split('\n')[0]}`)
  }
}
if (others.length === 0) throw new Error('没有别的号可用')
const otherIndex = accounts.indexOf(others.sort((a, b) => Math.min(b.quota.fiveLeft, b.quota.weekLeft) - Math.min(a.quota.fiveLeft, a.quota.weekLeft))[0])
const other = accounts[otherIndex]
const label = { [current.key]: '当前号', [other.key]: '另一个号' }
const claudeCodeHeaders = { 'user-agent': 'claude-cli/2.1.358 (external, cli)', 'x-app': 'cli', 'anthropic-beta': 'claude-code-20250219' }

async function ask(account, body) {
  const started = performance.now()
  const res = await fetch(UPSTREAM, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${account.key}`,
      'content-type': 'application/json',
      'anthropic-version': '2023-06-01',
      ...claudeCodeHeaders
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120000)
  })
  const text = await res.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = { raw: text.slice(0, 300) }
  }
  return { res, json, ms: Math.round(performance.now() - started) }
}

function summarize(json) {
  const content = json.content ?? []
  const thinking = content.find((block) => block.type === 'thinking')
  return {
    blocks: content.map((block) => block.type),
    text: (content.find((block) => block.type === 'text')?.text ?? '').slice(0, 40),
    thinkingChars: thinking?.thinking.length ?? 0,
    signatureChars: thinking?.signature?.length ?? 0,
    toolInput: JSON.stringify(content.find((block) => block.type === 'tool_use')?.input ?? null),
    stop_reason: json.stop_reason,
    usage: `${json.usage?.input_tokens} 进 ${json.usage?.output_tokens} 出`
  }
}

/** 把历史里带签名的思考块去掉，其余不动。 */
function withoutThinking(messages) {
  return messages.map((message) =>
    message.role === 'assistant' ? { ...message, content: message.content.filter((block) => block.type !== 'thinking') } : message
  )
}

const tool = {
  name: 'get_weather',
  description: '查询指定城市的天气',
  input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] }
}
const steps = [
  { who: current, user: '9.11 和 9.9 哪个大？只回答那个数。' },
  { who: other, user: '17 乘 23 等于多少？只回答得数。' },
  { who: current, user: '中国的首都是哪里？只回答城市名。' },
  { who: other, user: '帮我查一下杭州的天气', tools: true },
  { who: current, toolResult: '杭州：晴，12 摄氏度' }
]

console.log(`用${nameOf(currentIndex)}和${nameOf(otherIndex)}轮流发 5 个请求\n`)
console.log('=== 发之前的额度')
await showQuota()

const messages = []
console.log('\n=== 轮流发')
for (const [index, step] of steps.entries()) {
  let body
  if (step.toolResult) {
    const toolUse = messages[messages.length - 1].content.find((block) => block.type === 'tool_use')
    if (!toolUse) {
      console.log(`\n第 ${index + 1} 步跳过：上一步模型没有调工具`)
      break
    }
    body = { model: MODEL, max_tokens: 1024, tools: [tool], messages }
    body.messages.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: toolUse.id, content: step.toolResult }] })
  } else {
    messages.push({ role: 'user', content: step.user })
    body = { model: MODEL, max_tokens: 1024, tools: step.tools ? [tool] : undefined, messages }
  }
  console.log(`\n第 ${index + 1} 步，用${label[step.who.key]}${index === 0 ? '' : '，历史里带着前面几个号留下的思考块'}`)
  let answer = await ask(step.who, body)
  console.log(`  HTTP ${answer.res.status}，${answer.ms}ms`)
  if (answer.res.status !== 200) {
    console.log('  返回体：', JSON.stringify(answer.json).slice(0, 400))
    // 带签名的不认，就去掉思考块再试一次，看去掉行不行。
    body.messages = withoutThinking(body.messages)
    answer = await ask(step.who, body)
    console.log(`  去掉历史里的思考块重发：HTTP ${answer.res.status}，${answer.ms}ms`)
    if (answer.res.status !== 200) {
      console.log('  返回体：', JSON.stringify(answer.json).slice(0, 400))
      break
    }
  }
  console.log('  ', JSON.stringify(summarize(answer.json)))
  messages.push({ role: 'assistant', content: answer.json.content })
}

// 小请求的花费不到 1 积分，整数读数看不出来。这里只看那个没用过的号的 5 小时窗口有没有因为它发的请求而启动。
await sleep(20000)
console.log('\n=== 发之后')
await showQuota()
const raw = await rawQuota(other)
const five = raw.data.limits.find((limit) => limit.unit === 3)
console.log(`另一个号的 5 小时窗口：${five.nextResetTime ? `已经启动，${new Date(five.nextResetTime).toLocaleString('zh-CN', { hour12: false })} 重置` : '还没启动'}`)
