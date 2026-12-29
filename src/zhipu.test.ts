// 智谱额度接口、重置卡列表接口和用重置卡接口：返回体怎么认，请求怎么发，出错时对用户说什么。
import { assert, test } from 'orca/testing'
import { quotaBody, stubFetch } from './test-helpers'
import type { ResetCard } from './protocol'
import { fetchCards, fetchQuota, parseCardExpiry, parseCards, parseQuota, useResetCard, zhipuOptions } from './zhipu'

/** 测试用的假 key，不是真的。 */
const KEY = 'fake-key-for-tests-0000000000000000'

test('两档靠 unit 认，剩余比例自己算，没开始计时的 5 小时档没有重置时刻', async () => {
  const parsed = parseQuota(quotaBody(15005, 12000, null))
  assert.equal(parsed.fiveHour?.usage, 15000)
  assert.equal(parsed.fiveHour?.used, 15005)
  // 用超了按 0 算，不出负数。
  assert.equal(parsed.fiveHour?.left, 0)
  assert.equal(parsed.fiveHour?.resetsAt, null)
  assert.ok(Math.abs((parsed.week?.left ?? -1) - 54000 / 66000) < 1e-9)
  assert.equal(parsed.week?.resetsAt, 1798720489998)
})

test('改过名的 TOKENS_LIMIT 也认，别的类型跳过；一档都认不出就报错', async () => {
  const parsed = parseQuota({
    data: {
      limits: [
        { type: 'TIME_LIMIT', unit: 3, usage: 1, currentValue: 1 },
        { type: 'TOKENS_LIMIT', unit: 6, usage: 100, currentValue: 25 }
      ]
    }
  })
  assert.equal(parsed.fiveHour, null)
  assert.equal(parsed.week?.left, 0.75)
  assert.throws(() => parseQuota({ data: { limits: [] } }), /没有可识别的额度档位/)
  assert.throws(() => parseQuota({ code: 200 }), /智谱未返回额度数据，请检查团队组织 ID 和团队项目 ID 是否正确/)
  assert.throws(() => parseQuota(null), /智谱未返回额度数据/)
  // key 对、两个 ID 不对时智谱照样说成功，只是 data 是空的。
  assert.throws(() => parseQuota({ code: 200, msg: '操作成功', data: {}, success: true }), /智谱未返回额度数据/)
})

/** 重置卡列表的一份返回，结构照 2026-12-28 抓到的写。available 是 false 的是过期的卡，还留在列表里。到期时间可以逐张给。 */
const cardsBody = (
  fiveHour: { available: boolean; expireTime?: unknown }[],
  week: { available: boolean; expireTime?: unknown }[]
): unknown => ({
  code: 200,
  msg: '操作成功',
  data: {
    customerId: 'customer-1',
    targetType: 'TEAM',
    organizationId: 'org-1',
    projectId: 'proj-1',
    fiveHourResets: fiveHour.map((card, index) => ({ recordId: `five-${index}`, grantType: 'DIRECT', expireTime: card.expireTime ?? '2026-12-30 08:00:00', available: card.available })),
    weekResets: week.map((card, index) => ({ recordId: `week-${index}`, grantType: 'GLOBAL', expireTime: card.expireTime ?? '2026-12-31 08:00:00', available: card.available }))
  },
  success: true
})

/**
 * 期望的一张卡。到期时刻是不带时区的“2026-12-30 08:00:00”，按北京时间算，所以 UTC 的 0 点对应 08:00。
 * 编号和发放类型照 cardsBody 里的写法：5 小时卡是 five-序号、DIRECT，每周卡是 week-序号、GLOBAL。
 */
const card = (tier: 'fiveHour' | 'week', expiresAtUtc: number, index = 0): ResetCard =>
  tier === 'fiveHour' ? { tier, expiresAt: expiresAtUtc, recordId: `five-${index}`, grantType: 'DIRECT' } : { tier, expiresAt: expiresAtUtc, recordId: `week-${index}`, grantType: 'GLOBAL' }

