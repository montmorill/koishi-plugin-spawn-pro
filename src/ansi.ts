import { h } from 'koishi'

export type Element = ReturnType<typeof h.normalize>[number]

interface Style {
  fg?: string
  bg?: string
}

interface Cell extends Style {
  char: string
}

interface Run extends Style {
  text: string
}

/** 渲染配置：desktop 标准写法，compat 两端兼容，mobile 手机专用。 */
export const PROFILES = ['desktop', 'compat', 'mobile'] as const

export type Profile = typeof PROFILES[number]

export interface AnsiOptions {
  /** 流式输出时只需要增量文本，不必维护屏幕缓冲。 */
  screen?: boolean
  /** 渲染配置（profile）。 */
  profile?: Profile
  /** 把所有文本包进 <rich mono>，由适配器用等宽字体渲染。 */
  mono?: boolean
  /** 制表符宽度（列）。 */
  tabSize?: number
  /** 屏幕缓冲最多保留的行数，超出后滚动丢弃最旧的行。 */
  maxLines?: number
  /** 屏幕模式每行最多记录的列数。 */
  maxColumns?: number
}

type ParserState = 'ground' | 'escape' | 'designator' | 'csi' | 'osc' | 'osc-escape' | 'dcs' | 'dcs-escape'

export const TAB_SIZE = 8
export const MAX_LINES = 2000
export const MAX_COLUMNS = 4000

// 基础 16 色，取自 xterm 默认配色。
const PALETTE = [
  '#000000',
  '#cd0000',
  '#00cd00',
  '#cdcd00',
  '#0000ee',
  '#cd00cd',
  '#00cdcd',
  '#e5e5e5',
  '#7f7f7f',
  '#ff0000',
  '#00ff00',
  '#ffff00',
  '#5c5cff',
  '#ff00ff',
  '#00ffff',
  '#ffffff',
]

function palette256(index: number) {
  if (!Number.isInteger(index) || index < 0 || index > 255)
    return
  if (index < 16)
    return PALETTE[index]
  if (index < 232) {
    const value = index - 16
    const channel = (level: number) => (level ? 55 + level * 40 : 0).toString(16).padStart(2, '0')
    return `#${channel(Math.floor(value / 36))}${channel(Math.floor(value / 6) % 6)}${channel(value % 6)}`
  }
  const level = 8 + (index - 232) * 10
  const hex = level.toString(16).padStart(2, '0')
  return `#${hex}${hex}${hex}`
}

function charWidth(code: number) {
  if (code === 0)
    return 0
  if (
    (code >= 0x1100 && code <= 0x115F)
    || code === 0x2329 || code === 0x232A
    || (code >= 0x2E80 && code <= 0x303E)
    || (code >= 0x3041 && code <= 0x33FF)
    || (code >= 0x3400 && code <= 0x4DBF)
    || (code >= 0x4E00 && code <= 0x9FFF)
    || (code >= 0xA000 && code <= 0xA4CF)
    || (code >= 0xAC00 && code <= 0xD7A3)
    || (code >= 0xF900 && code <= 0xFAFF)
    || (code >= 0xFE10 && code <= 0xFE19)
    || (code >= 0xFE30 && code <= 0xFE6F)
    || (code >= 0xFF00 && code <= 0xFF60)
    || (code >= 0xFFE0 && code <= 0xFFE6)
    || (code >= 0x1F300 && code <= 0x1F64F)
    || (code >= 0x1F900 && code <= 0x1F9FF)
    || (code >= 0x20000 && code <= 0x3FFFD)
  ) {
    return 2
  }
  return 1
}

export function hasVisibleText(fragment: h.Fragment): boolean {
  return h.normalize(fragment).some(function isVisible(element): boolean {
    if (element.type === 'text')
      return !!element.attrs.content?.trim()
    if (element.type === 'br')
      return false
    // 带背景色的 rich 空格也是可见的色块。
    if (element.type === 'rich' && element.attrs.bg)
      return true
    return element.children.some(isVisible)
  })
}

/**
 * ANSI 终端模拟器。
 *
 * - 支持 SGR 颜色（16/256/truecolor、反显）
 * - 支持光标移动、清屏/擦除、回车覆盖、制表符、宽字符、备用屏幕等控制序列
 * - 流式模式只产出增量文本；非流式模式在结束时用 render() 输出最终屏幕
 * - feed() 的解析状态跨调用保留，被分块切断的转义序列也能正确处理
 */
