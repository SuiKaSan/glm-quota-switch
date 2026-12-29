// 读写 Claude Code 的两个配置文件：读、原样备份、换内容时不出半截、保持原来的写法。
// 文件里可能有密钥，所以这里抛出的错只说做不成什么，不带文件内容，也不带文件在磁盘上的完整路径。
import { chmodSync, copyFileSync, existsSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

/** 备份接在原文件名后面的后缀。 */
export const BACKUP_SUFFIX = '.before-glm-quota-switch'

/** 读进来的一个 JSON 文件：原样的一段文字，和它解析出来的对象。 */
export interface TextFile {
  path: string
  text: string
  json: unknown
}

/** 写之前发现文件已经被别的程序改过了。调用的人拿新的内容重来。 */
export class FileChanged extends Error {
  /** instanceof 在转译以后靠不住，认这个字段。 */
  readonly fileChanged = true
  constructor(readonly path: string) {
    super(`${basename(path)} 在修改过程中被其他程序改动`)
  }
}

export function isFileChanged(error: unknown): boolean {
  return (error as { fileChanged?: unknown } | null)?.fileChanged === true
}

/** 系统报的错里带着文件的完整路径，写给人看时只留错误码（EACCES、EPERM 这些）。 */
function describe(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code
  if (typeof code === 'string' && code) return code
  const text = error instanceof Error ? error.message : String(error)
  return text.split('\n')[0].slice(0, 200)
}

/**
 * 解析一段 JSON。失败时的错只说第几行附近有问题，不带内容：
 * 解析器给的报错里带着文件内容的一小段，配置文件里那一小段可能就是密钥。
 */
export function parseJson(text: string, path: string): unknown {
  const body = text.replace(/^\uFEFF/, '')
  try {
    return JSON.parse(body)
  } catch (error) {
    const position = /position (\d+)/.exec(error instanceof Error ? error.message : '')?.[1]
    const where = position === undefined ? '' : `，第 ${body.slice(0, Number(position)).split('\n').length} 行附近`
    throw new Error(`${basename(path)} 的内容不是合法的 JSON${where}`)
  }
}

function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** 读一个 JSON 文件。文件不存在返回 null；读不了或者内容不是 JSON 时抛错。 */
export function readJsonFile(path: string): TextFile | null {
  let text: string
  try {
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`无法读取 ${basename(path)}（${describe(error)}）`)
  }
  return { path, text, json: parseJson(text, path) }
}

/** 文件最后一次被改的时刻和大小，拼成一串。文件不在返回 null。盯文件时先比它，没变就不用读。 */
export function stamp(path: string): string | null {
  try {
    const info = statSync(path)
    return `${info.mtimeMs}:${info.size}`
  } catch {
    return null
  }
}

/** 照原文件的习惯把对象写成一串文字：缩进、换行符、末尾有没有换行，都跟着它。 */
export function stringifyLike(json: unknown, like: TextFile): string {
  const indent = /^\{\r?\n([ \t]+)\S/.exec(like.text)?.[1] ?? '  '
  const newline = like.text.includes('\r\n') ? '\r\n' : '\n'
  const body = JSON.stringify(json, null, indent).replace(/\n/g, newline)
  return /\r?\n\s*$/.test(like.text) ? body + newline : body
}

/** 写到同目录的临时文件，再改名顶替原来的。别的程序不会读到写了一半的内容。 */
export async function writeAtomic(path: string, text: string): Promise<void> {
  const tmp = `${path}.glm-quota-switch.tmp`
  try {
    writeFileSync(tmp, text, 'utf8')
    // 权限跟原来的文件一样。
    try {
      chmodSync(tmp, statSync(path).mode & 0o777)
    } catch {
      // 原文件已经不在了，或者系统不让改权限，都不碍事。
    }
    let lastError: unknown
    // 杀毒软件、编辑器会短暂地占着文件，占着的时候改名不成，稍等再试。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        renameSync(tmp, path)
        return
      } catch (error) {
        lastError = error
        await new Promise((resolve) => setTimeout(resolve, 40))
      }
    }
    throw lastError
  } catch (error) {
    try {
      unlinkSync(tmp)
    } catch {
      // 临时文件已经不在了。
    }
    throw new Error(`无法写入 ${basename(path)}（${describe(error)}）`)
  }
}

/**
 * 把文件换成改过的内容。expect 是改动所依据的那一串原文，动手前再看一眼：
 * 文件已经不是它了就停下。Claude Code 会随时改写 ~/.claude.json，这样不会盖掉它刚写的东西。
 */
export async function replaceFile(path: string, text: string, expect: string): Promise<void> {
  if (readOrNull(path) !== expect) throw new FileChanged(path)
  await writeAtomic(path, text)
}

/** 两个 JSON 对象顶层是不是同一组键。只改文件里某几个字段时，顶层不该多出键来，也不该少。 */
function sameKeys(a: unknown, b: unknown): boolean {
  const left = a !== null && typeof a === 'object' && !Array.isArray(a) ? Object.keys(a).sort() : null
  const right = b !== null && typeof b === 'object' && !Array.isArray(b) ? Object.keys(b).sort() : null
  return left !== null && right !== null && left.length === right.length && left.every((key, index) => key === right[index])
}

/**
 * 读一个 JSON 文件、改、写回，写完核对。
 * 写的途中文件被别的程序改了，就拿新的内容重来，最多三次。
 * 写完读一遍，核对不上就改回原样再报错，不留一份不知道什么样的配置。
 * 核对两件事：顶层的键没多也没少，以及调用的人关心的字段对得上。
 * label 是写给人看的文件名。
 */
export async function rewriteJsonFile(
  path: string,
  label: string,
  change: (file: TextFile) => unknown,
  verify: (json: unknown) => boolean
): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const file = readJsonFile(path)
    if (!file) throw new Error(`${label} 不存在`)
    let same = false
    try {
      const next = change(file)
      // 对象没变就不用写，文件的时间戳不动。
      if (next === file.json) same = true
      else {
        const text = stringifyLike(next, file)
        if (text !== file.text) await replaceFile(path, text, file.text)
      }
    } catch (error) {
      if (isFileChanged(error)) continue
      throw error
    }
    const after = same ? file : readJsonFile(path)
    // 核对两件事：改完的文件顶层还是原来那几个键（没有把整个结构写坏），以及调用的人关心的字段。
    if (after && sameKeys(after.json, file.json) && verify(after.json)) return
    await writeAtomic(path, file.text)
    throw new Error(`${label} 写入后核对不一致，已恢复原样`)
  }
  throw new Error(`${label} 持续被其他程序修改，请稍后重试`)
}

/**
 * 改之前留一份原样备份，接在原文件名后面。已经有了就不动它。
 * text 是刚才读到的内容：备份必须是这一份。拷完对不上，说明文件在这一瞬间被改了，
 * 备份不算数，删掉它，抛 FileChanged 让调用的人拿新的内容重来。
 */
export function backupOnce(path: string, text: string): void {
  const backup = path + BACKUP_SUFFIX
  if (existsSync(backup)) return
  try {
    copyFileSync(path, backup)
  } catch (error) {
    throw new Error(`备份 ${basename(path)} 失败（${describe(error)}）`)
  }
  const copied = readOrNull(backup)
  if (copied === text) return
  try {
    unlinkSync(backup)
  } catch {
    // 没删掉也不要紧，下一次 copyFileSync 会盖掉它。
  }
  if (copied === null) throw new Error(`备份 ${basename(path)} 失败（备份文件为空）`)
  throw new FileChanged(path)
}