test('到期时间不带时区，按北京时间算；认不出来返回 null', () => {
  assert.equal(parseCardExpiry('2026-12-30 08:00:00'), Date.UTC(2026, 11, 30, 0, 0, 0))
  assert.equal(parseCardExpiry('2027-01-01 23:59:59'), Date.UTC(2027, 0, 1, 15, 59, 59))
  // 月、日只写一位，中间用 T 隔开，不带秒，前后有空格，都认。
  assert.equal(parseCardExpiry(' 2027-1-5T8:00 '), Date.UTC(2027, 0, 5, 0, 0, 0))
  // 给的要是毫秒时间戳，原样当时间戳用。
  assert.equal(parseCardExpiry(1798470000000), 1798470000000)
  assert.equal(parseCardExpiry(0), null)
  // 认不出来的几种：没有、不是这个格式、月和日超出范围。
  assert.equal(parseCardExpiry(undefined), null)
  assert.equal(parseCardExpiry(null), null)
  assert.equal(parseCardExpiry('2026/12/30 08:00:00'), null)
  assert.equal(parseCardExpiry('2026-13-01 08:00:00'), null)
  assert.equal(parseCardExpiry('2026-12-32 08:00:00'), null)
  assert.equal(parseCardExpiry('2026-12-30 25:00:00'), null)
  // 2 月 30 日这类日历上没有的日子也当认不出。Date.UTC 会把它顺到下个月，所以先核一下是不是真有这一天。
  assert.equal(parseCardExpiry('2026-02-30 08:00:00'), null)
})

test('重置卡只收还能用的，每张带是哪一档、什么时候到期、这一张的编号和发放类型，按到期时刻从近到远', () => {
  const parsed = parseCards(
    cardsBody(
      [
        { available: true, expireTime: '2027-01-05 08:00:00' },
        { available: true, expireTime: '2026-12-30 08:00:00' },
        { available: false, expireTime: '2026-12-25 08:00:00' }
      ],
      [
        { available: true, expireTime: '2027-01-01 23:59:59' },
        { available: false, expireTime: '2026-12-20 23:59:59' }
      ]
    )
  )
  assert.deepEqual(parsed, [card('fiveHour', Date.UTC(2026, 11, 30, 0, 0, 0), 1), card('week', Date.UTC(2027, 0, 1, 15, 59, 59)), card('fiveHour', Date.UTC(2027, 0, 5, 0, 0, 0))])
  // 一张都没有，或者一档的列表整个没有，都是空的。
  assert.deepEqual(parseCards(cardsBody([], [])), [])
  assert.deepEqual(parseCards({ data: { customerId: 'customer-1' } }), [])
})

test('卡片的编号是数字就留数字、是文字就留文字；没有或者是别的样子记成 null，发放类型不是文字记成空串', () => {
  const parsed = parseCards({
    data: {
      fiveHourResets: [
        { recordId: 1001, grantType: 'DIRECT', expireTime: '2027-01-05 08:00:00', available: true },
        { grantType: 'DIRECT', expireTime: '2027-01-05 08:00:00', available: true },
        { recordId: { id: 1 }, grantType: 7, expireTime: '2027-01-05 08:00:00', available: true }
      ]
    }
  })
  const evening = Date.UTC(2027, 0, 5, 0, 0, 0)
  assert.deepEqual(parsed, [
    { tier: 'fiveHour', expiresAt: evening, recordId: 1001, grantType: 'DIRECT' },
    { tier: 'fiveHour', expiresAt: evening, recordId: null, grantType: 'DIRECT' },
    { tier: 'fiveHour', expiresAt: evening, recordId: null, grantType: '' }
  ])
  // 1001 在返回体里是数字，这里原样是数字。
  assert.equal(typeof parsed[0]?.recordId, 'number')
  assert.equal(parsed[0]?.recordId, 1001)
})

