// `orca plugin check` 按这里的每个场景渲染一次面板。后台程序的回答都用假的。
import { defineCheck } from 'orca/testing'
import { accountView, fakeHome, fakeState, okQuota, resetCard, takeoverState } from './test-helpers'
import { runtimeOptions } from './worker'

// 渲染检查时后台程序也会起来：别占正式的 15730 端口，别读真的配置文件，别查真的智谱。
runtimeOptions.port = 0
runtimeOptions.pollOnStart = false
runtimeOptions.currentKey = () => ''
const home = fakeHome()
runtimeOptions.settingsFile = () => home.settingsPath
runtimeOptions.claudeJsonFile = () => home.claudeJsonPath
runtimeOptions.fetchQuota = async () => {
  throw new Error('渲染检查不查额度')
}
runtimeOptions.fetchCards = async () => {
  throw new Error('渲染检查不查重置卡')
}
runtimeOptions.useCard = async () => {
  throw new Error('渲染检查不用重置卡')
}

const AT = Date.now() - 60_000
const HOUR = 3600_000
const MESSAGES = '/api/anthropic/v1/messages'

export default defineCheck({
  /** 一个号都没加。 */
  empty: {
    requests: { 'state.get': () => fakeState({ poll: { startedAt: null, finishedAt: null } }) }
  },
  /**
   * 四个号，还没接管。后台程序给的是存储顺序，面板按 rank 排成使用顺序：
   * 账号 3 是 Claude Code 直连在用的（第一），账号 1 是中转下一个请求会用的（第二），
   * 账号 2 额度不够线（第三），账号 4 连续出错被停了几分钟（第四）。
   * 重置卡的几种情况各占一个：三张（一张 24 小时内到期）、一张、查不到、还没查。有换号记录和请求记录。
   */
  switching: {
    requests: {
      'state.get': () =>
        fakeState({
          accounts: [
            accountView('a', {
              name: '账号 1',
              rank: 1,
              next: true,
              quota: { ...okQuota(8000, 12000, AT), cards: [resetCard('fiveHour', 0.4, AT), resetCard('week', 2.2, AT), resetCard('week', 6.5, AT)] }
            }),
            accountView('b', {
              name: '账号 2',
              rank: 2,
              quota: { ...okQuota(14300, 21000, AT), cards: [resetCard('week', 11, AT)] },
              skipped: { kind: 'low', detail: '5 小时额度剩余 5%，低于阈值 10%', until: null }
            }),
            accountView('c', {
              name: '账号 3',
              rank: 0,
              inUse: true,
              quota: {
                ...okQuota(3000, 9000, AT),
                minutesLeft: 1398,
                cards: [],
                cardsError: '智谱未返回重置卡列表，请检查团队组织 ID 和团队项目 ID 是否正确'
              }
            }),
            accountView('d', {
              name: '账号 4',
              rank: 3,
              quota: { ...okQuota(8000, 12000, AT), cards: null },
              skipped: { kind: 'backoff', detail: '连续 3 次请求异常（最近一次 HTTP 503 500）', until: AT + 4 * 60_000 }
            })
          ],
          switches: [
            { at: AT - 40_000, from: '账号 1', to: '账号 3', reason: '额度已用完（HTTP 429 1308）', kind: 'quota', path: MESSAGES },
            { at: AT - 30_000, from: '账号 1', to: '账号 3', reason: '触发限速（HTTP 429 1302）', kind: 'rate', path: MESSAGES },
            { at: AT - 20_000, from: '账号 4', to: '账号 1', reason: '请求异常（无法连接智谱：fetch failed）', kind: 'fault', path: MESSAGES }
          ],
          log: [
            { at: AT - 40_000, method: 'POST', path: MESSAGES, status: 200, ms: 1840, account: '账号 3', attempts: 2 },
            { at: AT - 30_000, method: 'POST', path: MESSAGES, status: 200, ms: 931, account: '账号 3', attempts: 2 },
            { at: AT - 20_000, method: 'POST', path: MESSAGES, status: 200, ms: 1205, account: '账号 1', attempts: 2 },
            { at: AT, method: 'POST', path: MESSAGES, status: 401, ms: 1, account: null, attempts: 0 }
          ]
        })
    }
  },
  /**
   * 已接管：账号 1 是中转排头的号，正在用；账号 2 额度用完，换下来过。
   * zread 的配置刚被改回直连，插件改了回去，面板上挂着说明。
   */
  takenover: {
    requests: {
      'state.get': () =>
        fakeState({
          accounts: [
            accountView('a', { name: '账号 1', rank: 0, next: true, inUse: true, quota: { ...okQuota(8000, 12000, AT), minutesLeft: 130, cards: [resetCard('fiveHour', 1, AT)] } }),
            accountView('b', {
              name: '账号 2',
              rank: 1,
              quota: { ...okQuota(14300, 21000, AT), cards: [] },
              skipped: { kind: 'error', detail: '额度已用完（HTTP 429 1308），待下一轮查询确认', until: null }
            })
          ],
          takeover: takeoverState({ active: true, mode: 'on', pointsTo: 'proxy', host: '127.0.0.1:15730' }),
          switches: [{ at: AT - 40_000, from: '账号 2', to: '账号 1', reason: '额度已用完（HTTP 429 1308）', kind: 'quota', path: MESSAGES }],
          log: [
            { at: AT - 40_000, method: 'POST', path: MESSAGES, status: 200, ms: 1840, account: '账号 1', attempts: 2 },
            { at: AT - 20_000, method: 'POST', path: '/api/paas/v4/chat/completions', status: 200, ms: 2400, account: '账号 1', attempts: 1 }
          ]
        })
    }
  },
  /** 暂停接管：配置写回了直连，账号 1 在用。 */
  paused: {
    requests: {
      'state.get': () =>
        fakeState({
          accounts: [accountView('a', { name: '账号 1', next: true, inUse: true, quota: okQuota(8000, 12000, AT) })],
          takeover: takeoverState({ mode: 'paused' })
        })
    }
  },
  /** 接管中，Claude Code 被切到了别家；重启以后有个 MCP 没改成走中转。 */
  elsewhere: {
    requests: {
      'state.get': () =>
        fakeState({
          accounts: [accountView('a', { name: '账号 1', next: true, quota: okQuota(8000, 12000, AT) })],
          takeover: takeoverState({
            mode: 'on',
            pointsTo: 'other',
            host: 'api.other-vendor.example',
            note: { tone: 'danger', text: '模型请求已经过中转，但 MCP 仍直连智谱（.claude.json 持续被其他程序修改，请稍后重试）' }
          })
        })
    }
  },
  /** 查不到额度，中转也没起来。 */
  trouble: {
    requests: {
      'state.get': () =>
        fakeState({
          accounts: [
            accountView('a', {
              name: '账号 1',
              next: true,
              quota: {
                at: AT,
                ok: false,
                error: '智谱未识别该 API Key，请检查是否复制有误（令牌已过期或验证不正确）',
                cards: null,
                cardsError: null,
                fiveHour: null,
                week: null,
                failures: 3,
                minutesLeft: null
              }
            })
          ],
          proxy: { ...fakeState().proxy, listening: false, error: 'listen EADDRINUSE: address already in use 127.0.0.1:15730' }
        })
    }
  },
  /**
   * 几种读数不全的号：刚加进来还没查（账号 1）；没有 key（账号 2）；
   * 5 小时档没开始计时、每周档的重置时刻已经过了在等新读数（账号 3），它有一张半小时后到期的 5 小时卡（这一档没用过，按钮是灰的），
   * 和一张认不出到期时刻的每周卡。
   */
  partial: {
    requests: {
      'state.get': () =>
        fakeState({
          accounts: [
            accountView('a', { name: '账号 1', rank: 0, next: true }),
            accountView('b', {
              name: '账号 2',
              rank: 2,
              hasKey: false,
              quota: { at: AT, ok: false, error: '该账号尚未配置 API Key', cards: null, cardsError: null, fiveHour: null, week: null, failures: 5, minutesLeft: null }
            }),
            accountView('c', {
              name: '账号 3',
              rank: 1,
              quota: {
                ...okQuota(0, 12000, AT),
                fiveHour: { usage: 15000, used: 0, left: 1, resetsAt: null },
                week: { usage: 66000, used: 12000, left: 54000 / 66000, resetsAt: AT - HOUR },
                // 后台程序给的是按到期时刻排好的：认不出到期时刻的排在最后。
                cards: [resetCard('fiveHour', 0.02, AT), { ...resetCard('week', 3, AT), expiresAt: null }]
              }
            })
          ]
        })
    }
  },
  /**
   * 额度这一轮没查到（上一轮的两档读数还留着），重置卡查到了：卡照样列出来，
   * 可两档的读数不算数，“使用”是灰的；ⓘ 里只写卡的到期时刻。
   */
  cardsOnly: {
    requests: {
      'state.get': () =>
        fakeState({
          accounts: [
            accountView('a', {
              name: '账号 1',
              next: true,
              quota: {
                at: AT,
                ok: false,
                error: '连接智谱超时',
                fiveHour: { usage: 15000, used: 8000, left: 7000 / 15000, resetsAt: AT + HOUR },
                week: { usage: 66000, used: 12000, left: 54000 / 66000, resetsAt: AT + 3 * 24 * HOUR },
                cards: [resetCard('week', 2, AT), resetCard('fiveHour', 3, AT)],
                cardsError: null,
                failures: 1,
                minutesLeft: null
              }
            })
          ]
        })
    }
  }
})
