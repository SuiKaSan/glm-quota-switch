// 插件自己存的东西：账号、设置、额度快照。存储换成内存里的假的。
import { assert, test } from 'orca/testing'
import { DEFAULT_SETTINGS, Store, normalizeSettings } from './store'
import { fakeStoreHost } from './test-helpers'

/** 都是测试用的假 key。 */
const KEY_A = 'fake-key-aaaaaaaaaaaaaaaa'
const KEY_B = 'fake-key-bbbbbbbbbbbbbbbb'
const newAccount = (name: string, key = KEY_A) => ({ name, key, orgId: 'org-1', projectId: 'proj-1' })

test('一开始什么都没有，设置是默认的', async () => {
  const { host } = fakeStoreHost()
  const store = await Store.load(host)
  assert.deepEqual(store.list(), [])
  assert.deepEqual(store.settings(), { thresholdPercent: 10, pollSeconds: 60 })
  assert.deepEqual(store.snapshots(), {})
})

test('加账号：key 只进加密存储，账号列表里只带“有没有 key”', async () => {
  const { host, storage, secrets } = fakeStoreHost()
  const store = await Store.load(host)
  const saved = await store.saveAccount({ ...newAccount(' 账号 1 '), orgId: ' org-1 ', projectId: ' proj-1 ' })
  assert.equal(saved.name, '账号 1')
  assert.equal(saved.orgId, 'org-1')
  assert.equal(saved.projectId, 'proj-1')
  assert.equal(saved.hasKey, true)
  assert.ok(saved.id)
  assert.equal(secrets[`account-key:${saved.id}`], KEY_A)
  assert.equal(JSON.stringify(storage.accounts).includes(KEY_A), false)
  assert.equal(JSON.stringify(store.list()).includes(KEY_A), false)
  assert.equal('key' in store.list()[0], false)
  assert.equal(await store.keyOf(saved.id), KEY_A)
  assert.equal(await store.keyOf('没有这个号'), null)
})

test('加账号时该填的没填就拒绝，说清楚缺什么', async () => {
  const { host } = fakeStoreHost()
  const store = await Store.load(host)
  const reasons: string[] = []
  for (const input of [
    newAccount('  '),
    { ...newAccount('账号 1'), key: 'pasted with a space' },
    { ...newAccount('账号 1'), key: '' },
    { ...newAccount('账号 1'), orgId: '', projectId: '' }
  ]) {
    try {
      await store.saveAccount(input)
      reasons.push('没拒绝')
    } catch (error) {
      reasons.push((error as Error).message)
    }
  }
  assert.deepEqual(reasons, ['显示名不能为空', 'API Key 中不能含有空格，请检查是否复制有误', 'API Key 不能为空', '团队组织 ID 和团队项目 ID 均为必填项'])
  assert.deepEqual(store.list(), [])
})

test('改账号：不填 key 就不改，两个 ID 留空也保留旧的', async () => {
  const { host, secrets } = fakeStoreHost()
  const store = await Store.load(host)
  const saved = await store.saveAccount(newAccount('账号 1'))
  const renamed = await store.saveAccount({ id: saved.id, name: '主力号', key: undefined, orgId: '', projectId: '' })
  assert.equal(renamed.name, '主力号')
  assert.equal(renamed.id, saved.id)
  assert.equal(renamed.orgId, 'org-1')
  assert.equal(renamed.projectId, 'proj-1')
  assert.equal(secrets[`account-key:${saved.id}`], KEY_A)
  assert.equal(store.list().length, 1)
  // 表单里 key 清空了再保存，也不算改。
  await store.saveAccount({ id: saved.id, name: '主力号', key: '  ', orgId: '', projectId: '' })
  assert.equal(await store.keyOf(saved.id), KEY_A)
  assert.equal(store.list()[0].hasKey, true)
  // 填了新 key、新 ID 才换。
  const edited = await store.saveAccount({ id: saved.id, name: '主力号', key: KEY_B, orgId: 'org-2', projectId: 'proj-2' })
  assert.equal(edited.orgId, 'org-2')
  assert.equal(await store.keyOf(saved.id), KEY_B)
})