test('同时到期的保持原来的先后（5 小时卡在每周卡前面）；认不出到期时刻的排在最后', () => {
  const sameDay = Date.UTC(2027, 0, 1, 15, 59, 59)
  assert.deepEqual(
    parseCards(
      cardsBody(
        [
          { available: true, expireTime: '谁也不知道' },
          { available: true, expireTime: '2027-01-01 23:59:59' }
        ],
        [{ available: true, expireTime: '2027-01-01 23:59:59' }]
      )
    ),
    [card('fiveHour', sameDay, 1), card('week', sameDay), { tier: 'fiveHour', expiresAt: null, recordId: 'five-0', grantType: 'DIRECT' }]
  )
  // 到期时间整个没给，也是认不出；发放类型没给是空串。
  assert.deepEqual(parseCards({ data: { fiveHourResets: [{ recordId: 'five-0', available: true }] } }), [{ tier: 'fiveHour', expiresAt: null, recordId: 'five-0', grantType: '' }])
})

test('重置卡列表没查到时报错：没有数据，或者 data 是空的', () => {
  assert.throws(() => parseCards({ code: 200 }), /智谱未返回重置卡列表，请检查团队组织 ID 和团队项目 ID 是否正确/)
  assert.throws(() => parseCards(null), /智谱未返回重置卡列表/)
  assert.throws(() => parseCards({ code: 200, msg: '操作成功', data: {}, success: true }), /智谱未返回重置卡列表/)
  assert.throws(() => parseCards('[]'), /智谱未返回重置卡列表/)
})

/** assert.rejects 用的判断：报错的话正好是这句。 */
const says = (text: string) => (error: unknown): boolean => error instanceof Error && error.message === text

/** 让智谱回 respond 给的东西，返回那句报错的原话；没报错返回空串。 */
async function failure(work: () => Promise<unknown>, respond: () => Response | Promise<Response>): Promise<string> {
  const stub = stubFetch(respond)
  try {
    await work()
  } catch (error) {
    return (error as Error).message
  } finally {
    stub.restore()
  }
  return ''
}

test('请求头照团队版的格式带：key 原样放 Authorization，再加组织和项目 ID', async () => {
  const stub = stubFetch(() => new Response(JSON.stringify(quotaBody()), { status: 200 }))
  try {
    const parsed = await fetchQuota(KEY, 'org-1', 'proj-1')
    assert.equal(parsed.fiveHour?.used, 8000)
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0].url, 'https://open.bigmodel.cn/api/monitor/usage/quota/limit?type=2')
    assert.equal(stub.calls[0].headers.Authorization, KEY)
    assert.equal(stub.calls[0].headers['bigmodel-organization'], 'org-1')
    assert.equal(stub.calls[0].headers['bigmodel-project'], 'proj-1')
  } finally {
    stub.restore()
  }
})

test('查重置卡：同一个地址前缀，路径是列表接口，团队版用 targetType=TEAM', async () => {
  const stub = stubFetch(() => new Response(JSON.stringify(cardsBody([{ available: true }], [])), { status: 200 }))
  try {
    assert.deepEqual(await fetchCards(KEY, 'org-1', 'proj-1'), [card('fiveHour', Date.UTC(2026, 11, 30, 0, 0, 0))])
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0].url, 'https://open.bigmodel.cn/api/biz/customer-package-reset/list?targetType=TEAM')
    assert.equal(stub.calls[0].headers.Authorization, KEY)
    assert.equal(stub.calls[0].headers['bigmodel-organization'], 'org-1')
    assert.equal(stub.calls[0].headers['bigmodel-project'], 'proj-1')
  } finally {
    stub.restore()
  }
})

