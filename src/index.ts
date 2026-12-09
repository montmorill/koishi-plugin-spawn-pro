import type { Context, Session } from 'koishi'
import type { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import type { Element } from './ansi'
import { exec } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import iconv from 'iconv-lite'
import { h, Schema, Time } from 'koishi'
import type { Profile } from './ansi'
import { AnsiRenderer, PROFILES, hasVisibleText } from './ansi'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

export interface Config {
  // 执行环境
  cwd: string
  shell?: string
  encoding: string
  timeout: number
  // 输出
  stream: boolean
  screen: boolean
  mono: boolean
  profile: Profile
  verbose: boolean
}

export const Config: Schema<Config> = Schema.object({
  // 执行环境
  cwd: Schema.string().default(''),
  shell: Schema.string(),
  encoding: Schema.string().default('utf8'),
  timeout: Schema.number().default(Time.minute),
  // 输出
  stream: Schema.boolean().default(false),
  screen: Schema.boolean().default(false),
  profile: Schema.union(PROFILES.map(mode => Schema.const(mode))).default('desktop'),
  mono: Schema.boolean().default(false),
  verbose: Schema.boolean().default(false),
}).i18n({
  'en-US': enUS._config,
  'zh-CN': zhCN._config,
})

export interface State extends Config {
  command: string
  output: Element[]
  hasOutput: boolean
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
    .option('encoding', '--encoding <name:string>')
    .option('stream', '-s')
    .option('stream', '-S', { value: false })
    .option('screen', '-n')
    .option('screen', '-N', { value: false })
    .option('profile', '-p <mode:string>', { type: PROFILES })
    .option('profile', '-D, --desktop', { value: 'desktop' })
    .option('profile', '-C, --common', { value: 'common' })
    .option('profile', '-M, --mobile', { value: 'mobile' })
    .option('mono', '-m')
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
      output: [],
      hasOutput: false,
      cwd: path.resolve(ctx.baseDir, config.cwd),
    })
    // 终端模拟需要拿到完整输出，优先于流式输出。
    const screen = state.screen
    state.stream = state.stream && !screen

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

    const ansi = new AnsiRenderer({ screen, mono: state.mono, profile: state.profile })
    const decoders = {
      stdout: iconv.getDecoder(state.encoding),
      stderr: iconv.getDecoder(state.encoding),
    }
    const receive = (fd: 'stdout' | 'stderr', text: string) => {
      const content = session.i18n('.chunk', { content: ansi.feed(text), fd })
      if (!content.length)
        return
      state.output.push(...content)
      state.stream && sendQueued(h('stream', ...content))
    }
    // 流式帧各自独立渲染，必须按整行发送，否则一行会被拆进两个消息。
    const buffers = { stdout: '', stderr: '' }
    const push = (fd: 'stdout' | 'stderr', text: string) => {
      if (!state.stream) {
        receive(fd, text)
        return
      }
      buffers[fd] += text
      const index = buffers[fd].lastIndexOf('\n')
      if (index < 0)
        return
      const complete = buffers[fd].slice(0, index + 1)
      buffers[fd] = buffers[fd].slice(index + 1)
      receive(fd, complete)
    }
    const onData = (fd: 'stdout' | 'stderr') => (buffer: Buffer) => push(fd, decoders[fd].write(buffer))
    options.stdout && child.stdout?.on('data', onData('stdout'))
    options.stderr && child.stderr?.on('data', onData('stderr'))
    return new Promise<h.Fragment | undefined>((resolve) => {
      child.on('close', (code, signal) => {
        const records = spawns.get(session.cid)
        if (records) {
          const index = records.findIndex(record => record.child === child)
          if (index >= 0) records.splice(index, 1)
          if (!records.length) spawns.delete(session.cid)
        }
        for (const fd of ['stdout', 'stderr'] as const) {
          const rest = (state.stream ? buffers[fd] : '') + (decoders[fd].end() ?? '')
          if (rest) receive(fd, rest)
        }
        state.code = code
        state.signal = signal
        state.timeUsed = Date.now() - start
        // 有光标移动、擦除等序列时，增量输出已经不可靠，用最终屏幕代替。
        if (ansi.screen && ansi.advanced)
          state.output = ansi.render()
        state.hasOutput = hasVisibleText(state.output)
        // 非流式、非 verbose 时不直接发送，把输出作为指令返回值交给调用方（如 pipe）。
        if (!state.stream && !state.verbose)
          return resolve(state.hasOutput ? state.output : '')
        let elements = session.i18n('.finished', state)
        if (state.stream)
          elements = [h('stream', { done: true }, h('br'), ...elements)]
        sendQueued(elements).then(() => resolve(undefined))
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
