/**
 * 极简 Markdown 渲染器（无第三方依赖）。
 *
 * 只覆盖工作台聊天正文真正需要的语法子集：标题、粗体、斜体、行内代码、
 * 围栏代码块、无序/有序列表、引用、链接，以及段落与换行。渲染结果是普通
 * React 节点，全程不使用 `dangerouslySetInnerHTML`，因此不存在把模型输出
 * 塞进 HTML 解析器的路径：
 *
 * - HTML 标签不会被解析。所有文本都以 React 文本节点输出，React 会自行把
 *   `<`、`>`、`&` 转义成可见字符，`<img onerror=...>` 之类只会显示为字面量。
 * - 链接只接受绝对 http/https 地址。`javascript:`、`data:`、`vbscript:` 等
 *   白名单之外的 scheme 会让整段链接语法降级为纯文本，不会生成 `<a href>`。
 * - 未闭合的 `**`、`*`、反引号与 `[` 一律按字面字符输出，因此流式输出期间
 *   半截标记不会造成错误的格式化或丢字。
 *
 * 历史消息与流式增量共用同一套解析：每次增量都重新解析当前全文，已闭合的
 * 标记立即可见，尚未闭合的部分先以纯文本呈现。
 */
import { Fragment, memo, useMemo } from 'react'
import type { ReactElement, ReactNode } from 'react'

/** 行内嵌套解析的深度上限，阻断构造性输入造成的无限递归。 */
const MAX_INLINE_DEPTH = 8

/** 围栏代码块起始行：至多 3 个前导空格，至少 3 个反引号，其后可有语言标识。 */
const FENCE_OPEN_RE = /^ {0,3}(`{3,})[^`]*$/

/** ATX 标题：`#` 到 `######`，标题文本前必须有空白。 */
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*)$/

/** 引用行：`>` 之后可选一个空格。 */
const QUOTE_RE = /^ {0,3}>[ \t]?(.*)$/

/** 无序列表项：`-`、`*`、`+` 之后必须有空白。 */
const UNORDERED_RE = /^ {0,3}[-*+][ \t]+(.*)$/

/** 有序列表项：数字加 `.` 或 `)`，其后必须有空白。 */
const ORDERED_RE = /^ {0,3}(\d{1,9})[.)][ \t]+(.*)$/

/** 链接：`[text](url)`，text 内禁止方括号与换行，url 内禁止括号与空白。 */
const LINK_RE = /^\[([^\[\]\n]*)\]\(([^()\n\s]*)\)/

/**
 * 块级节点。
 *
 * 解析结果与渲染结果一一对应，渲染阶段不再回读原始文本，避免解析与输出
 * 两处规则不一致。
 */
type Block =
  | { readonly kind: 'paragraph'; readonly lines: readonly string[] }
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'code'; readonly content: string }
  | { readonly kind: 'quote'; readonly blocks: readonly Block[] }
  | {
    readonly kind: 'list'
    readonly ordered: boolean
    readonly start: number
    readonly items: readonly (readonly string[])[]
  }

/**
 * 判断一行是否是围栏代码块的闭合标记。
 *
 * 闭合标记必须是整行反引号，且数量不少于开启围栏，缩进不影响判断。
 * @param line - 待判断的行。
 * @param marker - 开启围栏的反引号序列。
 * @returns 该行能闭合当前围栏时为 true。
 */
