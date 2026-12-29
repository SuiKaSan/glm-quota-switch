// 读写配置文件的底层：备份、不出半截的写入、保持原来的写法、写前核对。都在临时目录里试。
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { BACKUP_SUFFIX, backupOnce, isFileChanged, parseJson, readJsonFile, replaceFile, rewriteJsonFile, stamp, stringifyLike } from './configfiles'

/** 一个临时目录和里面的一个文件，每个测试自己一个，用完删掉。 */
function scratch(text = '{\n  "a": 1\n}\n'): { dir: string; path: string; text: (value: string) => string; read: () => string; close: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'glm-quota-switch-files-'))
  const path = join(dir, 'config.json')
  writeFileSync(path, text)
  return {
    dir,
    path,
    text: (value) => {
      writeFileSync(path, value)
      return value
    },
    read: () => readFileSync(path, 'utf8'),
    close: () => rmSync(dir, { recursive: true, force: true })
  }
}

test('读 JSON 文件：文件不在是 null；读不了、不是 JSON 时报错，错里不带文件内容', () => {
  const file = scratch()
  try {
    assert.equal(readJsonFile(join(file.dir, '没有这个文件.json')), null)
    assert.deepEqual(readJsonFile(file.path), { path: file.path, text: file.read(), json: { a: 1 } })
    // 带 BOM 的也认。
    file.text('\uFEFF{"a": 2}')
    assert.deepEqual(readJsonFile(file.path)?.json, { a: 2 })
    file.text('{"token": "SECRET-WORD-123", oops}')
    assert.throws(
      () => readJsonFile(file.path),
      (error: unknown) => {
        assert.match((error as Error).message, /不是合法的 JSON/)
        assert.equal((error as Error).message.includes('SECRET-WORD-123'), false)
        return true
      }
    )
    // 空文件也不是 JSON。
    file.text('')
    assert.throws(() => readJsonFile(file.path), /不是合法的 JSON/)
    assert.throws(() => parseJson('SECRET-WORD-123', 'x.json'), (error: unknown) => !(error as Error).message.includes('SECRET-WORD-123'))
  } finally {
    file.close()
  }
})

test('写回去时照原文件的写法：缩进、换行符、末尾有没有换行', () => {
  const like = (text: string) => ({ path: 'x', text, json: {} })
  assert.equal(stringifyLike({ a: 1, b: [1, 2] }, like('{\r\n    "a": 0\r\n}')), '{\r\n    "a": 1,\r\n    "b": [\r\n        1,\r\n        2\r\n    ]\r\n}')
  assert.equal(stringifyLike({ a: 1 }, like('{\n\t"a": 0\n}\n')), '{\n\t"a": 1\n}\n')
  // 原来挤在一行的，按两格缩进写。
  assert.equal(stringifyLike({ a: 1 }, like('{"a":0}')), '{\n  "a": 1\n}')
})

test('换文件内容：换完目录里不留临时文件；文件在动手前被别的程序改了就停下', async () => {
  const file = scratch()
  try {
    const seen = file.read()
    // 读到以后，别的程序（Claude Code）把文件改了。
    file.text('{"a": 9}')
    await assert.rejects(replaceFile(file.path, '{"a": 2}', seen), (error: unknown) => isFileChanged(error))
    assert.equal(file.read(), '{"a": 9}')
    await replaceFile(file.path, '{"a": 2}', '{"a": 9}')
    assert.equal(file.read(), '{"a": 2}')
    assert.deepEqual(readdirSync(file.dir), ['config.json'])
  } finally {
    file.close()
  }
})

test('备份：只留第一次的那一份，之后不覆盖；拷的那一下文件变了就不算数', () => {
  const file = scratch()
  const backup = file.path + BACKUP_SUFFIX
  try {
    const first = file.read()
    backupOnce(file.path, first)
    assert.equal(readFileSync(backup, 'utf8'), first)
    file.text('{\n  "a": 2\n}\n')
    backupOnce(file.path, file.read())
    assert.equal(readFileSync(backup, 'utf8'), first)
    // 读到的内容和文件里现在的对不上：不备份，也不留半份。
    const other = join(file.dir, 'other.json')
    writeFileSync(other, '新内容')
    assert.throws(() => backupOnce(other, '旧内容'), (error: unknown) => isFileChanged(error))
    assert.equal(existsSync(other + BACKUP_SUFFIX), false)
  } finally {
    file.close()
  }
})

