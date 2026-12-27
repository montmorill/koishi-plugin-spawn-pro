import type { Context, Session } from 'koishi'
import type { Buffer } from 'node:buffer'
import type { ChildProcess } from 'node:child_process'
import type { Element, Profile } from './ansi'
import { exec } from 'node:child_process'
import path from 'node:path'
import process from 'node:process'
import iconv from 'iconv-lite'
import { h, Schema, Time } from 'koishi'
import { AnsiRenderer, hasVisibleText, MAX_COLUMNS, MAX_LINES, PROFILES, TAB_SIZE } from './ansi'
import enUS from './locales/en-US.yml'
import zhCN from './locales/zh-CN.yml'

// 流式快照（-s -n）的切帧参数：光标定位后的静默、纯输出的静默、最小发送间隔（毫秒）。
const FRAME_QUIET = 30
const FRAME_IDLE = 80
const FRAME_INTERVAL = 200

export interface Config {
  cwd: string
  shell?: string
  encoding: string
  timeout: number
  /** 流式快照：光标定位/擦除后的静默等待（毫秒）。 */
  frameQuiet: number
  /** 流式快照：纯文本输出后的静默等待（毫秒）。 */
  frameIdle: number
  /** 流式快照：两帧之间的最小发送间隔（毫秒）。 */
  frameInterval: number
  /** 制表符宽度（列）。 */
  tabSize: number
  /** 屏幕缓冲最多保留的行数，超出后滚动丢弃最旧的行。 */
  maxLines: number
  /** 屏幕模式每行最多记录的列数。 */
  maxColumns: number
}

export const Config: Schema<Config> = Schema.object({
  cwd: Schema.string().default(''),
  shell: Schema.string(),
  encoding: Schema.string().default('utf8'),
  timeout: Schema.number().default(Time.minute),
  frameQuiet: Schema.number().min(0).default(FRAME_QUIET),
  frameIdle: Schema.number().min(0).default(FRAME_IDLE),
  frameInterval: Schema.number().min(0).default(FRAME_INTERVAL),
  tabSize: Schema.number().min(1).max(64).step(1).default(TAB_SIZE),
  maxLines: Schema.number().min(1).step(1).default(MAX_LINES),
  maxColumns: Schema.number().min(1).step(1).default(MAX_COLUMNS),
}).i18n({
  'en-US': enUS._config,
  'zh-CN': zhCN._config,
})

export interface Option {
  stream?: boolean
  screen?: boolean
  mono?: boolean
  profile?: Profile
  /** 临时调试：每条输出行按 desktop / compat / compat 各渲染一次（无 pad / pad / 标尺）。 */
  profiles?: boolean
  verbose?: boolean
}

export interface State extends Config, Option {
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
    // 输出捕获
    .option('stdout', '-1')
    .option('stderr', '-2')
    .option('encoding', '--encoding <name:string>')
    // 渲染方式
    .option('stream', '-s')
    .option('screen', '-n')
    .option('mono', '-m')
    .option('profile', '-p <mode:string>', { type: PROFILES })
    .option('profile', '-D, --desktop', { value: 'desktop' })
    .option('profile', '-C, --compat', { value: 'compat' })
    .option('profile', '-M, --mobile', { value: 'mobile' })
    // 其他
    .option('verbose', '-v')
    .option('kill', '-k [pid:natural]')
    // 临时调试：每条输出行分别按 无 pad / pad / 标尺 渲染
    .option('profiles', '-P')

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
    // 临时调试：-P 按行重新渲染（无 pad / pad / 标尺），不走正常输出流程。
    const preview = Boolean(state.profiles)
    if (preview) {
      state.stream = false
      state.verbose = false
    }
    // 终端模拟 + 流式（-s -n）时按输出空档切帧，用 replace 原地刷新同一条消息。
    const screen = state.screen ?? false
    // QQ 流式消息只在私聊可用；群里 -s -n 会退化成「每帧一条消息」，按非流式处理。
    const live = state.stream && screen && session.isDirect
    if (screen && !live)
      state.stream = false