test('改一个不存在的账号会报错', async () => {
  const { host } = fakeStoreHost()
  const store = await Store.load(host)
  await assert.rejects(() => store.saveAccount({ id: '没有这个号', ...newAccount('账号 1') }), /未找到该账号/)
})

test('删账号：账号、key、额度快照一起删。删一个没有的不报错', async () => {
  const { host, secrets } = fakeStoreHost()
  const store = await Store.load(host)
  const a = await store.saveAccount(newAccount('账号 1'))
  const b = await store.saveAccount(newAccount('账号 2', KEY_B))
  await store.saveSnapshots({ [a.id]: { at: 1, ok: true, error: null, cards: null, cardsError: null, fiveHour: null, week: null, failures: 0, minutesLeft: null } })
  await store.removeAccount(a.id)
  assert.deepEqual(store.list().map((account) => account.id), [b.id])
  assert.deepEqual(Object.keys(secrets), [`account-key:${b.id}`])
  assert.deepEqual(Object.keys(store.snapshots()), [])
  await store.removeAccount('没有这个号')
  assert.equal(store.list().length, 1)
  assert.equal(await store.keyOf(a.id), null)
})

test('把一个号挪到最前面；已经在最前面时不写存储', async () => {
  const { host, storage } = fakeStoreHost()
  const store = await Store.load(host)
  const a = await store.saveAccount(newAccount('账号 1'))
  const b = await store.saveAccount(newAccount('账号 2', KEY_B))
  const c = await store.saveAccount(newAccount('账号 3'))
  await store.moveToFront(c.id)
  assert.deepEqual(store.list().map((account) => account.id), [c.id, a.id, b.id])
  const writesBefore = JSON.stringify(storage.accounts)
  await store.moveToFront(c.id)
  assert.equal(JSON.stringify(storage.accounts), writesBefore)
  await assert.rejects(() => store.moveToFront('没有这个号'), /未找到该账号/)
})

test('设置：只改填了的项，值夹进范围，存坏的也不至于打不开', async () => {
  const { host, storage } = fakeStoreHost()
  const store = await Store.load(host)
  assert.deepEqual(await store.saveSettings({ thresholdPercent: 0 }), { thresholdPercent: 1, pollSeconds: 60 })
  assert.deepEqual(await store.saveSettings({ pollSeconds: 100000 }), { thresholdPercent: 1, pollSeconds: 3600 })
  assert.deepEqual(await store.saveSettings({ pollSeconds: 30.6 }), { thresholdPercent: 1, pollSeconds: 31 })
  assert.deepEqual(storage.settings, { thresholdPercent: 1, pollSeconds: 31 })
  assert.deepEqual(normalizeSettings({ thresholdPercent: '20', pollSeconds: 'abc' }), { thresholdPercent: 20, pollSeconds: DEFAULT_SETTINGS.pollSeconds })
  assert.deepEqual(normalizeSettings('存坏了'), DEFAULT_SETTINGS)
  assert.deepEqual(normalizeSettings(null), DEFAULT_SETTINGS)
})

test('额度快照只留还在的号', async () => {
  const { host } = fakeStoreHost()
  const store = await Store.load(host)
  const a = await store.saveAccount(newAccount('账号 1'))
  const snapshot = { at: 1, ok: true, error: null, cards: null, cardsError: null, fiveHour: null, week: null, failures: 0, minutesLeft: null }
  await store.saveSnapshots({ '已经删掉的号': snapshot, [a.id]: snapshot })
  assert.deepEqual(Object.keys(store.snapshots()), [a.id])
})