function isFenceClose(line: string, marker: string): boolean {
  const trimmed = line.trim()
  if (trimmed.length < marker.length) return false
  return /^`+$/.test(trimmed)
}

/**
 * 判断一行是否会开启新的块级元素。
 *
 * 段落遇到这些行必须结束，否则标题、列表、引用会被吞进上一段的正文里。
 * @param line - 待判断的行。
 * @returns 该行开启新块时为 true。
 */
function startsBlock(line: string): boolean {
  return FENCE_OPEN_RE.test(line)
    || HEADING_RE.test(line)
    || QUOTE_RE.test(line)
    || UNORDERED_RE.test(line)
    || ORDERED_RE.test(line)
}

/**
 * 把 Markdown 源文本切分成块级节点序列。
 *
 * 按行扫描：空行只作分隔，块级元素在遇到空行或另一类块起始时结束。
 * @param lines - 已按换行切分的源文本行。
 * @returns 块级节点序列。
 */
function parseBlocks(lines: readonly string[]): Block[] {
  const blocks: Block[] = []
  let index = 0
  while (index < lines.length) {
    const line = lines[index]
    if (line.trim().length === 0) {
      index += 1
      continue
    }

    // 围栏代码块：内容原样保留。未闭合时一直延伸到文本末尾，这与流式输出
    // 的增量到达顺序一致，代码块不会在闭合围栏出现前反复跳变。
    const fence = FENCE_OPEN_RE.exec(line)
    if (fence !== null) {
      const marker = fence[1]
      const content: string[] = []
      index += 1
      while (index < lines.length && !isFenceClose(lines[index], marker)) {
        content.push(lines[index])
        index += 1
      }
      // 有闭合行时跳过它；已经到末尾时这次自增不会越界读取。
      index += 1
      blocks.push({ kind: 'code', content: content.join('\n') })
      continue
    }

    // 标题：去掉结尾可能存在的闭合 `#` 序列。
    const heading = HEADING_RE.exec(line)
    if (heading !== null) {
      const text = heading[2].replace(/[ \t]+#+[ \t]*$/, '').trim()
      blocks.push({ kind: 'heading', level: heading[1].length, text })
      index += 1
      continue
    }

    // 引用：连续的 `>` 行去掉前缀后递归解析，因此引用内同样支持段落与列表。
    if (QUOTE_RE.test(line)) {
      const quoted: string[] = []
      while (index < lines.length) {
        const match = QUOTE_RE.exec(lines[index])
        if (match === null) break
        quoted.push(match[1])
        index += 1
      }
      blocks.push({ kind: 'quote', blocks: parseBlocks(quoted) })
      continue
    }

    // 列表：同类型的连续项归入同一个列表，普通缩进行作为上一项的续行。
    const unordered = UNORDERED_RE.exec(line)
    const ordered = ORDERED_RE.exec(line)
    if (unordered !== null || ordered !== null) {
      const isOrdered = unordered === null
      // 首项的编号决定 <ol start>；后续编号不参与渲染，与常见 Markdown 一致。
      let start = 1
      const items: string[][] = []
      while (index < lines.length) {
        const current = lines[index]
        // 空行结束当前列表；松散列表的段落间距不在支持范围内。
        if (current.trim().length === 0) break
        const currentUnordered = UNORDERED_RE.exec(current)
        const currentOrdered = ORDERED_RE.exec(current)
        if (isOrdered && currentOrdered !== null) {
          if (items.length === 0) start = Number(currentOrdered[1])
          items.push([currentOrdered[2]])
          index += 1
          continue
        }
        if (!isOrdered && currentUnordered !== null) {
          items.push([currentUnordered[1]])
          index += 1
          continue
        }
        // 另一类列表标记、标题、引用或围栏都会结束当前列表，交回外层循环。
        if (startsBlock(current)) break
        // 普通行按续行并入上一项，列表项内的换行在渲染时保留为 <br />。
        items[items.length - 1].push(current.trim())
        index += 1
      }
      blocks.push({ kind: 'list', ordered: isOrdered, start, items })
      continue
    }

    // 段落：连续的非空、非块起始行。首行本身必然不是块起始，无需重复判断。
    const paragraph: string[] = []
    while (index < lines.length) {
      const current = lines[index]
      if (current.trim().length === 0) break
      if (paragraph.length > 0 && startsBlock(current)) break
      paragraph.push(current.trim())
      index += 1
    }
    blocks.push({ kind: 'paragraph', lines: paragraph })
  }
  return blocks
}

/**
 * 校验链接地址。
 *
 * 只接受绝对 http/https 地址：白名单之外的 scheme 一律返回 null，调用方会把
 * 整段链接语法按纯文本输出，从而不会生成可点击的危险 href。相对地址同样
 * 拒绝，聊天正文里的链接按绝对地址理解。
 * @param raw - `[text](url)` 中的 url 原文。
 * @returns 规范化后的地址；不允许时返回 null。
 */
