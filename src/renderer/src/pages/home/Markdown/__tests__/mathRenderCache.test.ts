import { render } from '@testing-library/react'
import type { Element, ElementContent, Root } from 'hast'
import { createElement } from 'react'
import ReactMarkdown from 'react-markdown'
import rehypeKatex from 'rehype-katex'
import rehypeRaw from 'rehype-raw'
import remarkMath from 'remark-math'
import { type PluggableList, unified } from 'unified'
import { describe, expect, it, vi } from 'vitest'

import { createCachedRehypeKatex, createMathRenderCache, MAX_MATH_RENDER_CACHE_ENTRIES } from '../mathRenderCache'

type RenderCall = { value: string; displayMode: boolean; options: unknown }

function inline(value: string): Root {
  return {
    type: 'root',
    children: [
      {
        type: 'element',
        tagName: 'p',
        properties: {},
        children: [
          {
            type: 'element',
            tagName: 'span',
            properties: { className: ['math-inline'] },
            children: [{ type: 'text', value }]
          }
        ]
      }
    ]
  }
}

function display(value: string): Root {
  const tree = inline(value)
  const paragraph = tree.children[0] as Element
  const math = paragraph.children[0] as Element
  math.properties.className = ['math-display']
  return tree
}

function preCode(value: string): Root {
  return {
    type: 'root',
    children: [
      {
        type: 'element',
        tagName: 'pre',
        properties: {},
        children: [
          {
            type: 'element',
            tagName: 'code',
            properties: { className: ['language-math'] },
            children: [{ type: 'text', value }]
          }
        ]
      }
    ]
  }
}

function replace(parent: Root | Element, target: ElementContent, replacement: ElementContent): void {
  const index = parent.children.indexOf(target)
  if (index >= 0) parent.children.splice(index, 1, replacement)
}

/** A stand-in for rehype-katex whose "render" is directly observable. */
function createFakeKatex(render: (call: RenderCall) => void): typeof rehypeKatex {
  const plugin = () => (tree: Root) => {
    const visit = (parent: Root | Element) => {
      for (const child of [...parent.children]) {
        if (child.type !== 'element') continue
        const classNames = Array.isArray(child.properties.className) ? child.properties.className : []

        if (child.tagName === 'pre' && child.children.length === 1 && child.children[0].type === 'element') {
          const code = child.children[0]
          const codeClasses = Array.isArray(code.properties.className) ? code.properties.className : []
          if (codeClasses.includes('language-math') && code.children.length === 1 && code.children[0].type === 'text') {
            const value = code.children[0].value
            render({ value, displayMode: true, options: undefined })
            replace(parent, child, { type: 'text', value: `[D:${value}]` })
            continue
          }
        }

        if (
          (classNames.includes('math-inline') || classNames.includes('math-display')) &&
          child.children.length === 1 &&
          child.children[0].type === 'text'
        ) {
          const value = child.children[0].value
          const displayMode = classNames.includes('math-display')
          render({ value, displayMode, options: undefined })
          replace(parent, child, { type: 'text', value: `[${displayMode ? 'D' : 'I'}:${value}]` })
          continue
        }

        visit(child)
      }
    }
    visit(tree)
  }
  return plugin as unknown as typeof rehypeKatex
}

function transformOf(plugin: unknown): (tree: Root, file: unknown) => void {
  const factory = plugin as (options?: unknown) => unknown
  return factory(undefined) as (tree: Root, file: unknown) => void
}

function applyTransform<TFile>(transform: (tree: Root, file: TFile) => unknown, tree: Root): Root {
  const file = {
    messages: [] as unknown[],
    message: () => ({})
  } as unknown as TFile
  transform(tree, file)
  return tree
}

function apply(plugin: unknown, tree: Root): Root {
  return applyTransform(transformOf(plugin), tree)
}

function cachedPlugin(
  cache: ReturnType<typeof createMathRenderCache>,
  rehype: typeof rehypeKatex,
  settings?: Record<string, unknown>
) {
  return createCachedRehypeKatex({
    cache,
    rehypeKatex: rehype,
    settings: settings as never
  })
}