test('旧版本存的重置卡读出来当没查过（两档各几张的、有到期时刻但没有卡片编号的）；现在的写法原样恢复', async () => {
  const { host, storage } = fakeStoreHost()
  const first = await Store.load(host)
  const a = await first.saveAccount(newAccount('账号 1'))
  const b = await first.saveAccount(newAccount('账号 2', KEY_B))
  const c = await first.saveAccount(newAccount('账号 3', 'fake-key-cccccccccccccccc'))
  const base = { at: 7, ok: true, error: null, cardsError: null, fiveHour: null, week: null, failures: 0, minutesLeft: null }
  const saved = { tier: 'fiveHour' as const, expiresAt: 99, recordId: 7, grantType: 'DIRECT' }
  await first.saveSnapshots({ [a.id]: { ...base, cards: [saved] } })
  // 另外两个号的快照是旧版本写的，直接往存储里放一份。
  const written = storage.snapshots as Record<string, unknown>
  written[b.id] = { ...base, cards: { fiveHour: 1, week: 0 } }
  written[c.id] = { ...base, cards: [{ tier: 'fiveHour', expiresAt: 99 }] }
  const again = await Store.load(host)
  assert.deepEqual(again.snapshots()[a.id]?.cards, [saved])
  // 旧的那种用不了（后一种没有每张卡的编号，面板上的“使用”点不了），当没查过；下一轮查完就是新的了。额度的其他部分照旧。
  assert.equal(again.snapshots()[b.id]?.cards, null)
  assert.equal(again.snapshots()[c.id]?.cards, null)
  assert.equal(again.snapshots()[c.id]?.ok, true)
  assert.equal(again.snapshots()[c.id]?.at, 7)
})

test('重新打开能恢复账号、设置和额度；key 丢了就显示没有 key', async () => {
  const { host, secrets } = fakeStoreHost()
  const first = await Store.load(host)
  const a = await first.saveAccount(newAccount('账号 1'))
  await first.saveAccount(newAccount('账号 2', KEY_B))
  await first.saveSettings({ thresholdPercent: 25, pollSeconds: 120 })
  await first.saveSnapshots({ [a.id]: { at: 7, ok: false, error: '连接智谱超时', cards: null, cardsError: null, fiveHour: null, week: null, failures: 2, minutesLeft: null } })
  // 第二个号的 key 没了（比如加密存储被清过）。
  delete secrets[`account-key:${first.list()[1].id}`]
  const again = await Store.load(host)
  const list = again.list()
  assert.equal(list.length, 2)
  assert.equal(list[0].name, '账号 1')
  assert.equal(list[0].hasKey, true)
  assert.equal(list[1].hasKey, false)
  assert.equal(await again.keyOf(a.id), KEY_A)
  assert.deepEqual(again.settings(), { thresholdPercent: 25, pollSeconds: 120 })
  assert.equal(again.snapshots()[a.id]?.error, '连接智谱超时')
})

test('存的数据坏了也能打开；加密存储用不了时加账号会报错，不留下半个账号', async () => {
  const { host, storage, secrets } = fakeStoreHost()
  storage.accounts = [{ id: 'a', name: '账号 a', orgId: 'o', projectId: 'p' }, { name: '没有 id' }, '不是对象']
  storage.settings = [1, 2]
  storage.snapshots = [1, 2]
  secrets['account-key:a'] = KEY_A
  const store = await Store.load(host)
  assert.equal(store.list().length, 1)
  assert.equal(store.list()[0].hasKey, true)
  assert.deepEqual(store.settings(), DEFAULT_SETTINGS)
  assert.deepEqual(store.snapshots(), {})
  const fresh = fakeStoreHost()
  const unavailable = () => Promise.reject(new Error('加密存储打不开'))
  const broken = await Store.load({
    storage: fresh.host.storage,
    secrets: { get: unavailable, set: unavailable, delete: async () => undefined }
  })
  assert.deepEqual(broken.list(), [])
  await assert.rejects(() => broken.saveAccount(newAccount('账号 1')), /加密存储打不开/)
  assert.deepEqual(broken.list(), [])
})

test('同时存两个账号不会互相覆盖', async () => {
  const { host } = fakeStoreHost()
  const store = await Store.load(host)
  await Promise.all([store.saveAccount(newAccount('账号 1')), store.saveAccount(newAccount('账号 2', KEY_B)), store.saveAccount(newAccount('账号 3'))])
  assert.deepEqual(store.list().map((account) => account.name), ['账号 1', '账号 2', '账号 3'])
})
