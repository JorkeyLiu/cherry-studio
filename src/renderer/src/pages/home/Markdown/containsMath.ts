/**
 * Pure math trigger detection and currency-dollar escaping for Home Markdown.
 *
 * - Must not under-trigger valid existing `$...$`, `$$...$$`, `\(...\)`, `\[...\]` math.
 * - Single-dollar candidates are classified by `isLikelyInlineMathSpan`; only
 *   pairs classified as formulas trigger the math runtime. `escapeNonMathDollars`
 *   uses the same classification to escape money-like candidates before parsing.
 * - Code segments (fenced/inline), display math, bracket math and already escaped
 *   dollars are left untouched. The code scanner handles tilde/long/unclosed
 *   fences and inline code.
 * - Fenced ` ```math ` blocks are math language forms recognized by the installed
 *   rehype-katex (`language-math` case-sensitive). They are detected before ordinary
 *   fence stripping so they are not suppressed as ordinary code. The installed
 *   parser generates `language-math` for:
 *     * fences of at least 3 backticks OR tildes (` ``` `, `~~~~`, ` ```` `, etc.)
 *     * optional indentation up to 3 spaces (CommonMark)
 *     * first info-string token exactly lowercase `math`
 *     * unclosed fences to EOF (important during streaming)
 *     * a longer opening fence is not closed by a shorter fence
 *     * for backtick fences, info string must not contain a backtick
 */

interface TextRange {
  start: number
  end: number
}

interface DollarDecisions {
  mathPairs: Array<[number, number]>
  escapes: number[]
}

function parseOpeningFence(line: string): { char: string; length: number; info: string } | null {
  let indent = 0
  while (indent < line.length && line[indent] === ' ') {
    indent += 1
  }
  if (indent > 3) {
    return null
  }
  if (indent >= line.length) {
    return null
  }
  const ch = line[indent]
  if (ch !== '`' && ch !== '~') {
    return null
  }
  let len = 0
  let p = indent
  while (p < line.length && line[p] === ch) {
    len += 1
    p += 1
  }
  if (len < 3) {
    return null
  }
  const info = line.slice(p)
  return { char: ch, length: len, info }
}

function isClosingFence(line: string, openingChar: string, openingLen: number): boolean {
  let indent = 0
  while (indent < line.length && line[indent] === ' ') {
    indent += 1
  }
  if (indent > 3) {
    return false
  }
  if (indent >= line.length) {
    return false
  }
  const ch = line[indent]
  if (ch !== openingChar) {
    return false
  }
  let len = 0
  let p = indent
  while (p < line.length && line[p] === ch) {
    len += 1
    p += 1
  }
  if (len < openingLen) {
    return false
  }
  const rest = line.slice(p)
  return rest.trim() === ''
}

function hasFencedMath(text: string): boolean {
  const lines = text.split('\n')
  let inside: { char: string; len: number } | null = null
  for (const line of lines) {
    if (inside) {
      if (isClosingFence(line, inside.char, inside.len)) {
        inside = null
      }
      continue
    }
    const opening = parseOpeningFence(line)
    if (!opening) {
      continue
    }
    if (opening.char === '`' && opening.info.includes('`')) {
      continue
    }
    const infoTrim = opening.info.trim()
    if (infoTrim === '') {
      inside = { char: opening.char, len: opening.length }
      continue
    }
    const firstToken = infoTrim.split(/\s+/)[0]
    if (firstToken === 'math') {
      return true
    }
    inside = { char: opening.char, len: opening.length }
  }
  return false
}

function mergeRanges(ranges: TextRange[]): TextRange[] {
  if (ranges.length === 0) return []
  const sorted = [...ranges].sort((a, b) => a.start - b.start)
  const merged: TextRange[] = [{ ...sorted[0] }]
  for (let i = 1; i < sorted.length; i++) {
    const last = merged[merged.length - 1]
    if (sorted[i].start <= last.end) {
      last.end = Math.max(last.end, sorted[i].end)
    } else {
      merged.push({ ...sorted[i] })
    }
  }
  return merged
}

function blankRanges(text: string, ranges: TextRange[]): string {
  const chars = text.split('')
  for (const { start, end } of ranges) {
    for (let idx = start; idx < end && idx < chars.length; idx++) {
      chars[idx] = ' '
    }
  }
  return chars.join('')
}