describe('streaming math render cache', () => {
  it('reuses an identical formula from the per-block cache', () => {
    const render = vi.fn()
    const cache = createMathRenderCache()
    const plugin = cachedPlugin(cache, createFakeKatex(render))

    const first = apply(plugin, inline('e^{i\\pi}'))
    const second = apply(plugin, inline('e^{i\\pi}'))

    expect(render).toHaveBeenCalledTimes(1)
    expect(cache.size).toBe(1)
    expect(JSON.stringify(second)).toEqual(JSON.stringify(first))
    expect(second.children[0]).toMatchObject({ children: [{ value: '[I:e^{i\\pi}]' }] })
  })

  it('recomputes when the formula source changes', () => {
    const render = vi.fn()
    const plugin = cachedPlugin(createMathRenderCache(), createFakeKatex(render))

    apply(plugin, inline('x'))
    apply(plugin, inline('y'))

    expect(render.mock.calls.map((call) => call[0].value)).toEqual(['x', 'y'])
  })

  it('keys inline and display mode separately', () => {
    const render = vi.fn()
    const plugin = cachedPlugin(createMathRenderCache(), createFakeKatex(render))

    apply(plugin, inline('x'))
    apply(plugin, display('x'))
    apply(plugin, inline('x'))
    apply(plugin, display('x'))

    expect(render.mock.calls.map((call) => call[0].displayMode)).toEqual([false, true])
  })

  it('does not share cache entries across blocks', () => {
    const render = vi.fn()
    const fake = createFakeKatex(render)
    const blockA = cachedPlugin(createMathRenderCache(), fake)
    const blockB = cachedPlugin(createMathRenderCache(), fake)

    apply(blockA, inline('x'))
    apply(blockB, inline('x'))
    apply(blockA, inline('x'))
    apply(blockB, inline('x'))

    expect(render).toHaveBeenCalledTimes(2)
  })

  it('includes the plugin options in the cache key and bypasses unkeyable options', () => {
    const render = vi.fn()
    const cache = createMathRenderCache()
    const red = cachedPlugin(cache, createFakeKatex(render), { errorColor: '#ff0000' })
    const blue = cachedPlugin(cache, createFakeKatex(render), { errorColor: '#0000ff' })

    apply(red, inline('x'))
    apply(blue, inline('x'))
    expect(render).toHaveBeenCalledTimes(2)
    expect(cache.size).toBe(2)

    const unkeyable = cachedPlugin(cache, createFakeKatex(render), { trust: () => true })
    apply(unkeyable, inline('x'))
    apply(unkeyable, inline('x'))
    expect(render).toHaveBeenCalledTimes(4)
  })

  it('evicts the least recently used entry and stays bounded', () => {
    const render = vi.fn()
    const cache = createMathRenderCache(2)
    const plugin = cachedPlugin(cache, createFakeKatex(render))

    for (const value of ['a', 'b', 'c']) apply(plugin, inline(value))
    expect(cache.size).toBe(2)

    apply(plugin, inline('a'))
    expect(render).toHaveBeenCalledTimes(4)
    apply(plugin, inline('b'))
    apply(plugin, inline('c'))
    expect(render).toHaveBeenCalledTimes(6)
    expect(cache.size).toBe(2)

    const defaultCache = createMathRenderCache()
    for (let i = 0; i < MAX_MATH_RENDER_CACHE_ENTRIES + 10; i++) {
      defaultCache.set(`key-${i}`, [])
    }
    expect(defaultCache.size).toBe(MAX_MATH_RENDER_CACHE_ENTRIES)
  })

  it('keeps rehype-katex output identical on first render and cache hit', () => {
    const cache = createMathRenderCache()
    const plugin = cachedPlugin(cache, rehypeKatex)

    for (const build of [inline, display, preCode]) {
      const baseline = build('\\frac{a}{b}')
      applyTransform(rehypeKatex(), baseline)

      const first = build('\\frac{a}{b}')
      const second = build('\\frac{a}{b}')
      apply(plugin, first)
      apply(plugin, second)

      expect(JSON.stringify(first)).toEqual(JSON.stringify(baseline))
      expect(JSON.stringify(second)).toEqual(JSON.stringify(baseline))
    }
  })

  it('renders identical ReactMarkdown DOM on a cache hit', () => {
    const content = 'Euler $e^{i\\pi}$ and display $$x^2$$'
    const remarkPlugins: PluggableList = [[remarkMath, { singleDollarTextMath: true }]]
    const baseline = render(createElement(ReactMarkdown, { remarkPlugins, rehypePlugins: [rehypeKatex] }, content))
    const baselineHtml = baseline.container.innerHTML
    baseline.unmount()

    const cache = createMathRenderCache()
    const plugin = cachedPlugin(cache, rehypeKatex)
    const cached = render(createElement(ReactMarkdown, { remarkPlugins, rehypePlugins: [plugin] }, content))
    expect(cached.container.innerHTML).toBe(baselineHtml)

    cached.rerender(createElement(ReactMarkdown, { remarkPlugins, rehypePlugins: [plugin] }, content))
    expect(cached.container.innerHTML).toBe(baselineHtml)
    expect(cache.size).toBe(2)
  })

  it('does not absorb neighbouring raw math output when capturing a cached scope', () => {
    // rehype-raw turns the raw HTML into sibling elements; the nested <em>
    // makes the middle scope non-cacheable, but the real plugin still renders
    // it on the same pass. Capture must stop at that scope's own markers.
    const rawTree = (): Root => ({
      type: 'root',
      children: [
        {
          type: 'element',
          tagName: 'p',
          properties: {},
          children: [
            { type: 'raw', value: '<span class="math-inline">x</span>' },
            { type: 'raw', value: '<span class="math-inline"><em>a</em>b</span>' },
            { type: 'raw', value: '<span class="math-inline">y</span>' }
          ]
        }
      ]
    })
    const baseline = unified()
      .use(rehypeRaw)
      .use(() => rehypeKatex())
      .runSync(rawTree())

    const cache = createMathRenderCache()
    const plugin = cachedPlugin(cache, rehypeKatex)
    const first = unified()
      .use(rehypeRaw)
      .use(plugin as never)
      .runSync(rawTree())
    const second = unified()
      .use(rehypeRaw)
      .use(plugin as never)
      .runSync(rawTree())

    expect(cache.size).toBe(2)
    expect(JSON.stringify(first)).toEqual(JSON.stringify(baseline))
    expect(JSON.stringify(second)).toEqual(JSON.stringify(baseline))
  })

  it('fails closed for pre/code math whose value covers the whole pre scope', () => {
    const canonical = (value: string): Root => ({
      type: 'root',
      children: [
        {
          type: 'element',
          tagName: 'pre',
          properties: {},
          children: [
            {
              type: 'element',
              tagName: 'code',
              properties: { className: ['language-math'] },
              children: [{ type: 'text', value }]
            }
          ]
        }
      ]
    })
    const withSiblingText = (prefix: string, value: string): Root => {
      const tree = canonical(value)
      const pre = tree.children[0] as Element
      pre.children.unshift({ type: 'text', value: prefix })
      return tree
    }

    const cache = createMathRenderCache()
    const plugin = cachedPlugin(cache, rehypeKatex)

    // Canonical pre/code is cached with a key equal to toText(pre, 'pre').
    apply(plugin, canonical('x'))
    apply(plugin, canonical('x'))
    expect(cache.size).toBe(1)

    // A sibling text node changes the value the real plugin renders. It must
    // not hit the canonical entry, and must not be cached itself.
    for (const prefix of ['a', 'b', '\n']) {
      const expected = applyTransform(rehypeKatex(), withSiblingText(prefix, 'x'))
      const replay = apply(plugin, withSiblingText(prefix, 'x'))

      expect(JSON.stringify(replay)).toEqual(JSON.stringify(expected))
      expect(cache.size).toBe(1)
    }
  })

  it('fails closed on hidden code and never poisons a later canonical block', () => {
    // rehype-raw turns `hidden` into properties.hidden = true. rehype-katex's
    // toText(pre, {whitespace:'pre'}) uses the innerText algorithm, which skips
    // hidden elements, so a hidden <code> renders the empty formula while the
    // canonical <code> with the same text renders that text. The two must have
    // distinct cache outcomes.
    const rawHidden = (): Root => ({
      type: 'root',
      children: [{ type: 'raw', value: '<pre><code class="language-math" hidden>x</code></pre>' }]
    })
    const rawCanonical = (): Root => ({
      type: 'root',
      children: [{ type: 'raw', value: '<pre><code class="language-math">x</code></pre>' }]
    })
    const render = (tree: Root): Root =>
      unified()
        .use(rehypeRaw)
        .use(() => rehypeKatex())
        .runSync(tree)

    const hiddenBaseline = render(rawHidden())
    const canonicalBaseline = render(rawCanonical())

    const cache = createMathRenderCache()
    const plugin = cachedPlugin(cache, rehypeKatex)

    const hiddenFirst = unified()
      .use(rehypeRaw)
      .use(plugin as never)
      .runSync(rawHidden())
    const hiddenAgain = unified()
      .use(rehypeRaw)
      .use(plugin as never)
      .runSync(rawHidden())
    expect(cache.size).toBe(0)
    expect(JSON.stringify(hiddenFirst)).toEqual(JSON.stringify(hiddenBaseline))
    expect(JSON.stringify(hiddenAgain)).toEqual(JSON.stringify(hiddenBaseline))

    const canonical = unified()
      .use(rehypeRaw)
      .use(plugin as never)
      .runSync(rawCanonical())
    expect(JSON.stringify(canonical)).toEqual(JSON.stringify(canonicalBaseline))
    expect(cache.size).toBe(1)
  })

  it('cleans up markers and propagates the error when the delegate throws', () => {
    const throwingKatex = (() => () => {
      throw new Error('delegate exploded')
    }) as unknown as typeof rehypeKatex
    const cache = createMathRenderCache()
    const plugin = cachedPlugin(cache, throwingKatex)
    const tree = inline('x')
    const original = JSON.stringify(tree)

    expect(() => apply(plugin, tree)).toThrow('delegate exploded')
    expect(JSON.stringify(tree)).toBe(original)
    expect(cache.size).toBe(0)

    const hasEmptyTextMarker = (node: Element | Root): boolean =>
      node.children.some((child) => {
        if (child.type === 'text') return child.value === ''
        if (child.type === 'element') return hasEmptyTextMarker(child)
        return false
      })
    expect(hasEmptyTextMarker(tree.children[0] as Element)).toBe(false)
  })
})
