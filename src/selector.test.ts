// 选号和出错以后怎么处置。纯逻辑。
import { assert, test } from 'orca/testing'
import type { QuotaSnapshot } from './protocol'
import { BACKOFF_MS, FAULTS_BEFORE_BACKOFF, Selector, classify, errorExcerpt, reasonText, type Outcome, type Contender } from './selector'

const MINUTE = 60 * 1000
const T0 = 1798470000000
const RATE: Outcome = { kind: 'rate', detail: 'HTTP 429 1302' }
const QUOTA: Outcome = { kind: 'quota', detail: 'HTTP 429 1308' }
const DOWN: Outcome = { kind: 'fault', detail: 'HTTP 503' }

/** 一个号。fiveHour、week 是两档各剩多少（0 到 1），不给读数就是还没查过。 */
function pick(id: string, fiveHour?: number, week = fiveHour ?? 1): Contender {
  const quota: QuotaSnapshot | null =
    fiveHour === undefined
      ? null
      : {
          at: T0,
          ok: true,
          error: null,
          cards: null,
          cardsError: null,
          fiveHour: { usage: 15000, used: Math.round(15000 * (1 - fiveHour)), left: fiveHour, resetsAt: T0 + 60 * MINUTE },
          week: { usage: 66000, used: Math.round(66000 * (1 - week)), left: week, resetsAt: T0 + 120 * MINUTE },
          failures: 0,
          minutesLeft: null
        }
  return { id, name: `号${id}`, key: `key-${id}`, quota }
}

/** 没查到的读数。 */
function unread(id: string): Contender {
  return { ...pick(id), quota: { at: T0, ok: false, error: '连接智谱超时', cards: null, cardsError: null, fiveHour: null, week: null, failures: 1, minutesLeft: null } }
}

const names = (accounts: Contender[]): string[] => accounts.map((account) => account.name)
const order = (selector: Selector, accounts: Contender[]): string[] => names(selector.order(accounts))

test('按状态码和错误码判断换不换号', async () => {
  const body = (code: string | number) => ({ type: 'error', error: { type: 'rate_limit_error', code, message: 'x' } })
  assert.deepEqual(classify(200, null), { kind: 'ok', detail: '' })
  assert.deepEqual(classify(429, body('1302')), { kind: 'rate', detail: 'HTTP 429 1302' })
  assert.deepEqual(classify(429, body('1308')), { kind: 'quota', detail: 'HTTP 429 1308' })
  // 没见过的 429 当限速；返回体读不懂也当限速。
  assert.equal(classify(429, body('1305')).kind, 'rate')
  assert.equal(classify(429, null).kind, 'rate')
  for (const status of [401, 403, 404, 408, 409, 451, 500, 502, 503, 504, 402]) assert.equal(classify(status, null).kind, 'fault', String(status))
  for (const status of [400, 405, 406, 413, 414, 415, 422, 501]) assert.deepEqual(classify(status, body('1211')), { kind: 'bad', detail: `HTTP ${status} 1211` })
  // 额度接口把错误码放在 code 里，是数字。
  assert.equal(classify(429, { code: 1308, success: false }).kind, 'quota')
  // JSON-RPC 那种负数错误码不算智谱的错误码。
  assert.equal(classify(500, { error: { code: -32603 } }).detail, 'HTTP 500')
  assert.equal(reasonText(RATE), '触发限速（HTTP 429 1302）')
  assert.equal(reasonText(QUOTA), '额度已用完（HTTP 429 1308）')
  assert.equal(reasonText({ kind: 'fault', detail: '无法连接智谱：fetch failed' }), '请求异常（无法连接智谱：fetch failed）')
  // 返回体里没有数字错误码时，把上游的原话跟着换号原因带走；有数字错误码时代码已经够用。
  assert.deepEqual(classify(500, null, '内部错误'), { kind: 'fault', detail: 'HTTP 500', said: '内部错误' })
  assert.equal(reasonText({ kind: 'fault', detail: 'HTTP 500', said: '内部错误' }), '请求异常（HTTP 500）：内部错误')
  assert.deepEqual(classify(500, { error: { code: '500', message: '内部错误' } }, '内部错误'), { kind: 'fault', detail: 'HTTP 500 500' })
  // 限速和额度用完也不带：原因就是那两个代码。
  assert.deepEqual(classify(429, null, '内部错误'), { kind: 'rate', detail: 'HTTP 429' })
  // 请求无效的那种不带原话：报错本来就原样交给客户端了。
  assert.deepEqual(classify(400, null, '内部错误'), { kind: 'bad', detail: 'HTTP 400' })
})

