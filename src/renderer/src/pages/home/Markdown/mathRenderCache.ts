import type { Element, ElementContent, Parent, Root, Text } from 'hast'
import type rehypeKatexDefault from 'rehype-katex'
import type { Options as RehypeKatexOptions } from 'rehype-katex'
import type { Pluggable } from 'unified'

/**
 * Per-block cache for already-rendered KaTeX output.
 *
 * rehype-katex 7 exposes only a plugin factory: its transformer calls
 * `katex.renderToString` and `fromHtmlIsomorphic` for every math element and
 * accepts no render callback. This wrapper therefore delegates the actual
 * render to the original plugin, captures the HAST nodes it inserted, and on a
 * later identical snapshot splices clones of those nodes directly. No whole
 * Markdown AST, DOM, or cross-block data is retained.
 */

const CACHE_FORMAT = 'math-render-cache-v1'
const MATH_CLASS_NAMES = ['language-math', 'math-display', 'math-inline'] as const
const CACHED_PLUGIN_MARKER = '__isCachedRehypeKatex'

export const MAX_MATH_RENDER_CACHE_ENTRIES = 128

type ScopeKind = 'pre-code' | 'element'

type Transformer = (tree: Root, file: unknown) => unknown

interface MathScope {
  parent: Parent
  scope: Element
  key: string
}

interface PendingCapture {
  scope: MathScope
  before: Text
  after: Text
}

export interface MathRenderCache {
  readonly size: number
  clear(): void
  get(key: string): readonly ElementContent[] | undefined
  set(key: string, nodes: readonly ElementContent[]): void
}

export interface CachedRehypeKatexOptions {
  cache: MathRenderCache
  rehypeKatex: typeof rehypeKatexDefault
  /** Must match the options passed to the real rehype-katex plugin. */
  settings?: RehypeKatexOptions | null
}

function canonicalize(value: unknown, seen: WeakSet<object>): string | null {
  if (value === null) return 'null'
  const type = typeof value
  if (type === 'string' || type === 'boolean') return JSON.stringify(value)
  if (type === 'number') return Number.isFinite(value) ? JSON.stringify(value) : null
  // Functions, symbols, bigints and undefined cannot be keyed precisely.
  if (type !== 'object') return null

  const object = value as object
  if (seen.has(object)) return null
  seen.add(object)

  let result: string | null
  if (Array.isArray(value)) {
    const parts = value.map((item) => canonicalize(item, seen))
    result = parts.some((part) => part === null) ? null : `[${parts.join(',')}]`
  } else {
    const record = value as Record<string, unknown>
    const parts: string[] = []
    result = null
    let complete = true
    for (const key of Object.keys(record).sort()) {
      const serialized = canonicalize(record[key], seen)
      if (serialized === null) {
        complete = false
        break
      }
      parts.push(`${JSON.stringify(key)}:${serialized}`)
    }
    if (complete) result = `{${parts.join(',')}}`
  }

  seen.delete(object)
  return result
}

function serializeSettings(settings: RehypeKatexOptions | null | undefined): string | null {
  return canonicalize(settings ?? {}, new WeakSet<object>())
}

function mathClassNames(element: Element): string[] | null {
  const className = element.properties.className
  return Array.isArray(className) ? className.filter((name) => typeof name === 'string') : null
}

function hasMathClass(nodes: readonly ElementContent[]): boolean {
  return nodes.some((node) => {
    if (node.type !== 'element') return false
    const classNames = mathClassNames(node)
    if (classNames?.some((name) => (MATH_CLASS_NAMES as readonly string[]).includes(name))) return true
    return hasMathClass(node.children)
  })
}

function cloneContent(value: unknown): ElementContent {
  if (Array.isArray(value)) return value.map(cloneContent) as unknown as ElementContent
  if (value !== null && typeof value === 'object') {
    const cloned: Record<string, unknown> = {}
    for (const [key, item] of Object.entries(value)) cloned[key] = cloneContent(item)
    return cloned as unknown as ElementContent
  }
  return value as ElementContent
}

function collectScopes(node: Parent, parent: Parent | null, configKey: string, out: MathScope[]): void {
  for (const child of node.children) {
    if (child.type !== 'element') continue
    const classNames = mathClassNames(child)
    if (!classNames || !classNames.some((name) => (MATH_CLASS_NAMES as readonly string[]).includes(name))) {
      collectScopes(child, node, configKey, out)
      continue
    }

    let scope = child
    const source = child
    let scopeParent: Parent | null = node
    let displayMode = classNames.includes('math-display')
    let scopeKind: ScopeKind = 'element'

    // Mirrors rehype-katex: a code.language-math inside a pre replaces the pre.
    const pre = node as Element
    if (
      child.tagName === 'code' &&
      classNames.includes('language-math') &&
      node.type === 'element' &&
      pre.tagName === 'pre'
    ) {
      if (!parent) continue
      scope = pre
      scopeParent = parent
      displayMode = true
      scopeKind = 'pre-code'

      // rehype-katex renders `toText(scope, {whitespace: 'pre'})` where scope
      // is the whole <pre>. Only the canonical `<pre><code class="language-math">text</code></pre>`
      // shape has a value identical to the code's single text child. Any
      // surrounding whitespace or sibling text changes that value. A `hidden`
      // code (or pre) is even worse: toText's innerText algorithm skips hidden
      // elements, so the rendered value is empty while the code text is not.
      // All such shapes fail closed to the original plugin.
      if (
        scope.children.length !== 1 ||
        scope.children[0] !== source ||
        Boolean(pre.properties.hidden) ||
        Boolean(source.properties.hidden)
      ) {
        continue
      }
    }

    // rehype-katex returns SKIP after handling a math element, so its
    // descendants are never rendered. No-parent elements are the sole case
    // where the original plugin returns without SKIP.
    if (!scopeParent) {
      collectScopes(child, node, configKey, out)
      continue
    }

    // Only cache the unambiguous single-text-node shape. Other shapes may be
    // affected by toText(scope, {whitespace: 'pre'}) normalization, so they are
    // left entirely to the original plugin.
    if (source.children.length !== 1 || source.children[0].type !== 'text') continue

    const value = source.children[0].value
    const key = JSON.stringify([CACHE_FORMAT, configKey, value, displayMode, scopeKind])
    out.push({ parent: scopeParent, scope, key })
  }
}