function getCodeRanges(text: string): TextRange[] {
  // Phase 1: fenced blocks
  const lines = text.split('\n')
  let offset = 0
  let inside: { char: string; len: number; start: number } | null = null
  const ranges: TextRange[] = []

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const lineStart = offset
    const lineEnd = offset + line.length
    const hasNewline = i < lines.length - 1
    const newlineLen = hasNewline ? 1 : 0

    if (inside) {
      if (isClosingFence(line, inside.char, inside.len)) {
        const blockEnd = lineEnd + newlineLen
        ranges.push({ start: inside.start, end: blockEnd })
        inside = null
      }
    } else {
      const opening = parseOpeningFence(line)
      if (opening && !(opening.char === '`' && opening.info.includes('`'))) {
        inside = { char: opening.char, len: opening.length, start: lineStart }
      }
    }

    offset = lineEnd + newlineLen
  }

  if (inside) {
    ranges.push({ start: inside.start, end: text.length })
  }

  // Phase 2: inline code (backtick runs), scanned on fence-blanked text
  const withoutFences = blankRanges(text, ranges)
  const len = withoutFences.length
  let i = 0
  while (i < len) {
    if (withoutFences[i] !== '`') {
      i += 1
      continue
    }
    let j = i
    while (j < len && withoutFences[j] === '`') {
      j += 1
    }
    const openLen = j - i
    // Find closing run of same length that is not part of longer run
    let found = -1
    let k = j
    while (k < len) {
      if (withoutFences[k] !== '`') {
        k += 1
        continue
      }
      let q = k
      while (q < len && withoutFences[q] === '`') {
        q += 1
      }
      const runLen = q - k
      if (runLen === openLen) {
        found = k
        break
      }
      // If runLen != openLen, skip this run and continue searching
      k = q
    }
    if (found !== -1) {
      ranges.push({ start: i, end: found + openLen })
      i = found + openLen
    } else {
      i = j
    }
  }

  return mergeRanges(ranges)
}

function isEscapedAt(text: string, index: number): boolean {
  let slashes = 0
  for (let i = index - 1; i >= 0 && text[i] === '\\'; i--) {
    slashes += 1
  }
  return slashes % 2 === 1
}

function findDelimitedRanges(masked: string, open: string, close: string): TextRange[] {
  const ranges: TextRange[] = []
  let from = 0
  while (from <= masked.length - open.length) {
    const start = masked.indexOf(open, from)
    if (start < 0) break
    if (isEscapedAt(masked, start)) {
      from = start + open.length
      continue
    }
    const end = masked.indexOf(close, start + open.length)
    if (end < 0) break
    if (isEscapedAt(masked, end)) {
      from = end + close.length
      continue
    }
    ranges.push({ start, end: end + close.length })
    from = end + close.length
  }
  return ranges
}

