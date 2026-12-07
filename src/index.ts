import type { Context, Session } from 'koishi'
import type { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import { exec } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import { stripVTControlCharacters } from 'node:util'
import iconv from 'iconv-lite'
import { h, Schema, Time } from 'koishi'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export interface Config {
  cwd: string
  shell?: string
  encoding: string
  timeout: number
  stream: boolean
  verbose: boolean
}

export const Config: Schema<Config> = Schema.object({
  cwd: Schema.string().description('工作路径。').default(''),
  shell: Schema.string().description('运行命令的程序。'),
  encoding: Schema.string().description('输出内容编码。').default('utf8'),
  timeout: Schema.number().description('最长运行时间。').default(Time.minute),
  stream: Schema.boolean().description('使用流式输出。').default(false),
  verbose: Schema.boolean().description('输出详细信息。').default(false),
})

export interface State extends Config {
  command: string
  output: string
  code?: number | null
  signal?: NodeJS.Signals | null
  timeUsed?: number
}

export interface SpawnRecord {
  child: ChildProcess
  command: string
  cwd: string
  shell?: string
  startedAt: number
  session: Session
}

export const name = 'spawn-pro'

export function apply(ctx: Context, config: Config) {
  ctx.i18n.define('en-US', enUS)
  ctx.i18n.define('zh-CN', zhCN)

  // 同一会话的 spawn 记录，按启动顺序排列；-k 终止最新一个。
  const spawns = new Map<string, SpawnRecord[]>()

  const command = ctx.command('exec [command:rawtext]', { authority: 4 })
    .option('encoding', '--encoding <encoding>')
    .option('stream', '-s')
    .option('verbose', '-v')
    .option('stdout', '-1')
    .option('stderr', '-2')
    .option('kill', '-k [pid:natural]')

  command.action(async ({ session, options = {} }, command) => {
    if (!session)
      return

    if (options.kill != null) {
      const pid = options.kill > 0 ? options.kill : undefined
      const records = spawns.get(session.cid)
      const record = pid
        ? records?.find(record => record.child.pid === pid)
        : records?.[records.length - 1]
      const target = pid ?? record?.child.pid

      let message: string
      if (!target) {
        message = session.text('.no-process')
      }
      else {
        try {
          if (pid)
            process.kill(pid)
          else
            record!.child.kill()
          message = session.text('.killed', record ?? { child: { pid: target } })
          if (records && record) {
            // 立即移除记录：子进程可能还有后代占着 stdio，close 事件会延迟
            records.splice(records.indexOf(record), 1)
            if (!records.length) spawns.delete(session.cid)
          }
        }
        catch {
          message = session.text('.kill-failed', record ?? { child: { pid: target } })
        }
      }

      if (!command)
        return message
      await session.send(message)
    }

    if (!command)
      return session.text('.expect-input')

    if (!('stdout' in options) && !('stderr' in options))
      options.stdout = options.stderr = true

    const state: State = Object.assign({}, config, options, {
      command,
      output: '',
      cwd: path.resolve(ctx.baseDir, config.cwd),
    })

    let elements = session.i18n('.started', state)
    if (state.stream)
      elements = [h('stream', ...elements, h('br'), h('br'))]
    state.verbose && await session.send(elements)

    let lastPromise = Promise.resolve([] as string[])
    const sendQueued = (fragment: h.Fragment): Promise<string[]> =>
      (lastPromise = lastPromise.then(() => session.send(fragment)))

    const start = Date.now()
    const child = exec(command, {
      cwd: state.cwd,
      windowsHide: true,
      timeout: state.timeout,
      shell: state.shell,
      encoding: 'buffer',
    })
    spawns.set(session.cid, [...spawns.get(session.cid) ?? [], {
      child,
      command,
      cwd: state.cwd,
      shell: state.shell,
      startedAt: start,
      session,
    }])

    const onData = (fd: 'stdout' | 'stderr') => (buffer: Buffer) => {
      let content = iconv.decode(buffer, state.encoding)
      content = stripVTControlCharacters(content)
      // TODO: support color
      content = session.text('.chunk', { content, fd })
      state.output += content
      state.stream && sendQueued(h('stream', content))
    }
    options.stdout && child.stdout?.on('data', onData('stdout'))
    options.stderr && child.stderr?.on('data', onData('stderr'))
    await new Promise((resolve) => {
      child.on('close', (code, signal) => {
        const records = spawns.get(session.cid)
        if (records) {
          const index = records.findIndex(record => record.child === child)
          if (index >= 0) records.splice(index, 1)
          if (!records.length) spawns.delete(session.cid)
        }
        state.code = code
        state.signal = signal
        state.timeUsed = Date.now() - start
        let elements = session.i18n('.finished', state)
        if (state.stream)
          elements = [h('stream', { done: true }, h('br'), ...elements)]
        sendQueued(elements).then(resolve)
      })
    })
  })

  ctx.command('exec.list', { authority: 4 }).action(({ session }) => {
    if (!session)
      return
    const records = spawns.get(session.cid)
    if (!records?.length)
      return session.text('.empty')
    return [
      session.text('.header', records),
      ...records.map((record, index) => session.text('.item', {
        index: index + 1,
        pid: record.child.pid,
        command: record.command,
        elapsed: ((Date.now() - record.startedAt) / 1000).toFixed(1),
      })),
      session.text('.footer', records),
    ].join('\n')
  })
}