export class AnsiRenderer {
  readonly screen: boolean
  readonly mono: boolean
  readonly profile: Profile
  readonly tabSize: number
  readonly maxLines: number
  readonly maxColumns: number
  /** 是否出现过非 SGR 的布局类控制序列（光标、擦除等）。 */
  advanced = false
  /** 布局类控制序列的次数，流式快照用来判断程序是否在重绘。 */
  revisions = 0

  private fg?: string
  private bg?: string
  private inverse = false

  private lines: Cell[][] = [[]]
  private row = 0
  private col = 0
  private saved?: { row: number, col: number }
  private alt?: { lines: Cell[][], row: number, col: number }

  private state: ParserState = 'ground'
  private sequence = ''
  private run?: Run

  constructor(options: AnsiOptions = {}) {
    this.screen = options.screen ?? true
    this.mono = options.mono ?? false
    this.profile = options.profile ?? 'compat'
    this.tabSize = Math.max(1, Math.floor(options.tabSize ?? TAB_SIZE))
    this.maxLines = Math.max(1, Math.floor(options.maxLines ?? MAX_LINES))
    this.maxColumns = Math.max(1, Math.floor(options.maxColumns ?? MAX_COLUMNS))
  }

  feed(source: string): Element[] {
    const result: Element[] = []
    for (const char of source)
      this.consume(char, result)
    this.flushRun(result)
    return result
  }

  /** 输出当前屏幕内容。仅在 screen 模式有意义。 */
  render(): Element[] {
    const result: Element[] = []
    const lines = this.lines
    let last = lines.length - 1
    const visible = (line?: Cell[]) => !!line?.some(cell => cell && (cell.char.trim() || cell.bg))
    while (last >= 0 && !visible(lines[last])) last--
    if (last < 0)
      return result

    for (let row = 0; row <= last; row++) {
      if (row)
        result.push(h.text('\n'))
      const line = lines[row] || []
      let end = line.length
      while (end > 0) {
        const cell = line[end - 1]
        if (!cell || (!cell.bg && (cell.char === ' ' || cell.char === '')))
          end--
        else
          break
      }
      let text = ''
      let style: Style = {}
      const flush = () => {
        if (!text)
          return
        result.push(this.makeElement(text, style))
        text = ''
      }
      for (let col = 0; col < end; col++) {
        const cell = line[col] ?? { char: ' ' }
        // 宽字符的占位格不输出文字。
        if (cell.char === '')
          continue
        if (cell.fg !== style.fg || cell.bg !== style.bg) {
          flush()
          style = { fg: cell.fg, bg: cell.bg }
        }
        text += cell.char
      }
      flush()
    }
    return result
  }

  private consume(char: string, result: Element[]) {
    switch (this.state) {
      case 'ground':
        this.consumeGround(char, result)
        return
      case 'escape':
        this.state = 'ground'
        if (char === '[') {
          this.state = 'csi'
          this.sequence = ''
        }
        else if (char === ']') {
          this.state = 'osc'
        }
        else if (char === 'P' || char === '^' || char === '_' || char === 'X') {
          this.state = 'dcs'
        }
        else if (char === '7') {
          this.saved = { row: this.row, col: this.col }
        }
        else if (char === '8') {
          this.restoreCursor()
        }
        else if (char === 'c') {
          this.resetScreen()
        }
        else if ('()*+-./#%'.includes(char)) {
          this.state = 'designator'
        }
        return
      case 'designator':
        this.state = 'ground'
        return
      case 'csi': {
        const code = char.charCodeAt(0)
        if (code >= 0x40 && code <= 0x7E) {
          this.state = 'ground'
          this.dispatchCsi(this.sequence + char, result)
        }
        else if (this.sequence.length < 64) {
          this.sequence += char
        }
        return
      }
      case 'osc':
        if (char === '\x07')
          this.state = 'ground'
        else if (char === '\x1B')
          this.state = 'osc-escape'
        return
      case 'osc-escape':
        this.state = char === '\\' ? 'ground' : 'osc'
        return
      case 'dcs':
        if (char === '\x1B')
          this.state = 'dcs-escape'
        return
      case 'dcs-escape':
        this.state = char === '\\' ? 'ground' : 'dcs'
    }
  }

  private consumeGround(char: string, result: Element[]) {
    if (char === '\x1B') {
      this.flushRun(result)
      this.state = 'escape'
      return
    }
    if (char === '\n') {
      this.appendRun('\n', result)
      this.advanceRow()
      this.col = 0
      if (this.screen)
        this.ensureLine()
      return
    }
    if (char === '\r') {
      this.flushRun(result)
      this.col = 0
      this.touch()
      return
    }
    if (char === '\t') {
      const length = this.tabSize - (this.col % this.tabSize)
      for (let index = 0; index < length; index++)
        this.write(' ', result)
      return
    }
    if (char === '\b') {
      this.flushRun(result)
      if (this.col > 0)
        this.col--
      this.touch()
      return
    }
    const code = char.codePointAt(0)!
    if (code < 0x20 || code === 0x7F)
      return
    this.write(char, result)
  }