function safeHref(raw: string): string | null {
  if (raw.length === 0) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    // 抛错即不是合法的绝对地址，按不允许处理。
    return null
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
  if (url.hostname.length === 0) return null
  return url.toString()
}

/**
 * 把一行文本渲染成行内节点序列。
 *
 * 匹配顺序为行内代码 → 粗体 → 斜体 → 链接 → 普通字符：代码片段优先级最高，
 * 其内部不再解析任何标记；粗体先于斜体匹配，避免 `**` 被拆成两个 `*`。
 * 任何未闭合的标记都会原样进入文本节点。
 * @param text - 待渲染的行内文本。
 * @param depth - 当前递归深度，用于阻断构造性输入的无限嵌套。
 * @returns 行内 React 节点数组。
 */
function renderInline(text: string, depth = 0): ReactNode[] {
  if (depth > MAX_INLINE_DEPTH) return [text]
  const nodes: ReactNode[] = []
  let pending = ''
  let cursor = 0
  /** 把已累积的纯文本落成一个文本节点，保证节点顺序与源码一致。 */
  const flush = (): void => {
    if (pending.length > 0) {
      nodes.push(pending)
      pending = ''
    }
  }
  while (cursor < text.length) {
    const char = text[cursor]

    // 行内代码：内容按字面输出，其中的 `*`、`[` 都不再具有语法含义。
    if (char === '`') {
      const end = text.indexOf('`', cursor + 1)
      if (end > cursor + 1) {
        flush()
        nodes.push(<code key={`code-${String(cursor)}`}>{text.slice(cursor + 1, end)}</code>)
        cursor = end + 1
        continue
      }
      // 没有闭合反引号，单个反引号按纯文本处理。
      pending += char
      cursor += 1
      continue
    }

    // 粗体：必须能找到闭合的 `**`，否则整段标记按字面输出。
    if (char === '*' && text[cursor + 1] === '*') {
      const end = text.indexOf('**', cursor + 2)
      if (end > cursor + 2) {
        flush()
        nodes.push(
          <strong key={`strong-${String(cursor)}`}>{renderInline(text.slice(cursor + 2, end), depth + 1)}</strong>,
        )
        cursor = end + 2
        continue
      }
      pending += '**'
      cursor += 2
      continue
    }

    // 斜体：向后寻找单个 `*`，期间跳过 `**` 以免把粗体标记误判为斜体闭合。
    if (char === '*') {
      let scan = cursor + 1
      let end = -1
      while (scan < text.length) {
        if (text[scan] === '*') {
          if (text[scan + 1] === '*') {
            scan += 2
            continue
          }
          end = scan
          break
        }
        scan += 1
      }
      if (end > cursor + 1) {
        flush()
        nodes.push(<em key={`em-${String(cursor)}`}>{renderInline(text.slice(cursor + 1, end), depth + 1)}</em>)
        cursor = end + 1
        continue
      }
      pending += char
      cursor += 1
      continue
    }

    // 图片语法不在支持范围内：整段按纯文本输出，避免只渲染出悬空的 `!`。
    if (char === '!' && text[cursor + 1] === '[') {
      const labelEnd = text.indexOf('](', cursor + 2)
      const urlEnd = labelEnd < 0 ? -1 : text.indexOf(')', labelEnd + 2)
      if (urlEnd > labelEnd) {
        pending += text.slice(cursor, urlEnd + 1)
        cursor = urlEnd + 1
        continue
      }
      pending += char
      cursor += 1
      continue
    }

    // 链接：协议不在白名单时整段降级为纯文本，绝不生成危险 href。
    if (char === '[') {
      const match = LINK_RE.exec(text.slice(cursor))
      if (match !== null) {
        const href = safeHref(match[2])
        if (href !== null) {
          flush()
          nodes.push(
            // 新标签打开，并切断 opener 引用，避免被链接页面反向操作本页。
            <a key={`link-${String(cursor)}`} href={href} target="_blank" rel="noreferrer noopener">
              {renderInline(match[1], depth + 1)}
            </a>,
          )
        } else {
          pending += match[0]
        }
        cursor += match[0].length
        continue
      }
    }

    pending += char
    cursor += 1
  }
  flush()
  return nodes
}