test('鉴权失败也是 HTTP 200，要看 success；原因说给人听', async () => {
  const missing = await failure(
    () => fetchQuota(KEY, 'org-1', 'proj-1'),
    () => new Response(JSON.stringify({ code: 1001, msg: 'Header中未收到Authorization参数，无法进行身份验证。', success: false }), { status: 200 })
  )
  assert.equal(missing, '智谱未识别该 API Key，请检查是否复制有误（Header中未收到Authorization参数，无法进行身份验证。）')
  // 这两句都是 2026-12-28 用假 key 和真 key 试出来的原话。
  const wrong = await failure(
    () => fetchQuota(KEY, 'org-1', 'proj-1'),
    () => new Response(JSON.stringify({ code: 401, msg: '令牌已过期或验证不正确', success: false }), { status: 200 })
  )
  assert.equal(wrong, '智谱未识别该 API Key，请检查是否复制有误（令牌已过期或验证不正确）')
  // 重置卡接口报错的道理一样。
  const cards = await failure(
    () => fetchCards(KEY, 'org-1', 'proj-1'),
    () => new Response(JSON.stringify({ code: 401, msg: '令牌已过期或验证不正确', success: false }), { status: 200 })
  )
  assert.equal(cards, '智谱未识别该 API Key，请检查是否复制有误（令牌已过期或验证不正确）')
})

test('智谱要是把 key 回在报错里，抹掉再给人看', async () => {
  const text = await failure(
    () => fetchQuota(KEY, 'org-1', 'proj-1'),
    () => new Response(JSON.stringify({ code: 1002, msg: `invalid token: ${KEY}`, success: false }), { status: 200 })
  )
  assert.equal(text, '智谱未识别该 API Key，请检查是否复制有误（invalid token: ***）')
})

test('别的失败各有各的说法', async () => {
  assert.equal(
    await failure(() => fetchQuota(KEY, 'org-1', 'proj-1'), () => new Response(JSON.stringify({ code: 500, msg: '系统繁忙', success: false }), { status: 500 })),
    '智谱返回：系统繁忙'
  )
  assert.equal(await failure(() => fetchQuota(KEY, 'org-1', 'proj-1'), () => new Response('<html>502</html>', { status: 502 })), '智谱返回：HTTP 502')
  assert.equal(
    await failure(() => fetchQuota(KEY, 'org-1', 'proj-1'), () => new Response('不是额度接口的格式', { status: 200 })),
    '智谱返回：HTTP 200'
  )
  assert.equal(await failure(() => fetchQuota(KEY, 'org-1', 'proj-1'), () => Promise.reject(new TypeError('fetch failed'))), '无法连接智谱：fetch failed')
  assert.equal(
    await failure(() => fetchQuota(KEY, 'org-1', 'proj-1'), () => Promise.reject(new Error('The operation was aborted due to timeout'))),
    '连接智谱超时'
  )
  assert.equal(await failure(() => fetchCards(KEY, 'org-1', 'proj-1'), () => Promise.reject(new TypeError('fetch failed'))), '无法连接智谱：fetch failed')
})

/** 用卡接口回答的 JSON。code、success、msg 由调用的人给。 */
const useReply = (reply: Record<string, unknown>, status = 200): Response => new Response(JSON.stringify(reply), { status })
const USED = useReply({ code: 200, msg: '操作成功', data: null, success: true })
const INPUT = { tier: 'week' as const, recordId: 1001, grantType: 'GLOBAL', requestId: '11111111-2222-4333-8444-555555555555' }

test('用一张重置卡：POST 到用卡接口，请求头和查列表一样，请求体只有五个字段', async () => {
  const stub = stubFetch(() => USED)
  try {
    assert.deepEqual(await useResetCard(KEY, 'org-1', 'proj-1', INPUT), { ok: true })
    assert.equal(stub.calls.length, 1)
    assert.equal(stub.calls[0].method, 'POST')
    assert.equal(stub.calls[0].url, 'https://open.bigmodel.cn/api/biz/customer-package-reset/use')
    assert.equal(stub.calls[0].headers.Authorization, KEY)
    assert.equal(stub.calls[0].headers['bigmodel-organization'], 'org-1')
    assert.equal(stub.calls[0].headers['bigmodel-project'], 'proj-1')
    assert.equal(stub.calls[0].headers['Content-Type'], 'application/json')
    // 团队版、卡在接口里叫 WEEK；编号是数字就还是数字；请求体里没有 key。
    assert.deepEqual(JSON.parse(stub.calls[0].body), { targetType: 'TEAM', resetType: 'WEEK', recordId: 1001, grantType: 'GLOBAL', requestId: '11111111-2222-4333-8444-555555555555' })
    assert.equal(Object.keys(JSON.parse(stub.calls[0].body) as object).length, 5)
    assert.equal(stub.calls[0].body.includes(KEY), false)
    // 5 小时卡叫 FIVE_HOUR，文字编号原样是文字。
    await useResetCard(KEY, 'org-1', 'proj-1', { tier: 'fiveHour', recordId: 'five-0', grantType: 'DIRECT', requestId: 'r-2' })
    assert.deepEqual(JSON.parse(stub.calls[1].body), { targetType: 'TEAM', resetType: 'FIVE_HOUR', recordId: 'five-0', grantType: 'DIRECT', requestId: 'r-2' })
  } finally {
    stub.restore()
  }
})