  private write(char: string, result: Element[]) {
    const style = this.style()
    this.appendRun(char, result, style)
    const width = charWidth(char.codePointAt(0)!)
    if (this.screen && this.col < this.maxColumns) {
      const line = this.lines[this.row] ??= []
      while (line.length < this.col) line.push({ char: ' ' })
      line[this.col] = { char, ...style }
      if (width === 2)
        line[this.col + 1] = { char: '', ...style }
    }
    this.col += width
  }

  private appendRun(char: string, result: Element[], style: Style = this.style()) {
    if (this.run && this.run.fg === style.fg && this.run.bg === style.bg) {
      this.run.text += char
    }
    else {
      this.flushRun(result)
      this.run = { text: char, ...style }
    }
  }

  private flushRun(result: Element[]) {
    const run = this.run
    if (!run)
      return
    this.run = undefined
    if (!run.text)
      return
    result.push(this.makeElement(run.text, run))
  }

  private makeElement(text: string, style: Style): Element {
    if (!this.mono && !style.fg && !style.bg)
      return h.text(text)
    const attrs: Record<string, string | boolean> = {}
    if (style.fg) attrs.color = style.fg
    if (style.bg) attrs.bg = style.bg
    if (this.mono) attrs.mono = true
    attrs.profile = this.profile
    return h('rich', attrs, text)
  }

  private style(): Style {
    return this.inverse
      ? { fg: this.bg, bg: this.fg }
      : { fg: this.fg, bg: this.bg }
  }

  private dispatchCsi(raw: string, result: Element[]) {
    const final = raw[raw.length - 1]
    let body = raw.slice(0, -1)
    let prefix = ''
    if ('?<=>'.includes(body[0])) {
      prefix = body[0]
      body = body.slice(1)
    }
    // 去掉中间字节（0x20-0x2F）。
    body = body.split('').filter(char => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) > 0x2F).join('')
    const params = body.split(';').map((value) => {
      const parsed = Number(value)
      return Number.isFinite(parsed) ? parsed : 0
    })
    const first = params[0] || 1

