import { describe, expect, it } from 'vitest'
import {
  isProcessAlive,
  parseLockHolder,
  serializeLockHolder,
} from '../src/host/runtime.ts'

// 数据目录锁的判定契约：Windows 上不能只信 process.kill——它对进程表里已经没有
// 的 PID 也会抛 EPERM，把它当作“存活”会让崩溃实例的锁文件把后续每次启动都挡在
// 门外（现场表现就是“另一个工作台正在使用该数据目录 (PID 52364)”）。Windows 链路
// 必须先用 tasklist 确认 PID 存在，再用命令行确认它仍是工作台；任何查不清的情况
// 一律按“已退出”处理，宁可覆盖锁，也不能把工作台永久锁死。
//
// 这些用例只驱动注入的只读查询，不真正 kill 任何进程，也不依赖本机现有进程。

/** 一个与工作台无关的 Windows 命令行。 */
const OTHER_PROGRAM = String.raw`C:\Windows\System32\notepad.exe`

/** 工作台的典型命令行：从安装目录里的 bin.js 启动。 */
const WORKBENCH = String.raw`node C:\dsh-workstation\app\bin.js --profile workstation`

/** 收集 warn 文本的测试替身，用来断言“误判时一定留下了线索”。 */
function warnings(): { readonly messages: string[]; readonly warn: (message: string) => void } {
  const messages: string[] = []
  const warn = (message: string): void => {
    messages.push(message)
  }
  return { messages, warn }
}

describe('isProcessAlive on Windows', () => {
  it('treats a PID that tasklist cannot find as gone', () => {
    // 回归用例：52364 早已不存在，旧实现因为 process.kill 抛 EPERM 把它当成存活。
    // Windows 链路只看注入的查询，signal 根本不会被调用，所以这里让它直接报错。
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'win32',
      warn: seen.warn,
      query: () => ({ status: 'gone' }),
      signal: () => {
        throw new Error('Windows 判断不得回退到 process.kill')
      },
    })
    expect(alive).toBe(false)
    expect(seen.messages).toEqual([])
  })

  it('rejects a live PID whose command line belongs to another program', () => {
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'win32',
      warn: seen.warn,
      query: () => ({ status: 'alive', commandLine: OTHER_PROGRAM }),
    })
    expect(alive).toBe(false)
    expect(seen.messages).toHaveLength(1)
    expect(seen.messages[0]).toContain('PID 复用')
  })

  it('accepts a live PID running bin.js', () => {
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'win32',
      warn: seen.warn,
      query: () => ({ status: 'alive', commandLine: WORKBENCH }),
    })
    expect(alive).toBe(true)
    expect(seen.messages).toEqual([])
  })

  it('accepts a live PID whose command line names the installation, in any case', () => {
    // 命令行匹配不区分大小写：Windows 路径本身不区分大小写，用户也可能改安装目录名。
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'win32',
      warn: seen.warn,
      query: () => ({ status: 'alive', commandLine: String.raw`D:\DSH-Workstation\app\DSH.exe` }),
    })
    expect(alive).toBe(true)
    expect(seen.messages).toEqual([])
  })

  it('rejects a live PID whose command line cannot be read', () => {
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'win32',
      warn: seen.warn,
      query: () => ({ status: 'alive', commandLine: undefined }),
    })
    expect(alive).toBe(false)
    expect(seen.messages[0]).toContain('命令行不可读')
  })

  it('treats a failed tasklist query as not alive', () => {
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'win32',
      warn: seen.warn,
      query: () => ({ status: 'unknown', reason: 'tasklist 查询失败：spawn tasklist ENOENT' }),
    })
    expect(alive).toBe(false)
    expect(seen.messages[0]).toContain('无法确认')
  })

  it('treats a throwing query as not alive', () => {
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'win32',
      warn: seen.warn,
      query: () => {
        throw new Error('spawn tasklist ENOENT')
      },
    })
    expect(alive).toBe(false)
    expect(seen.messages[0]).toContain('查询抛出异常')
  })
})

describe('isProcessAlive elsewhere', () => {
  it('keeps an EPERM holder alive', () => {
    // 非 Windows 上 EPERM 仍是“存在但无权发信号”，必须继续视为存活。
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'linux',
      warn: seen.warn,
      signal: () => ({ status: 'alive', commandLine: undefined }),
    })
    expect(alive).toBe(true)
    expect(seen.messages).toEqual([])
  })

  it('treats ESRCH as gone', () => {
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'linux',
      warn: seen.warn,
      signal: () => ({ status: 'gone' }),
    })
    expect(alive).toBe(false)
    expect(seen.messages).toEqual([])
  })

  it('treats an unclassifiable signal failure as not alive', () => {
    const seen = warnings()
    const alive = isProcessAlive(52364, {
      platform: 'linux',
      warn: seen.warn,
      signal: () => ({ status: 'unknown', reason: 'process.kill(52364, 0) 失败：EINVAL' }),
    })
    expect(alive).toBe(false)
    expect(seen.messages[0]).toContain('无法确认')
  })
})

describe('data-directory marker', () => {
  it('round-trips the PID and the start time', () => {
    const text = serializeLockHolder(52364, '2026-12-10T14:36:00.000Z')
    expect(text).toBe('52364\n2026-12-10T14:36:00.000Z\n')
    expect(parseLockHolder(text)).toEqual({ pid: 52364, startedAt: '2026-12-10T14:36:00.000Z' })
  })

  it('reads the older marker that holds only the PID', () => {
    expect(parseLockHolder('52364\n')).toEqual({ pid: 52364 })
    expect(parseLockHolder('52364')).toEqual({ pid: 52364 })
  })

  it('reads a marker written with CRLF endings', () => {
    expect(parseLockHolder('52364\r\n2026-12-10T14:36:00.000Z\r\n'))
      .toEqual({ pid: 52364, startedAt: '2026-12-10T14:36:00.000Z' })
  })

  it('rejects markers that do not start with a positive integer PID', () => {
    for (const text of ['', '\n', '   ', 'abc', '0', '-1', '12.5', ' 52364abc']) {
      expect(parseLockHolder(text)).toBeUndefined()
    }
  })

  it('rejects a PID beyond the safe integer range', () => {
    expect(parseLockHolder('99999999999999999999')).toBeUndefined()
  })
})