test('用卡只认 code 是 200 而且 success 是 true；没成时把智谱的原话带回来，不抛错、不重试；只有智谱明说没成才算确定没成', async () => {
  const answers = [
    // 成了。
    { reply: { code: 200, msg: '操作成功', data: null, success: true }, status: 200, want: { ok: true } },
    // success 是 true，code 不是 200：不算成。智谱没有明说没成，这一张用没用掉说不准。
    { reply: { code: 500, msg: '系统繁忙', success: true }, status: 200, want: { ok: false, reason: '系统繁忙', uncertain: true } },
    // code 是 200，success 是 false：也不算成，两个都要对上。智谱明说了没成，是确定的。
    { reply: { code: 200, msg: '指定的重置次数不可用，请刷新后重试', success: false }, status: 200, want: { ok: false, reason: '指定的重置次数不可用，请刷新后重试', uncertain: false } },
    // 没有 success 这个字段：说不准。
    { reply: { code: 200, msg: '操作成功', data: null }, status: 200, want: { ok: false, reason: '操作成功', uncertain: true } },
    // success 是 false，带着原因。这一句是官网前端专门认的：那张卡已经不在了。
    { reply: { code: 400, msg: '指定的重置次数不可用，请刷新后重试', success: false }, status: 200, want: { ok: false, reason: '指定的重置次数不可用，请刷新后重试', uncertain: false } },
    { reply: { code: 1308, msg: '已达到使用上限', success: false }, status: 200, want: { ok: false, reason: '已达到使用上限', uncertain: false } },
    // 没有原话时写 code；code 也没有时写“未知”。
    { reply: { code: 500, success: false }, status: 200, want: { ok: false, reason: 'code 500', uncertain: false } },
    { reply: { success: false }, status: 200, want: { ok: false, reason: 'code 未知', uncertain: false } },
    // HTTP 不是 200，智谱明说没成，也按回答体里的原话说。
    { reply: { code: 429, msg: '请求过于频繁', success: false }, status: 429, want: { ok: false, reason: '请求过于频繁', uncertain: false } },
    // HTTP 是 5xx，回答体又是智谱的格式、明说没成：算确定没成。
    { reply: { code: 500, msg: '系统繁忙', success: false }, status: 500, want: { ok: false, reason: '系统繁忙', uncertain: false } },
    // HTTP 是 5xx，回答不是 JSON：说不准。
    { reply: null, status: 502, want: { ok: false, reason: 'HTTP 502', uncertain: true } }
  ]
  let next: Response = USED
  const stub = stubFetch(() => next)
  try {
    for (const [index, answer] of answers.entries()) {
      next = answer.reply === null ? new Response('<html>502</html>', { status: answer.status }) : useReply(answer.reply, answer.status)
      assert.deepEqual(await useResetCard(KEY, 'org-1', 'proj-1', INPUT), answer.want, `第 ${index + 1} 种回答`)
    }
    // 每种回答只调用一次。
    assert.equal(stub.calls.length, answers.length)
  } finally {
    stub.restore()
  }
})