/**
 * 渲染段落内的多行文本，源码换行保留为硬换行。
 * @param lines - 段落内的各行文本。
 * @returns 行内节点数组，行与行之间插入 `<br />`。
 */
function renderLines(lines: readonly string[]): ReactNode[] {
  return lines.map((line, index) => (
    <Fragment key={`line-${String(index)}`}>
      {index > 0 ? <br /> : null}
      {renderInline(line)}
    </Fragment>
  ))
}

/**
 * 渲染单个块级节点。
 * @param block - 待渲染的块级节点。
 * @param key - React 列表 key。
 * @param trailing - 追加在块尾的节点（流式光标），只有最后一个块会收到。
 * @returns 块级元素。
 */
function renderBlock(block: Block, key: string, trailing: ReactNode | undefined): ReactElement {
  const tail = trailing ?? null
  switch (block.kind) {
    case 'paragraph':
      return <p key={key}>{renderLines(block.lines)}{tail}</p>
    case 'heading': {
      // 标签名由标题级别拼出；h4 到 h6 复用同一档字号，避免深层标题过大。
      const Tag = `h${String(block.level)}` as 'h1' | 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      return <Tag key={key}>{renderInline(block.text)}{tail}</Tag>
    }
    case 'code':
      return <pre key={key}><code>{block.content}{tail}</code></pre>
    case 'quote':
      return <blockquote key={key}>{renderBlocks(block.blocks, trailing, `${key}-`)}</blockquote>
    case 'list': {
      const items = block.items.map((item, itemIndex) => (
        <li key={`${key}-${String(itemIndex)}`}>
          {renderLines(item)}
          {itemIndex === block.items.length - 1 ? tail : null}
        </li>
      ))
      return block.ordered
        ? <ol key={key} start={block.start}>{items}</ol>
        : <ul key={key}>{items}</ul>
    }
  }
}

/**
 * 渲染块级节点序列。
 * @param blocks - 块级节点序列。
 * @param trailing - 追加在最后一个块尾部的节点。
 * @param keyPrefix - 生成稳定 key 的前缀，用于区分嵌套层级。
 * @returns 块级元素数组。
 */
function renderBlocks(blocks: readonly Block[], trailing: ReactNode | undefined, keyPrefix: string): ReactElement[] {
  return blocks.map((block, index) => (
    renderBlock(block, `${keyPrefix}${String(index)}`, index === blocks.length - 1 ? trailing : undefined)
  ))
}

/** {@link Markdown} 的属性。 */
export interface MarkdownProps {
  /** Markdown 源文本；流式输出时每次增量都会重新解析全文。 */
  readonly text: string
  /** 是否在最后一个块尾追加闪烁光标，供流式气泡使用。 */
  readonly caret?: boolean
}

/**
 * 极简 Markdown 渲染组件。
 *
 * 解析结果按文本缓存：历史消息在父组件重渲染时不会重复解析，流式气泡则
 * 随每次增量刷新。所有输出都是 React 节点，不含原始 HTML。
 * @param props - 源文本与光标开关。
 * @returns Markdown 容器元素。
 */
export const Markdown = memo(function Markdown(props: MarkdownProps): ReactElement {
  const { caret, text } = props
  const blocks = useMemo(() => parseBlocks(text.replace(/\r\n?/g, '\n').split('\n')), [text])
  const body = useMemo(() => {
    // 复用聊天页已有的光标样式，未开启时末尾不追加任何节点。
    const tail = caret === true ? <span className="stream-cursor" aria-hidden="true" /> : undefined
    return renderBlocks(blocks, tail, 'md')
  }, [blocks, caret])
  return <div className="md">{body}</div>
})