function messageCount(file: unknown): number | null {
  if (file === null || typeof file !== 'object') return null
  const messages = (file as { messages?: unknown }).messages
  return Array.isArray(messages) ? messages.length : null
}

export function createMathRenderCache(limit = MAX_MATH_RENDER_CACHE_ENTRIES): MathRenderCache {
  const entries = new Map<string, readonly ElementContent[]>()

  return {
    get size() {
      return entries.size
    },
    clear() {
      entries.clear()
    },
    get(key) {
      const hit = entries.get(key)
      if (!hit) return undefined
      entries.delete(key)
      entries.set(key, hit)
      return hit
    },
    set(key, nodes) {
      entries.delete(key)
      entries.set(key, nodes)
      while (entries.size > limit) {
        const oldest = entries.keys().next()
        if (oldest.done) break
        entries.delete(oldest.value)
      }
    }
  }
}

export function createCachedRehypeKatex({ cache, rehypeKatex, settings = null }: CachedRehypeKatexOptions): Pluggable {
  const cachedRehypeKatex = (options?: RehypeKatexOptions | null) => {
    // Unified passes tuple options to the plugin; Markdown.tsx passes none, so
    // the wrapper's configured settings are the effective ones there.
    const effectiveOptions = options === undefined ? settings : options
    const configKey = serializeSettings(effectiveOptions)
    const transform = rehypeKatex(effectiveOptions ?? undefined) as unknown as Transformer | undefined

    return (tree: Root, file: unknown): void => {
      if (typeof transform !== 'function') return
      if (configKey === null) {
        transform(tree, file)
        return
      }

      const scopes: MathScope[] = []
      collectScopes(tree, null, configKey, scopes)

      const pending: PendingCapture[] = []
      const touchedParents = new Set<Parent>()
      const markers = new Set<Text>()

      for (const scope of scopes) {
        const hit = cache.get(scope.key)
        if (!hit) continue
        const index = scope.parent.children.indexOf(scope.scope)
        if (index < 0) continue
        scope.parent.children.splice(index, 1, ...hit.map((node) => cloneContent(node)))
      }

      // Bracket every uncached scope with two markers. The replacement range is
      // then strictly (before, after): a marker pair never extends into a
      // neighbouring math element that the original plugin renders on this
      // same pass (including unmarked / non-cacheable siblings introduced by
      // rehype-raw).
      for (const scope of scopes) {
        const index = scope.parent.children.indexOf(scope.scope)
        if (index < 0) continue
        const before: Text = { type: 'text', value: '' }
        const after: Text = { type: 'text', value: '' }
        markers.add(before)
        markers.add(after)
        touchedParents.add(scope.parent)
        scope.parent.children.splice(index, 1, before, scope.scope, after)
        pending.push({ scope, before, after })
      }

      // Clean up the markers in `finally`: the delegate is third-party code and
      // may throw (for example an unexpected tokenizer error). On any throw the
      // exception must propagate unchanged, but the temporary marker nodes must
      // never leak into the tree the caller owns.
      try {
        const beforeCount = messageCount(file)
        transform(tree, file)
        const afterCount = messageCount(file)

        if (beforeCount === afterCount) {
          for (const { scope, before, after } of pending) {
            const children = scope.parent.children
            const start = children.indexOf(before)
            const end = children.indexOf(after)
            if (start < 0 || end <= start) continue
            const rendered = children.slice(start + 1, end) as ElementContent[]
            if (rendered.length === 0 || hasMathClass(rendered)) continue
            cache.set(
              scope.key,
              rendered.map((node) => cloneContent(node))
            )
          }
        }
      } finally {
        for (const parent of touchedParents) {
          parent.children = parent.children.filter((child) => !markers.has(child as Text))
        }
      }
    }
  }

  Object.defineProperty(cachedRehypeKatex, CACHED_PLUGIN_MARKER, { value: true })
  return cachedRehypeKatex as Pluggable
}

export function isCachedRehypeKatex(plugin: unknown): boolean {
  return typeof plugin === 'function' && (plugin as unknown as Record<string, unknown>)[CACHED_PLUGIN_MARKER] === true
}