    switch (final) {
      case 'm':
        this.applySgr(params)
        return
      case 'h':
      case 'l':
        if (prefix === '?') {
          if ([1049, 1047, 47].some(mode => params.includes(mode))) {
            this.touch()
            if (final === 'h')
              this.enterAltScreen()
            else
              this.exitAltScreen()
          }
        }
        return
      case 'A':
        this.setRow(this.row - first)
        break
      case 'B':
        this.setRow(this.row + first)
        break
      case 'C':
        this.moveCol(first, result)
        break
      case 'D':
        this.setCol(this.col - first)
        break
      case 'E':
        this.setRow(this.row + first)
        this.setCol(0)
        break
      case 'F':
        this.setRow(this.row - first)
        this.setCol(0)
        break
      case 'G':
        this.setCol(first - 1)
        break
      case 'H':
      case 'f':
        this.setRow((params[0] || 1) - 1)
        this.setCol((params[1] || 1) - 1)
        break
      case 'd':
        this.setRow(first - 1)
        break
      case 'J':
        this.eraseDisplay(params[0] ?? 0)
        break
      case 'K':
        this.eraseLine(params[0] ?? 0)
        break
      case 'L':
        this.insertLines(first)
        break
      case 'M':
        this.deleteLines(first)
        break
      case 'P':
        this.deleteChars(first)
        break
      case '@':
        this.insertChars(first)
        break
      case 'S':
        this.deleteLines(first)
        break
      case 'T':
        this.insertLines(first)
        break
      case 's':
        this.saved = { row: this.row, col: this.col }
        break
      case 'u':
        this.restoreCursor()
        break
      default:
        return
    }
    this.touch()
  }

  private touch() {
    this.advanced = true
    this.revisions++
  }

  private applySgr(params: number[]) {
    for (let index = 0; index < params.length; index++) {
      const code = params[index]
      if (code === 0) {
        this.fg = this.bg = undefined
        this.inverse = false
      }
      else if (code === 7) {
        this.inverse = true
      }
      else if (code === 27) {
        this.inverse = false
      }
      else if (code === 39) {
        this.fg = undefined
      }
      else if (code === 49) {
        this.bg = undefined
      }
      else if (code >= 30 && code <= 37) {
        this.fg = PALETTE[code - 30]
      }
      else if (code >= 90 && code <= 97) {
        this.fg = PALETTE[code - 90 + 8]
      }
      else if (code >= 40 && code <= 47) {
        this.bg = PALETTE[code - 40]
      }
      else if (code >= 100 && code <= 107) {
        this.bg = PALETTE[code - 100 + 8]
      }
      else if (code === 38 || code === 48) {
        const mode = params[index + 1]
        let color: string | undefined
        if (mode === 5) {
          color = palette256(params[index + 2])
          index += 2
        }
        else if (mode === 2) {
          const [r, g, b] = params.slice(index + 2, index + 5)
          if ([r, g, b].every(value => Number.isInteger(value) && value >= 0 && value <= 255))
            color = `#${[r, g, b].map(value => value.toString(16).padStart(2, '0')).join('')}`
          index += 4
        }
        if (code === 38)
          this.fg = color
        else
          this.bg = color
      }
    }
  }

  private ensureLine() {
    while (this.lines.length <= this.row) this.lines.push([])
  }

  private advanceRow() {
    if (!this.screen) {
      this.row++
      return
    }
    if (this.row + 1 >= this.maxLines) {
      this.lines.shift()
      this.lines.push([])
      return
    }
    this.row++
    this.ensureLine()
  }

  private setRow(row: number) {
    this.row = Math.max(0, Math.min(row, this.maxLines - 1))
    if (this.screen)
      this.ensureLine()
  }

  private setCol(col: number) {
    this.col = Math.max(0, Math.min(col, this.maxColumns))
  }

  private moveCol(count: number, result: Element[]) {
    // 光标右移不写入内容；只有增量模式才用空格模拟缩进。
    if (this.screen) {
      this.setCol(this.col + count)
      return
    }
    for (let index = 0; index < count; index++)
      this.write(' ', result)
  }

  private restoreCursor() {
    if (!this.saved)
      return
    this.setRow(this.saved.row)
    this.setCol(this.saved.col)
  }

  private resetScreen() {
    this.fg = this.bg = undefined
    this.inverse = false
    this.lines = [[]]
    this.row = 0
    this.col = 0
  }

  private enterAltScreen() {
    if (this.alt)
      return
    this.alt = { lines: this.lines, row: this.row, col: this.col }
    this.lines = [[]]
    this.row = 0
    this.col = 0
  }

  private exitAltScreen() {
    if (!this.alt)
      return
    // 终端里退出备用屏幕本该回到原来的主屏。但主屏为空时（bot 里没有 shell
    // 提示符），用户想看的是刚才那一帧，因此保留备用屏幕的内容。
    if (!this.hasContent(this.alt.lines)) {
      this.alt = undefined
      return
    }
    this.lines = this.alt.lines
    this.row = this.alt.row
    this.col = this.alt.col
    this.alt = undefined
  }

  private hasContent(lines: Cell[][]) {
    return lines.some(line => !!line?.some(cell => cell && (cell.char.trim() || cell.bg)))
  }

  private eraseLine(mode: number) {
    if (!this.screen)
      return
    const line = this.lines[this.row] ??= []
    if (mode === 1) {
      for (let col = 0; col < this.col && col < line.length; col++)
        line[col] = { char: ' ', bg: this.bg }
    }
    else if (mode === 2) {
      line.length = 0
    }
    else {
      line.length = Math.min(line.length, this.col)
    }
  }

  private eraseDisplay(mode: number) {
    if (!this.screen)
      return
    if (mode === 1) {
      for (let row = 0; row < this.row; row++)
        this.lines[row] = []
      this.eraseLine(1)
    }
    else if (mode === 2 || mode === 3) {
      this.lines = [[]]
      this.row = 0
      this.col = 0
    }
    else {
      this.eraseLine(0)
      this.lines.length = this.row + 1
    }
  }

  private insertLines(count: number) {
    if (!this.screen)
      return
    this.lines.splice(this.row, 0, ...Array.from({ length: count }, () => [] as Cell[]))
    this.lines.length = Math.min(this.lines.length, this.maxLines)
  }

  private deleteLines(count: number) {
    if (!this.screen)
      return
    this.lines.splice(this.row, Math.min(count, this.lines.length - this.row))
  }

  private insertChars(count: number) {
    if (!this.screen)
      return
    const line = this.lines[this.row] ??= []
    while (line.length < this.col) line.push({ char: ' ' })
    line.splice(this.col, 0, ...Array.from({ length: count }, () => ({ char: ' ', bg: this.bg })))
  }

  private deleteChars(count: number) {
    if (!this.screen)
      return
    const line = this.lines[this.row] ??= []
    line.splice(this.col, count)
  }
}
