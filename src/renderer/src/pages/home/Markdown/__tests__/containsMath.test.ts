import remarkMath from 'remark-math'
import remarkParse from 'remark-parse'
import { unified } from 'unified'
import { describe, expect, it } from 'vitest'

import { containsMath, escapeNonMathDollars, isLikelyInlineMathSpan } from '../containsMath'

describe('containsMath - S7.6 conservative trigger', () => {
  it('does not trigger on ordinary Markdown', () => {
    expect(containsMath('Hello world')).toBe(false)
    expect(containsMath('# Heading\n\nThis is **bold** text.')).toBe(false)
    expect(containsMath('Just plain - list\n- item 1\n- item 2')).toBe(false)
    expect(containsMath('')).toBe(false)
    expect(containsMath('No math here, just $ sign alone')).toBe(false)
  })

  it('triggers on inline $...$ single dollar', () => {
    expect(containsMath('Euler $e^{i\\pi} = -1$ is famous')).toBe(true)
    expect(containsMath('Inline $a+b$ and more')).toBe(true)
    expect(containsMath('$x$')).toBe(true)
  })

  it('triggers on display $$...$$', () => {
    expect(containsMath('Display $$x^2$$ math')).toBe(true)
    expect(containsMath('$$\n\\frac{1}{2}\n$$')).toBe(true)
    expect(containsMath('Multiple $$a$$ and $$b$$')).toBe(true)
  })

  it('triggers on bracket forms after preprocessing', () => {
    expect(containsMath('Inline \\(a+b\\) test')).toBe(true)
    expect(containsMath('Display \\[a+b\\] test')).toBe(true)
    expect(containsMath('Mixed \\(x\\) and \\[y\\]')).toBe(true)
  })

  it('does not trigger for math inside fenced code blocks', () => {
    expect(containsMath('```\n$x$\n```')).toBe(false)
    expect(containsMath('```js\n$x$\n```')).toBe(false)
    expect(containsMath('```\n\\(a\\)\n```')).toBe(false)
  })

  it('triggers for fenced math language exactly', () => {
    expect(containsMath('```math\nE=mc^2\n```')).toBe(true)
    expect(containsMath('Some text\n```math\nx^2\n```\nmore')).toBe(true)
    expect(containsMath('```math extra\ncontent\n```')).toBe(true)
    expect(containsMath('```math\na\n``` and $b$')).toBe(true)
  })

  it('does not trigger for non-math fence names or case variants', () => {
    expect(containsMath('```Math\n$x$\n```')).toBe(false)
    expect(containsMath('```MATH\nx\n```')).toBe(false)
    expect(containsMath('```mathematics\nx\n```')).toBe(false)
    expect(containsMath('```matha\nx\n```')).toBe(false)
    expect(containsMath('```\n```math\n```')).toBe(false)
  })

  it('fenced math qualifies before ordinary fence stripping', () => {
    // This ensures the fence itself qualifies even though stripping would blank fences
    expect(containsMath('```math\n$$x$$\n```')).toBe(true)
    expect(containsMath('```math\n\\(a\\)\n```')).toBe(true)
  })

  it('does not trigger for math inside inline code', () => {
    expect(containsMath('`$x$`')).toBe(false)
    expect(containsMath('`$$x$$` code')).toBe(false)
    expect(containsMath('`\\(a\\)`')).toBe(false)
  })

  it('triggers when math is outside code even if code also contains dollars', () => {
    expect(containsMath('Text $a$ and `code $b$`')).toBe(true)
    expect(containsMath('`code` then $$x$$')).toBe(true)
    expect(containsMath('```\ncode\n```\n$y$')).toBe(true)
  })

  it('classifies currency and real math on the same line', () => {
    // `$5 and $` is prose; the later `$x$` is still a genuine formula.
    expect(containsMath('Price $5 and $x$ math')).toBe(true)
    expect(escapeNonMathDollars('Price $5 and $x$ math')).toBe('Price \\$5 and $x$ math')
    expect(containsMath('Price $5 and $x^2$ math')).toBe(true)
    expect(containsMath('a $b$ c')).toBe(true)
  })

  it('handles multiline and edge cases', () => {
    expect(containsMath('line1 $a$\\nline2')).toBe(true)
    expect(containsMath('$$a\\nb$$')).toBe(true)
    expect(containsMath('text without closing $ only')).toBe(false)
    expect(containsMath('$$unclosed display')).toBe(false)
  })

  it('triggers for tilde fenced math language', () => {
    expect(containsMath('~~~math\nE=mc^2\n~~~')).toBe(true)
    expect(containsMath('Some text\n~~~math\nx\n~~~\nmore')).toBe(true)
    expect(containsMath('~~~math extra\ncontent\n~~~')).toBe(true)
    expect(containsMath('~~~math\n$$x$$\n~~~')).toBe(true)
  })

  it('triggers for 4+ backtick and tilde fences', () => {
    expect(containsMath('````math\nx\n````')).toBe(true)
    expect(containsMath('````math extra\ncontent\n````')).toBe(true)
    expect(containsMath('~~~~math\nx\n~~~~')).toBe(true)
    expect(containsMath('~~~~~math\nx\n~~~~~')).toBe(true)
    expect(containsMath('`````math\nx\n`````')).toBe(true)
  })

  it('matching closer: longer opener not closed by shorter', () => {
    // Longer opener must not be closed by shorter fence - content remains inside
    // Math fence with 4 backticks should remain math even if inner shorter fence present
    expect(containsMath('````math\ncontent\n```\nmore\n````')).toBe(true)
    expect(containsMath('~~~~math\ncontent\n~~~\nmore\n~~~~')).toBe(true)
    // Ordinary long fence containing math delimiters: shorter inner fence does not close outer, so delimiters remain inside and should NOT trigger
    expect(containsMath('````\n$x$\n```\n$y$\n````')).toBe(false)
    expect(containsMath('~~~~\n$x$\n~~~\n~~~~')).toBe(false)
    // Matching closer does close and next math outside should trigger
    expect(containsMath('````\ncode\n````\n$y$')).toBe(true)
  })

  it('triggers for unclosed streaming fences', () => {
    expect(containsMath('```math\nE=mc^2')).toBe(true)
    expect(containsMath('~~~math\nx^2')).toBe(true)
    expect(containsMath('````math\nunclosed content')).toBe(true)
    expect(containsMath('Some text\n```math\nstreaming...')).toBe(true)
    // Unclosed ordinary fence containing delimiter should NOT trigger
    expect(containsMath('```\n$x$')).toBe(false)
    expect(containsMath('~~~\n$x$')).toBe(false)
    expect(containsMath('````\n$x$\nmore without close')).toBe(false)
  })

  it('handles indentation up to 3 spaces for fences', () => {
    expect(containsMath('   ```math\nx\n```')).toBe(true)
    expect(containsMath('  ~~~math\nx\n~~~')).toBe(true)
    expect(containsMath('   ````math\nx\n````')).toBe(true)
    expect(containsMath(' ```math\nx\n```')).toBe(true)
    // 4 spaces is indented code, not fenced math - should not trigger as math fence (but $ outside would still trigger)
    expect(containsMath('    ```math\nx\n```')).toBe(false)
    // Indented ordinary fence should still blank content
    expect(containsMath('   ```\n$x$\n   ```')).toBe(false)
    expect(containsMath('  ~~~\n$x$\n  ~~~')).toBe(false)
  })

  it('case variants and non-math language do not trigger as fences', () => {
    expect(containsMath('~~~Math\n$x$\n~~~')).toBe(false)
    expect(containsMath('~~~MATH\nx\n~~~')).toBe(false)
    expect(containsMath('````Math\nx\n````')).toBe(false)
    expect(containsMath('```mathematics\nx\n```')).toBe(false)
    expect(containsMath('~~~mathematics\nx\n~~~')).toBe(false)
    expect(containsMath('```matha\nx\n```')).toBe(false)
    expect(containsMath('~~~matha\nx\n~~~')).toBe(false)
    expect(containsMath('```python\nx\n```')).toBe(false)
  })

  it('ordinary tilde/long/unclosed fences containing delimiters do not trigger', () => {
    expect(containsMath('~~~\n$x$\n~~~')).toBe(false)
    expect(containsMath('~~~\n$$x$$\n~~~')).toBe(false)
    expect(containsMath('~~~\n\\(a\\)\n~~~')).toBe(false)
    expect(containsMath('````\n$x$\n````')).toBe(false)
    expect(containsMath('~~~~\n$$x$$\n~~~~')).toBe(false)
    expect(containsMath('```\n$x$\n')).toBe(false)
    expect(containsMath('~~~\n$x$\n')).toBe(false)
    expect(containsMath('````\n$$x$$\n')).toBe(false)
    expect(containsMath('~~~\n`$x$`\n~~~')).toBe(false)
  })

  it('info-string first token must be exactly lowercase math', () => {
    expect(containsMath('```math\nx\n```')).toBe(true)
    expect(containsMath('```math extra\nx\n```')).toBe(true)
    expect(containsMath('```math   extra  tokens\nx\n```')).toBe(true)
    expect(containsMath('``` math\nx\n```')).toBe(true)
    expect(containsMath('```  math  \nx\n```')).toBe(true)
    expect(containsMath('~~~math extra\nx\n~~~')).toBe(true)
    expect(containsMath('````math extra\nx\n````')).toBe(true)
    expect(containsMath('```matha\nx\n```')).toBe(false)
    expect(containsMath('``` mathematics\nx\n```')).toBe(false)
    expect(containsMath('```Math extra\nx\n```')).toBe(false)
    expect(containsMath('```MATH\nx\n```')).toBe(false)
    // Backtick info containing backtick is invalid fence - should not count as math
    expect(containsMath('```math`extra\nx\n```')).toBe(false)
  })

  it('math fence inside ordinary fence is not considered outside math (stateful)', () => {
    expect(containsMath('```\n```math\n```\n```')).toBe(false)
    expect(containsMath('~~~\n~~~math\n~~~\n~~~')).toBe(false)
    expect(containsMath('````\n```math\nx\n```\n````')).toBe(false)
  })

  it('does not trigger for math inside tilde/long inline and fenced mixed', () => {
    expect(containsMath('``$x$``')).toBe(false)
    expect(containsMath('```code $x$``` should not but $y$ outside')).toBe(true)
    expect(containsMath('~~~code $x$~~~ then text')).toBe(false)
  })
})