test('改一个 JSON 文件：改了以后核对；已经是想要的样子就不写，文件的时间不变', async () => {
  const file = scratch()
  try {
    await rewriteJsonFile(file.path, '配置', (file) => ({ ...(file.json as object), a: 2 }), (json) => (json as { a: number }).a === 2)
    assert.equal(file.read(), '{\n  "a": 2\n}\n')
    // 传进去的是解析好的对象，原样拿回来就什么都不做。
    const before = statSync(file.path).mtimeMs
    await new Promise((resolve) => setTimeout(resolve, 30))
    const waited = statSync(file.path).mtimeMs
    await rewriteJsonFile(file.path, '配置', (file) => file.json, () => true)
    assert.equal(statSync(file.path).mtimeMs, waited)
    assert.ok(waited >= before)
    assert.equal(stamp(file.path), `${statSync(file.path).mtimeMs}:${statSync(file.path).size}`)
    assert.equal(stamp(join(file.dir, '没有')), null)
  } finally {
    file.close()
  }
})

test('改到一半文件被别的程序改了：拿新的内容重来，不盖掉它刚写的', async () => {
  const file = scratch()
  try {
    let attempts = 0
    await rewriteJsonFile(
      file.path,
      '配置',
      (current) => {
        attempts += 1
        if (attempts === 1) {
          // 刚读完，别的程序往文件里写了一项。
          file.text('{\n  "a": 1,\n  "theirs": true\n}\n')
        }
        return { ...(current.json as object), a: 2 }
      },
      (json) => (json as { a?: number }).a === 2
    )
    assert.equal(attempts, 2)
    assert.deepEqual(JSON.parse(file.read()), { a: 2, theirs: true })
  } finally {
    file.close()
  }
})

test('写进去核对不上：改回原样再报错；一直被改就停下', async () => {
  const file = scratch()
  try {
    await assert.rejects(
      rewriteJsonFile(file.path, '配置', (current) => ({ ...(current.json as object), b: 2 }), () => false),
      /配置 写入后核对不一致，已恢复原样/
    )
    assert.equal(file.read(), '{\n  "a": 1\n}\n')
    // 调用的人关心的字段对上了，可是顶层多出一个键、少了一个键：也算写坏了，改回原样。
    for (const broken of [(current: { json: unknown }) => ({ wrapped: current.json }), () => ({})]) {
      await assert.rejects(
        rewriteJsonFile(file.path, '配置', broken, () => true),
        (error: unknown) => {
          assert.match((error as Error).message, /写入后核对不一致，已恢复原样/)
          return true
        }
      )
      assert.equal(file.read(), '{\n  "a": 1\n}\n')
    }
    let attempts = 0
    await assert.rejects(
      rewriteJsonFile(
        file.path,
        '配置',
        (current) => {
          attempts += 1
          // 每次刚读完，别的程序就把文件改了。
          file.text(`{"a": ${attempts}}`)
          return { ...(current.json as object), mine: attempts }
        },
        () => true
      ),
      /配置 持续被其他程序修改，请稍后重试/
    )
    assert.equal(attempts, 3)
    assert.equal(file.read(), '{"a": 3}')
  } finally {
    file.close()
  }
})

test('文件不让写时报错，不留下临时文件', async () => {
  const file = scratch()
  try {
    // Windows 上只读的文件换不掉；别的系统上只读的目录里建不了文件。
    const target = process.platform === 'win32' ? file.path : file.dir
    chmodSync(target, 0o500)
    try {
      await assert.rejects(
        rewriteJsonFile(file.path, '配置', (current) => ({ ...(current.json as object), b: 2 }), () => true),
        (error: unknown) => {
          // 错里只说写不了哪个文件、系统给的原因，不带文件内容。
          assert.match((error as Error).message, /无法写入 .*config\.json（/)
          return true
        }
      )
    } finally {
      chmodSync(target, 0o700)
    }
    assert.equal(JSON.parse(file.read()).a, 1)
    assert.equal(readdirSync(file.dir).some((name) => name.includes('.tmp')), false)
  } finally {
    file.close()
  }
})