test('上游在错误返回体里说的话：JSON 取写原因的那一句，别的取开头，压成一行、最多 80 个字', async () => {
  // MCP 接口的 JSON-RPC 错误：错误码是负数，原因在 error.message。
  assert.equal(errorExcerpt('{"jsonrpc":"2.0","id":1,"error":{"code":-32603,"message":"Internal\\nerror","data":{"x":1}}}'), 'Internal error')
  assert.equal(errorExcerpt('{"type":"error","error":{"type":"api_error","message":"系统繁忙"},"request_id":"r1"}'), '系统繁忙')
  assert.equal(errorExcerpt('{"code":500,"msg":"系统繁忙","success":false}'), '系统繁忙')
  assert.equal(errorExcerpt('{"error":"upstream timeout"}'), 'upstream timeout')
  // 不是 JSON，或者 JSON 里没写原因：取开头。
  assert.equal(errorExcerpt('<html>\n  <body>502 Bad Gateway</body>\n</html>'), '<html> <body>502 Bad Gateway</body> </html>')
  assert.equal(errorExcerpt('{"error":{"code":-32603}}'), '{"error":{"code":-32603}}')
  assert.equal(errorExcerpt('字'.repeat(100)), `${'字'.repeat(80)}…`)
  assert.equal(errorExcerpt('{"message":"' + '长'.repeat(90) + '"}'), `${'长'.repeat(80)}…`)
  assert.equal(errorExcerpt('  \n '), '')
})

test('够线的按传入的顺序排在前面；不够线的跟在后面，剩得多的在前；没读数的当能用', async () => {
  const selector = new Selector({ thresholdPercent: () => 10, now: () => T0 })
  const accounts = [pick('a', 0.05), pick('b', 0.5, 0.08), pick('c', 0.3), pick('d', 0.04, 0.6), pick('e')]
  assert.deepEqual(order(selector, accounts), ['号c', '号e', '号b', '号a', '号d'])
  assert.equal(selector.skipped(pick('c', 0.3)), null)
  assert.equal(selector.skipped(pick('e')), null)
  assert.deepEqual(selector.skipped(pick('a', 0.05, 0.6)), { kind: 'low', detail: '5 小时额度剩余 5%，低于阈值 10%', until: null })
  assert.deepEqual(selector.skipped(pick('b', 0.5, 0.08)), { kind: 'low', detail: '周额度剩余 8%，低于阈值 10%', until: null })
  // 两档都不够时都说出来。
  assert.equal(selector.skipped(pick('f', 0.05, 0.06))?.detail, '5 小时额度剩余 5%、周额度剩余 6%，低于阈值 10%')
  // 线正好卡在 10% 上算够线。
  assert.equal(selector.skipped(pick('g', 0.1, 0.1)), null)
  // 没查到的读数，留着上一次的两档时照上一次的算；一次都没查到就当能用。
  const stale: Contender = { ...pick('h', 0.3), quota: { ...unread('h').quota!, fiveHour: pick('h', 0.3).quota!.fiveHour, week: pick('h', 0.3).quota!.week } }
  assert.equal(selector.skipped(stale), null)
  const staleLow: Contender = { ...pick('i', 0.3), quota: { ...unread('i').quota!, fiveHour: pick('i', 0.03).quota!.fiveHour, week: pick('i', 0.03).quota!.week } }
  assert.equal(selector.skipped(staleLow)?.kind, 'low')
  assert.equal(selector.skipped(unread('j')), null)
  // 线调高了，原来够线的也不够了。
  const strict = new Selector({ thresholdPercent: () => 40, now: () => T0 })
  assert.deepEqual(order(strict, accounts), ['号e', '号c', '号b', '号a', '号d'])
})

test('限速（1302）只让这一个请求换号，出错号照常参与选号', async () => {
  const selector = new Selector({ thresholdPercent: () => 10, now: () => T0 })
  const accounts = [pick('a', 0.5), pick('b', 0.6)]
  for (let i = 0; i < 5; i += 1) assert.deepEqual(selector.report('a', RATE), { moveOn: true, changed: false })
  assert.equal(selector.skipped(pick('a', 0.5)), null)
  assert.deepEqual(order(selector, accounts), ['号a', '号b'])
})

test('额度已用完（1308）先停用，下一轮读到额度就按额度说话', async () => {
  const selector = new Selector({ thresholdPercent: () => 10, now: () => T0 })
  const good = pick('a', 0.3)
  const accounts = [good, pick('b')]
  assert.deepEqual(selector.report('a', QUOTA), { moveOn: true, changed: true })
  assert.deepEqual(selector.skipped(good), { kind: 'error', detail: '额度已用完（HTTP 429 1308），待下一轮查询确认', until: null })
  // 停用的排在最后，哪怕它读数上剩得比不够线的多。
  assert.deepEqual(order(selector, [good, pick('b', 0.05)]), ['号b', '号a'])
  // 再报一次同样的错，状态没变。
  assert.deepEqual(selector.report('a', QUOTA), { moveOn: true, changed: false })
  // 这一轮没读到额度：先不放。
  selector.afterPoll([unread('a'), pick('b')])
  assert.equal(selector.skipped(good)?.kind, 'error')
  // 读到了，够线（记账有延迟时会这样）：放回来。
  selector.afterPoll([good, pick('b')])
  assert.equal(selector.skipped(good), null)
  // 读到了，不够线：交给“额度不够线”管。
  selector.report('a', QUOTA)
  selector.afterPoll([pick('a', 0.02), pick('b')])
  assert.equal(selector.skipped(pick('a', 0.02))?.kind, 'low')
  // 1308 不算“连续出错”，报多少次都不停几分钟。
  for (let i = 0; i < 6; i += 1) {
    selector.report('a', QUOTA)
    selector.afterPoll([good])
  }
  assert.equal(selector.skipped(good), null)
})