function countMathNodes(text: string, type: 'inlineMath' | 'math'): number {
  const tree = unified().use(remarkParse).use(remarkMath, { singleDollarTextMath: true }).parse(text)
  return (JSON.stringify(tree).match(new RegExp(`"type":"${type}"`, 'g')) ?? []).length
}

describe('currency dollars vs inline math (a-i)', () => {
  it.each([
    ['x^2 + y^2 = z^2', true],
    ['E = mc^2', true],
    ['\\alpha + \\beta = \\gamma', true],
    ['f(x) = \\int_0^\\infty e^{-x^2} dx', true],
    ['a_n = a_1 + (n-1)d', true],
    ['2 + [1] = 3', true],
    ['x', true],
    ['n', true],
    ['16.2/小时', false],
    ['5，公式 ', false],
    ['5', false],
    ['16.2', false],
    ['1,234.56', false],
    ['hello world', false],
    ['line1\nline2', false],
    ['bold **text**', false],
    ['\\text{中文}', true]
  ] as const)('isLikelyInlineMathSpan(%j) is %s', (span, expected) => {
    expect(isLikelyInlineMathSpan(span)).toBe(expected)
  })

  const samples = [
    {
      label: 'a - hourly wage with bold and range',
      input: '芝加哥 2025 年最低工资是 **$16.2/小时**，普通服务员、司机、仓库工基本是 $18-$22/小时。',
      escaped: '芝加哥 2025 年最低工资是 **\\$16.2/小时**，普通服务员、司机、仓库工基本是 \\$18-\\$22/小时。',
      math: false,
      inlineMath: 0,
      displayMath: 0
    },
    {
      label: 'b - sandwich price and tip',
      input: '一个三明治 $12，再加税 + 小费到手大概 $16。也就是说，**干不到 1 小时活就赚回来了。**',
      escaped: '一个三明治 \\$12，再加税 + 小费到手大概 \\$16。也就是说，**干不到 1 小时活就赚回来了。**',
      math: false,
      inlineMath: 0,
      displayMath: 0
    },
    {
      label: 'c - big mac price repeated',
      input: '美国一个巨无霸 $6， 中国一个巨无霸 24 块钱左右。美国花 $6 感觉一样',
      escaped: '美国一个巨无霸 \\$6， 中国一个巨无霸 24 块钱左右。美国花 \\$6 感觉一样',
      math: false,
      inlineMath: 0,
      displayMath: 0
    },
    {
      label: 'd - wage at start',
      input: '$16 占 1 小时工资，你占 1 小时工资去吃，就是 **30-50 块钱**。',
      escaped: '\\$16 占 1 小时工资，你占 1 小时工资去吃，就是 **30-50 块钱**。',
      math: false,
      inlineMath: 0,
      displayMath: 0
    },
    {
      label: 'd - wage alternate suffix',
      input: '$16 占 1 小时工资，你占 1 小时工资去吃，就是 **35-50 元**。',
      escaped: '\\$16 占 1 小时工资，你占 1 小时工资去吃，就是 **35-50 元**。',
      math: false,
      inlineMath: 0,
      displayMath: 0
    },
    {
      label: 'e - pythagoras',
      input: '$x^2 + y^2 = z^2$',
      escaped: '$x^2 + y^2 = z^2$',
      math: true,
      inlineMath: 1,
      displayMath: 0
    },
    {
      label: 'e - energy',
      input: '$E = mc^2$',
      escaped: '$E = mc^2$',
      math: true,
      inlineMath: 1,
      displayMath: 0
    },
    {
      label: 'e - greek',
      input: '$\\alpha + \\beta = \\gamma$',
      escaped: '$\\alpha + \\beta = \\gamma$',
      math: true,
      inlineMath: 1,
      displayMath: 0
    },
    {
      label: 'e - integral',
      input: '$f(x) = \\int_0^\\infty e^{-x^2} dx$',
      escaped: '$f(x) = \\int_0^\\infty e^{-x^2} dx$',
      math: true,
      inlineMath: 1,
      displayMath: 0
    },
    {
      label: 'f - arithmetic sequence in prose',
      input: '根据公式 $a_n = a_1 + (n-1)d$，可以求出第 n 项。',
      escaped: '根据公式 $a_n = a_1 + (n-1)d$，可以求出第 n 项。',
      math: true,
      inlineMath: 1,
      displayMath: 0
    },
    {
      label: 'g - numeric arithmetic',
      input: '$2 + [1] = 3$',
      escaped: '$2 + [1] = 3$',
      math: true,
      inlineMath: 1,
      displayMath: 0
    },
    {
      label: 'h - mixed currency and formula line',
      input: '价格 $5，公式 $x^2$ 结束。',
      escaped: '价格 \\$5，公式 $x^2$ 结束。',
      math: true,
      inlineMath: 1,
      displayMath: 0
    },
    {
      label: 'i - display math',
      input: '$$x^2$$',
      escaped: '$$x^2$$',
      math: true,
      // remark-math represents inline `$$...$$` as an inlineMath node; only
      // the escaping must leave the delimiter untouched here.
      inlineMath: 1,
      displayMath: 0
    },
    {
      label: 'i - inline code',
      input: '`$5`',
      escaped: '`$5`',
      math: false,
      inlineMath: 0,
      displayMath: 0
    },
    {
      label: 'i - fenced code',
      input: '```\\n$x$\\n```',
      escaped: '```\\n$x$\\n```',
      math: false,
      inlineMath: 0,
      displayMath: 0
    },
    {
      label: 'i - already escaped dollar',
      input: '已转义 \\$5',
      escaped: '已转义 \\$5',
      math: false,
      inlineMath: 0,
      displayMath: 0
    },
    {
      label: 'i - isolated dollar',
      input: '单个孤立 $5',
      escaped: '单个孤立 $5',
      math: false,
      inlineMath: 0,
      displayMath: 0
    }
  ] as const

  it.each(samples)('$label', ({ input, escaped, math, inlineMath, displayMath }) => {
    expect(containsMath(input)).toBe(math)
    expect(escapeNonMathDollars(input)).toBe(escaped)
    expect(countMathNodes(escaped, 'inlineMath')).toBe(inlineMath)
    expect(countMathNodes(escaped, 'math')).toBe(displayMath)
  })

  it('is deterministic for streamed prefixes and idempotent', () => {
    const prefix = '价格 $5，公式 $x^2'
    const complete = '价格 $5，公式 $x^2$ 结束。'
    expect(escapeNonMathDollars(prefix)).toBe('价格 \\$5，公式 $x^2')
    expect(escapeNonMathDollars(complete)).toBe('价格 \\$5，公式 $x^2$ 结束。')
    expect(escapeNonMathDollars(escapeNonMathDollars(complete))).toBe(escapeNonMathDollars(complete))
  })

  it('handles long repeated messages linearly', () => {
    const input = '价格 $5，公式 $x^2$ 结束。'.repeat(500)
    const escaped = escapeNonMathDollars(input)
    expect(escaped.length).toBe(input.length + 500)
    expect(escaped.match(/\\\$5/g)).toHaveLength(500)
    expect(escaped.match(/\$x\^2\$/g)).toHaveLength(500)
  })
})