    // QQ 流式消息只能追加，已经发出去的前缀不能改；所以头部只发一次，
    // 之后每帧只追加当前屏幕（replace 会报 40111001）。
    let sentHeader = false
    let elements = session.i18n('.started', state)
    if (state.stream)
      elements = [h('stream', ...elements, h('br'))]
    if (state.verbose) {
      await session.send(elements)
      sentHeader = state.stream
    }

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

    // 终端模拟依赖等宽布局，开启 screen 时默认也启用 mono。
    const ansi = new AnsiRenderer({
      screen,
      mono: state.mono ?? screen,
      profile: state.profile,
      tabSize: state.tabSize,
      maxLines: state.maxLines,
      maxColumns: state.maxColumns,
    })
    let frameTimer: ReturnType<typeof setTimeout> | undefined
    let lastFrameAt = 0
    let lastFrame = ''
    let revisions = 0

    const flushFrame = () => {
      frameTimer = undefined
      if (!live)
        return
      const screenElements = ansi.render()
      const serialized = JSON.stringify(screenElements)
      if (serialized === lastFrame)
        return
      // 同一帧刷新太快时往后排，避免把 QQ 打成限流。
      const wait = state.frameInterval - (Date.now() - lastFrameAt)
      if (wait > 0) {
        frameTimer = setTimeout(flushFrame, wait)
        return
      }
      lastFrame = serialized
      lastFrameAt = Date.now()
      const children: h.Fragment[] = []
      if (!sentHeader) {
        children.push(...session.i18n('.started', state), h('br'))
        sentHeader = true
      }
      children.push(...screenElements)
      sendQueued(h('stream', {}, ...children))
    }

    const scheduleFrame = () => {
      if (!live)
        return
      // 刚出现过光标定位/擦除，说明程序正在重绘，空档可以短一点；纯文本给得宽一些。
      const quiet = ansi.revisions !== revisions ? state.frameQuiet : state.frameIdle
      revisions = ansi.revisions
      if (frameTimer)
        clearTimeout(frameTimer)
      frameTimer = setTimeout(flushFrame, quiet)
    }

    const decoders = {
      stdout: iconv.getDecoder(state.encoding),
      stderr: iconv.getDecoder(state.encoding),
    }
    // -P 需要按行重新渲染，先把原始输出攒起来。
    const captured: string[] = []
    const receive = (fd: 'stdout' | 'stderr', text: string) => {
      if (preview) {
        captured.push(text)
        return
      }
      const fed = ansi.feed(text)
      if (live) {
        scheduleFrame()
        return
      }
      const content = session.i18n('.chunk', { content: fed, fd })
      if (!content.length)
        return
      state.output.push(...content)
      state.stream && sendQueued(h('stream', ...content))
    }
    // 流式帧各自独立渲染，必须按整行发送，否则一行会被拆进两个消息。
    const buffers = { stdout: '', stderr: '' }
    const push = (fd: 'stdout' | 'stderr', text: string) => {
      if (!state.stream || live) {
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
        // -P：每一行依次用 desktop（无 pad）、compat（pad）、compat（标尺）渲染。
        if (preview) {
          const order: Profile[] = ['desktop', 'compat', 'compat']
          const sections: Element[] = []
          const lines = captured.join('').split(/\r?\n/)
          lines.forEach((line, index) => {
            if (index)
              sections.push(h.text('\n'))
            const renderer = new AnsiRenderer({ screen: false, mono: true, profile: order[index % order.length], tabSize: state.tabSize })
            sections.push(...renderer.feed(line))
          })
          return resolve(sections)
        }
        if (live) {
          if (frameTimer)
            clearTimeout(frameTimer)
          frameTimer = undefined
          // 最终画面还没追加过就补上，再发收尾帧。
          state.output = ansi.render()
          state.hasOutput = hasVisibleText(state.output)
          const children: h.Fragment[] = []
          if (!sentHeader) {
            children.push(...session.i18n('.started', state), h('br'))
            sentHeader = true
          }
          if (JSON.stringify(state.output) !== lastFrame)
            children.push(...state.output, h('br'))
          const footer = session.i18n('.finished', state)
          if (footer.length)
            children.push(...footer)
          return sendQueued(h('stream', { done: true }, ...children))
            .then(() => resolve(undefined))
        }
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