test('出错先停用；额度够线却连续出错 3 次，停 5 分钟', async () => {
  let now = T0
  const selector = new Selector({ thresholdPercent: () => 10, now: () => now })
  const good = pick('a', 0.3)
  assert.equal(FAULTS_BEFORE_BACKOFF, 3)
  assert.equal(BACKOFF_MS, 5 * MINUTE)
  assert.deepEqual(selector.report('a', DOWN), { moveOn: true, changed: true })
  assert.deepEqual(selector.skipped(good), { kind: 'error', detail: '请求异常（HTTP 503），待下一轮查询确认', until: null })
  // 读数够线，放回来。
  selector.afterPoll([good])
  assert.equal(selector.skipped(good), null)
  selector.report('a', DOWN)
  selector.afterPoll([good])
  const third = selector.report('a', { kind: 'fault', detail: 'HTTP 502' })
  assert.deepEqual(third, { moveOn: true, changed: true })
  assert.deepEqual(selector.skipped(good), { kind: 'backoff', detail: '连续 3 次请求异常（最近一次 HTTP 502）', until: T0 + BACKOFF_MS })
  // 停几分钟期间，轮询读到额度也不放，要到时间。
  selector.afterPoll([good])
  assert.equal(selector.skipped(good)?.kind, 'backoff')
  now += BACKOFF_MS - 1
  assert.equal(selector.skipped(good)?.kind, 'backoff')
  now += 1
  assert.equal(selector.skipped(good), null)
  // 到时间以后从头数：又要连续 3 次才停。
  selector.report('a', DOWN)
  selector.report('a', DOWN)
  assert.equal(selector.skipped(good)?.kind, 'error')
  selector.report('a', DOWN)
  assert.equal(selector.skipped(good)?.kind, 'backoff')
})

test('成功一次，连续出错的数清零，停用也解除；停几分钟的惩罚照旧到时间才解除', async () => {
  const selector = new Selector({ thresholdPercent: () => 10, now: () => T0 })
  const good = pick('a', 0.3)
  selector.report('a', DOWN)
  selector.report('a', DOWN)
  selector.afterPoll([good])
  assert.deepEqual(selector.report('a', { kind: 'ok', detail: '' }), { moveOn: false, changed: false })
  // 数已经清零，再出错两次不会停几分钟。
  selector.report('a', DOWN)
  selector.afterPoll([good])
  selector.report('a', DOWN)
  assert.equal(selector.skipped(good)?.kind, 'error')
  // 作为最后的备用号被试成了：停用解除。
  assert.deepEqual(selector.report('a', { kind: 'ok', detail: '' }), { moveOn: false, changed: true })
  assert.equal(selector.skipped(good), null)
  // 但停几分钟的惩罚不因为成功一次就提前解除。
  selector.report('a', DOWN)
  selector.afterPoll([good])
  selector.report('a', DOWN)
  selector.afterPoll([good])
  selector.report('a', DOWN)
  assert.equal(selector.skipped(good)?.kind, 'backoff')
  selector.report('a', { kind: 'ok', detail: '' })
  assert.equal(selector.skipped(good)?.kind, 'backoff')
})

test('请求本身的错（400）和成功都不换号，也不改号的状态', async () => {
  const selector = new Selector({ thresholdPercent: () => 10, now: () => T0 })
  assert.deepEqual(selector.report('a', { kind: 'bad', detail: 'HTTP 400 1211' }), { moveOn: false, changed: false })
  assert.equal(selector.skipped(pick('a', 0.3)), null)
})

test('所有的号都不到线时提醒一次，等有号回到线以上才可能再提醒；这时用剩得最多的', async () => {
  const selector = new Selector({ thresholdPercent: () => 10, now: () => T0 })
  const all = [pick('a', 0.05), pick('b', 0.2, 0.07), pick('c', 0.3, 0.08)]
  assert.deepEqual(order(selector, all), ['号c', '号b', '号a'])
  assert.deepEqual(selector.afterPoll(all), { allLow: true })
  // 一直都不够线，不再提醒。
  assert.deepEqual(selector.afterPoll(all), { allLow: false })
  // 没有号，或者有号不够线的判断不出来（没读数），不算都不够线。
  assert.deepEqual(selector.afterPoll([]), { allLow: false })
  assert.deepEqual(selector.afterPoll([pick('a', 0.05), pick('e')]), { allLow: false })
  // 有号回到线以上，再全部掉下去时会再提醒。
  selector.afterPoll([pick('a', 0.05), pick('b', 0.6)])
  assert.deepEqual(selector.afterPoll(all), { allLow: true })
})

test('删掉的号，记录也跟着丢', async () => {
  const selector = new Selector({ thresholdPercent: () => 10, now: () => T0 })
  selector.report('a', DOWN)
  selector.report('a', DOWN)
  selector.report('a', DOWN)
  selector.forget('a')
  assert.equal(selector.skipped(pick('a', 0.3)), null)
})