test('用卡连不上、超时时不抛错，说法和查额度一样，标成说不准，不重试；智谱把 key 回在原话里就抹掉', async () => {
  let calls = 0
  const counted = (respond: () => Response | Promise<Response>) => (): Response | Promise<Response> => {
    calls += 1
    return respond()
  }
  const refused = stubFetch(counted(() => Promise.reject(new TypeError('fetch failed'))))
  try {
    assert.deepEqual(await useResetCard(KEY, 'org-1', 'proj-1', INPUT), { ok: false, reason: '无法连接智谱：fetch failed', uncertain: true })
  } finally {
    refused.restore()
  }
  const slow = stubFetch(counted(() => Promise.reject(new Error('The operation was aborted due to timeout'))))
  try {
    assert.deepEqual(await useResetCard(KEY, 'org-1', 'proj-1', INPUT), { ok: false, reason: '连接智谱超时', uncertain: true })
  } finally {
    slow.restore()
  }
  assert.equal(calls, 2, '两种失败各调了一次，没有重试')
  // 回答不是 JSON：说不准，原因只写 HTTP 状态，不带回答的原文（原文里可能回显了 key）。
  const garbled = stubFetch(() => new Response(`not json ${KEY}`, { status: 200 }))
  try {
    assert.deepEqual(await useResetCard(KEY, 'org-1', 'proj-1', INPUT), { ok: false, reason: 'HTTP 200', uncertain: true })
  } finally {
    garbled.restore()
  }
  const stub = stubFetch(() => useReply({ code: 1002, msg: `invalid token: ${KEY}`, success: false }))
  try {
    assert.deepEqual(await useResetCard(KEY, 'org-1', 'proj-1', INPUT), { ok: false, reason: 'invalid token: ***', uncertain: false })
  } finally {
    stub.restore()
  }
})

test('超时和连不上：认 signal 中止和 cause 里的原因，说法是“连接智谱超时”或者“无法连接智谱：原因”', async () => {
  // 走一遍真的 AbortSignal.timeout：把等待调短，假的 fetch 等到 signal 中止才拒绝，拒绝的话里一个 timeout 都不提。
  // Node 22 里 fetch 超时报的就是 TypeError “fetch failed”，超时的字样只在 cause 里，所以不能只看 message。
  const original = zhipuOptions.timeoutMs
  zhipuOptions.timeoutMs = 30
  let asked = 0
  const slow = stubFetch(
    (_url, _headers, signal): Promise<Response> =>
      new Promise<Response>((_, reject) => {
        asked += 1
        signal?.addEventListener('abort', () => reject(new TypeError('fetch failed')))
      })
  )
  // AbortSignal.timeout 的计时器不拦着事件循环。别的测试都跑完以后，进程会因为它先退出去，所以这里自己留一个计时器。
  const keepAlive = setTimeout(() => {}, 5000)
  try {
    await assert.rejects(fetchQuota(KEY, 'org-1', 'proj-1'), says('连接智谱超时'))
    assert.equal(asked, 1, '超时以后不重试')
  } finally {
    clearTimeout(keepAlive)
    slow.restore()
    zhipuOptions.timeoutMs = original
  }
  // Node 的样子：外面是 fetch failed，超时的字样在 cause 里。
  const nodeLike = Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })
  })
  const caused = stubFetch(() => Promise.reject(nodeLike))
  try {
    await assert.rejects(fetchCards(KEY, 'org-1', 'proj-1'), says('连接智谱超时'))
  } finally {
    caused.restore()
  }
  // 连不上：cause 里有错误码就写错误码。
  const refused = stubFetch(() =>
    Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 203.0.113.7:443'), { code: 'ECONNREFUSED' }) }))
  )
  try {
    await assert.rejects(fetchQuota(KEY, 'org-1', 'proj-1'), says('无法连接智谱：ECONNREFUSED'))
  } finally {
    refused.restore()
  }
  // cause 里没有错误码就写它说的话；话里回显了 key 就抹掉。
  const odd = stubFetch(() => Promise.reject(Object.assign(new TypeError('fetch failed'), { cause: new Error(`bad request ${KEY}`) })))
  try {
    await assert.rejects(fetchQuota(KEY, 'org-1', 'proj-1'), says('无法连接智谱：bad request ***'))
  } finally {
    odd.restore()
  }
})
