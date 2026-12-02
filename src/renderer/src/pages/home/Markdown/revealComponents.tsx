import ImageViewer from '@renderer/components/ImageViewer'
import MarkdownShadowDOMRenderer from '@renderer/components/MarkdownShadowDOMRenderer'
import type { Element as HastElement, Node as HastNode } from 'hast'
import { type ComponentType, type FC, memo, type ReactNode, useCallback, useLayoutEffect, useRef } from 'react'
import type { Components } from 'react-markdown'

import CodeBlock from './CodeBlock'
import Link from './Link'
import MarkdownSvgRenderer from './MarkdownSvgRenderer'
import type { RevealRegistry } from './revealRegistry'
import Table from './Table'

interface RevealTextProps {
  registry: RevealRegistry
  text: string
  start: number
  end: number
}

/**
 * A single text node from the already-parsed document. `display: contents`
 * keeps inline/block layout exactly as the parser produced it; the frame
 * controller mutates only this node's visible prefix.
 */
const RevealText: FC<RevealTextProps> = memo(({ registry, text, start, end }) => {
  const keyRef = useRef<object>({})
  const elementRef = useRef<HTMLSpanElement | null>(null)
  const unitRef = useRef({ text, start, end })
  unitRef.current = { text, start, end }

  // Kept independent of the unit data: React must not swap this callback when
  // a snapshot updates an existing text node.
  const ref = useCallback(
    (element: HTMLSpanElement | null) => {
      elementRef.current = element
      if (element) registry.register(keyRef.current, element, unitRef.current)
      else registry.unregister(keyRef.current)
    },
    [registry]
  )

  // A growing text node keeps its DOM identity. Re-registering by the stable
  // wrapper key replaces the unit data without orphaning a stale closure.
  useLayoutEffect(() => {
    const element = elementRef.current
    if (element) registry.register(keyRef.current, element, { text, start, end })
  }, [end, registry, start, text])

  return (
    <span
      ref={ref}
      data-md-reveal-text=""
      data-md-source-start={start}
      data-md-source-end={end}
      style={{ display: 'contents' }}>
      {text}
    </span>
  )
})

RevealText.displayName = 'RevealText'

// These subtrees are intentionally presented as a structural snapshot: code,
// tables and formula markup have their own atomic rendering and copy/selection
// behavior. They are never faked character by character.
const ATOMIC_TAGS = new Set(['a', 'code', 'pre', 'table', 'svg', 'img', 'style', 'br', 'hr', 'span', 'sub', 'sup'])

const REVEALED_TAGS = [
  'p',
  'div',
  'strong',
  'em',
  'b',
  'i',
  'ul',
  'ol',
  'li',
  'blockquote',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'tr',
  'td',
  'th',
  'thead',
  'tbody',
  'details',
  'summary',
  'dl',
  'dt',
  'dd',
  'figure',
  'figcaption'
] as const

type RevealedTag = (typeof REVEALED_TAGS)[number] | 'span' | 'div' | 'p'

interface ElementWithNode {
  node?: HastNode
  children?: ReactNode
  [key: string]: unknown
}

const sourceRange = (node?: HastNode) => {
  const start = node?.position?.start.offset
  const end = node?.position?.end.offset
  return {
    'data-md-source-start': typeof start === 'number' ? start : undefined,
    'data-md-source-end': typeof end === 'number' ? end : undefined
  }
}

function wrapChildren(children: ReactNode, node: HastNode | undefined, registry: RevealRegistry, atomic: boolean) {
  if (atomic || !node || !('children' in node) || !Array.isArray(node.children)) return children
  const hastChildren = (node.children as readonly HastNode[]) ?? []
  const list = Array.isArray(children) ? children : [children]
  return list.map((child, index) => {
    const hastChild = hastChildren[index]
    if (
      typeof child === 'string' &&
      hastChild?.type === 'text' &&
      typeof hastChild.position?.start.offset === 'number' &&
      typeof hastChild.position?.end.offset === 'number'
    ) {
      return (
        <RevealText
          key={`md-reveal-${hastChild.position.start.offset}-${index}`}
          registry={registry}
          text={child}
          start={hastChild.position.start.offset}
          end={hastChild.position.end.offset}
        />
      )
    }
    return child
  })
}

type TagComponent = ComponentType<ElementWithNode>

function tagComponent(tag: RevealedTag, registry: RevealRegistry, atomic: boolean): TagComponent {
  const Component = ({ node, children, ...rest }: ElementWithNode) => {
    const Tag = tag
    return (
      <Tag {...rest} {...sourceRange(node)}>
        {wrapChildren(children, node, registry, atomic)}
      </Tag>
    )
  }
  Component.displayName = `RevealTag(${tag})`
  return Component
}

/**
 * Build the ReactMarkdown component map for one snapshot. Parser plugins,
 * options and the full source are unchanged: only the rendered text nodes get
 * stable source-position wrappers for the reveal projection.
 */
export function createRevealComponents(
  registry: RevealRegistry,
  blockId: string,
  hasStyle: boolean
): Partial<Components> {
  const components: Partial<Components> = {}

  const revealed: Record<string, ComponentType<ElementWithNode>> = {}
  for (const tag of REVEALED_TAGS) {
    revealed[tag] = tagComponent(tag, registry, false)
  }
  Object.assign(components, revealed)
  // `span` carries KaTeX markup and citation JSON; keep it atomic but still
  // expose source positions where the parser supplied them.
  components.span = tagComponent('span', registry, true) as never

  components.p = (({ node, children, ...rest }: ElementWithNode) => {
    const hasImage = (node as HastElement | undefined)?.children?.some(
      (child) => child.type === 'element' && child.tagName === 'img'
    )
    const Tag = hasImage ? 'div' : 'p'
    return (
      <Tag {...rest} {...sourceRange(node)}>
        {wrapChildren(children, node, registry, false)}
      </Tag>
    )
  }) as never

  components.pre = (({ node, children, ...rest }: ElementWithNode) => (
    <pre {...rest} {...sourceRange(node)} style={{ overflow: 'visible' }}>
      {wrapChildren(children, node, registry, true)}
    </pre>
  )) as never

  components.code = ((props: any) => <CodeBlock {...props} blockId={blockId} />) as never
  components.table = ((props: any) => <Table {...props} blockId={blockId} />) as never
  components.a = (({ node, children, ...rest }: ElementWithNode) => (
    <Link {...rest} node={node} {...sourceRange(node)}>
      {wrapChildren(children, node, registry, true)}
    </Link>
  )) as never
  components.img = ((props: any) => <ImageViewer style={{ maxWidth: 500, maxHeight: 500 }} {...props} />) as never
  components.svg = ((props: any) => <MarkdownSvgRenderer {...props} />) as never

  if (hasStyle) {
    components.style = MarkdownShadowDOMRenderer as never
  }

  return components
}

export { ATOMIC_TAGS, RevealText }
