// 从 CC Switch 的数据库读账号。测试里现建一个临时库，不碰真的。
import { assert, test } from 'orca/testing'
import { parseProvider, readCcSwitch } from './ccswitch'
import { ccSwitchConfig, ccSwitchMeta, makeCcSwitchDb } from './test-helpers'

/** 都是测试用的假 key。 */
const KEY_A = 'fake-key-aaaaaaaaaaaaaaaa'
const KEY_B = 'fake-key-bbbbbbbbbbbbbbbb'
const KEY_C = 'fake-key-cccccccccccccccc'

test('认得出智谱团队版的号，读出 key 和两个 ID', async () => {
  assert.deepEqual(parseProvider({ name: '  团队甲  ', settings_config: ccSwitchConfig(`  ${KEY_A}  `), meta: ccSwitchMeta(' org-a ', 'proj-a') }), {
    name: '团队甲',
    key: KEY_A,
    orgId: 'org-a',
    projectId: 'proj-a'
  })
})

test('不是智谱的、没 key 的、JSON 坏了的都不算；是智谱但缺 ID 的单独标出来', async () => {
  assert.equal(parseProvider({ settings_config: ccSwitchConfig(KEY_A, 'https://api.anthropic.com'), meta: ccSwitchMeta('o', 'p') }), undefined)
  assert.equal(parseProvider({ settings_config: ccSwitchConfig(''), meta: ccSwitchMeta('o', 'p') }), undefined)
  assert.equal(parseProvider({ settings_config: '{ 坏掉的', meta: '{}' }), undefined)
  assert.equal(parseProvider({ settings_config: '{}', meta: '{ 坏掉的' }), undefined)
  assert.equal(parseProvider({ settings_config: ccSwitchConfig(KEY_A), meta: ccSwitchMeta('org-a', '') }), 'missing-ids')
  assert.equal(parseProvider({ settings_config: ccSwitchConfig(KEY_A) }), 'missing-ids')
})

test('名字没填、只有空格、或者不是文字，都当作空的', async () => {
  const row = (name: unknown): unknown => parseProvider({ name, settings_config: ccSwitchConfig(KEY_A), meta: ccSwitchMeta('o', 'p') })
  assert.deepEqual(row(undefined), { name: '', key: KEY_A, orgId: 'o', projectId: 'p' })
  assert.deepEqual(row('   '), { name: '', key: KEY_A, orgId: 'o', projectId: 'p' })
  assert.deepEqual(row(42), { name: '', key: KEY_A, orgId: 'o', projectId: 'p' })
})

test('只读 Claude 这一类里智谱的号，按 CC Switch 面板上的顺序', async () => {
  const db = makeCcSwitchDb([
    { id: 'p2', name: '团队乙', sortIndex: 0, settingsConfig: ccSwitchConfig(KEY_B), meta: ccSwitchMeta('org-b', 'proj-b') },
    { id: 'p3', sortIndex: 1, settingsConfig: ccSwitchConfig(KEY_C), meta: '{}' },
    { id: 'p1', name: '团队甲', sortIndex: 2, settingsConfig: ccSwitchConfig(KEY_A), meta: ccSwitchMeta('org-a', 'proj-a') },
    { id: 'p4', sortIndex: 3, settingsConfig: ccSwitchConfig('sk-ant-fake', 'https://api.anthropic.com'), meta: ccSwitchMeta('o', 'p') },
    { id: 'p5', appType: 'codex', sortIndex: 0, settingsConfig: ccSwitchConfig(KEY_A), meta: ccSwitchMeta('org-a', 'proj-a') },
    { id: 'p6', sortIndex: 4, settingsConfig: '{ 坏掉的', meta: '{}' }
  ])
  try {
    assert.deepEqual(readCcSwitch(db.file), {
      providers: [
        { name: '团队乙', key: KEY_B, orgId: 'org-b', projectId: 'proj-b' },
        { name: '团队甲', key: KEY_A, orgId: 'org-a', projectId: 'proj-a' }
      ],
      missingIds: 1
    })
  } finally {
    db.close()
  }
})

test('CC Switch 没装（文件不在）就当没有，不报错', async () => {
  assert.deepEqual(readCcSwitch('Z:/没有这个目录/cc-switch.db'), { providers: [], missingIds: 0 })
})