const CJK_OR_CHINESE_PUNCTUATION = /[\u3400-\u9fff，。；：！？、…—]/
const SENTENCE_PUNCTUATION = /[.,;:!?)\]}'"]/
const MATH_CHARACTERS = /^[0-9A-Za-z+\-*/^_=<>(){}[\].,|&%!:\\~`'"]+$/

function isTerminalCharacter(char: string): boolean {
  return CJK_OR_CHINESE_PUNCTUATION.test(char) || SENTENCE_PUNCTUATION.test(char)
}

/** `\text{...}` / `\mathrm{...}` payloads are prose, not CJK veto evidence. */
function stripTextCommandArguments(span: string): string {
  const pattern = /\\(?:text|mathrm|textbf|textit|textrm|mathsf|mathtt|mathbf|mathit|mathcal|operatorname)\s*\{/g
  let result = ''
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(span)) !== null) {
    const bodyStart = match.index + match[0].length
    let i = bodyStart
    let depth = 1
    while (i < span.length && depth > 0) {
      const ch = span[i]
      if (ch === '{') depth += 1
      else if (ch === '}') depth -= 1
      i += 1
    }
    result += `${span.slice(cursor, match.index)}${match[0]}${' '.repeat(Math.max(0, i - bodyStart - 1))}${
      depth === 0 ? '}' : ''
    }`
    cursor = i
    pattern.lastIndex = i
  }
  return result + span.slice(cursor)
}

function hasStrongMathSignal(span: string): boolean {
  return /\\[a-zA-Z]+/.test(span) || /[=^_{}\\]/.test(span)
}

/**
 * Classify the content between a candidate single-`$` pair (delimiters excluded).
 * Vetoes win; ambiguous text is treated as prose. Numeric arithmetic with an
 * operator continuation (`$2 + [1] = 3$`) is still a formula.
 */
export function isLikelyInlineMathSpan(span: string): boolean {
  if (!span) return false
  if (span.includes('\n') || span.includes('**') || span.includes('__')) return false
  if (CJK_OR_CHINESE_PUNCTUATION.test(stripTextCommandArguments(span))) return false

  const trimmed = span.trim()
  if (!trimmed) return false
  const strong = hasStrongMathSignal(trimmed)
  const amount = /^\d[\d,]*(?:\.\d+)?/.exec(trimmed)
  if (amount && !strong) return false
  if (/^\d[\d,]*(?:\.\d+)?$/.test(trimmed)) return false

  const withoutCommands = trimmed.replace(/\\[a-zA-Z]+/g, ' ')
  const proseWords = withoutCommands.match(/[A-Za-z]{2,}/g) ?? []
  if (proseWords.length >= (strong ? 3 : 2)) return false
  if (trimmed.length > 120 && !strong) return false
  if (strong) return true

  // Short math expressions may contain spaces around operators, but not prose.
  return MATH_CHARACTERS.test(trimmed.replace(/\s+/g, '')) && proseWords.length === 0
}

/**
 * A dollar directly followed by a money amount and a prose/punctuation terminator
 * is currency, not a math opener. Such a dollar is escaped without consuming the
 * following candidate, so a later real formula on the same line is unaffected.
 */
function isLocalCurrencyDollar(text: string, pos: number): boolean {
  const amount = /^\d[\d,]*(?:\.\d+)?/.exec(text.slice(pos + 1, pos + 33))
  if (!amount) return false
  const j = pos + 1 + amount[0].length
  if (j >= text.length) return false
  const ch = text[j]

  if (ch === '=' || ch === '^' || ch === '_' || ch === '\\') return false // math continuation
  if (ch === '+' || ch === '-' || ch === '*' || ch === '/' || ch === '|' || ch === '<' || ch === '>') {
    let k = j + 1
    while (k < text.length && text[k] === ' ') k += 1
    const next = text[k]
    if (next !== undefined && !isTerminalCharacter(next) && next !== '$' && /[0-9A-Za-z([{&=\\^_]/.test(next)) {
      return false // e.g. `$2 + [1] = 3$`
    }
    return true // e.g. `$18-$22` or `$16.2/小时`
  }
  if (isTerminalCharacter(ch)) return true // e.g. `$5，` or `$6。`
  if (/\s/.test(ch)) {
    let k = j
    while (k < text.length && /\s/.test(text[k])) k += 1
    if (k < text.length && (isTerminalCharacter(text[k]) || /[A-Za-z]/.test(text[k]))) {
      return true // e.g. `$16 占` or `$5 and`
    }
  }
  return false
}

function collectSingleDollars(text: string, ranges: TextRange[]): number[] {
  const dollars: number[] = []
  let rangeIndex = 0
  for (let i = 0; i < text.length; i++) {
    while (rangeIndex < ranges.length && ranges[rangeIndex].end <= i) rangeIndex += 1
    const protectedRange = ranges[rangeIndex]
    if (protectedRange && i >= protectedRange.start && i < protectedRange.end) continue
    if (text[i] !== '$' || isEscapedAt(text, i)) continue
    if (text[i + 1] === '$') {
      i += 1 // display delimiter, never a single candidate
      continue
    }
    dollars.push(i)
  }
  return dollars
}

function collectDollarDecisions(text: string, codeRanges: TextRange[]): DollarDecisions {
  const masked = blankRanges(text, codeRanges)
  const ranges = mergeRanges([
    ...codeRanges,
    ...findDelimitedRanges(masked, '$$', '$$'),
    ...findDelimitedRanges(masked, '\\(', '\\)'),
    ...findDelimitedRanges(masked, '\\[', '\\]')
  ])
  const dollars = collectSingleDollars(text, ranges)
  const mathPairs: Array<[number, number]> = []
  const escapes: number[] = []

  let i = 0
  while (i < dollars.length) {
    const open = dollars[i]
    if (isLocalCurrencyDollar(text, open)) {
      escapes.push(open)
      i += 1
      continue
    }
    const close = dollars[i + 1]
    if (close === undefined) {
      i += 1
      continue
    }
    if (isLocalCurrencyDollar(text, close)) {
      escapes.push(open, close)
      i += 2
      continue
    }
    if (isLikelyInlineMathSpan(text.slice(open + 1, close))) {
      mathPairs.push([open, close])
    } else {
      escapes.push(open, close)
    }
    i += 2
  }

  return { mathPairs, escapes }
}

/** Escape non-formula single-dollar candidates without touching protected spans. */
export function escapeNonMathDollars(content: string): string {
  const { escapes } = collectDollarDecisions(content, getCodeRanges(content))
  if (escapes.length === 0) return content
  let result = ''
  let cursor = 0
  for (const pos of escapes) {
    result += `${content.slice(cursor, pos)}\\${content[pos]}`
    cursor = pos + 1
  }
  return result + content.slice(cursor)
}

export function containsMath(text: string): boolean {
  if (!text || typeof text !== 'string') {
    return false
  }
  if (hasFencedMath(text)) {
    return true
  }
  const codeRanges = getCodeRanges(text)
  const withoutCode = blankRanges(text, codeRanges)

  if (/\\\(.*?\\\)/s.test(withoutCode)) {
    return true
  }
  if (/\\\[.*?\\\]/s.test(withoutCode)) {
    return true
  }
  if (/\$\$[\s\S]*?\$\$/s.test(withoutCode)) {
    return true
  }

  return collectDollarDecisions(text, codeRanges).mathPairs.length > 0
}
