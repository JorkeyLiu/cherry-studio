/**
 * In-memory knowledge location owner for the current renderer session: the
 * last selected knowledge base, the active source of each base, and the list
 * scroll offset of each base/source pair. Deliberately never persisted — no
 * storage, database or URL query takes part, so a fresh app session starts
 * with no memory.
 */
import { type RefObject, useEffect, useRef } from 'react'

const sourceByBase = new Map<string, string>()
const scrollByLocation = new Map<string, number>()

let lastBaseId: string | null = null

const locationKey = (baseId: string, sourceKey: string): string => `${baseId}\u0000${sourceKey}`

export const rememberKnowledgeBase = (baseId: string): void => {
  lastBaseId = baseId
}

export const getLastKnowledgeBaseId = (): string | null => lastBaseId

export const rememberKnowledgeSource = (baseId: string, sourceKey: string): void => {
  sourceByBase.set(baseId, sourceKey)
}

export const getKnowledgeSource = (baseId: string): string | null => sourceByBase.get(baseId) ?? null

export const rememberKnowledgeScroll = (baseId: string, sourceKey: string, scrollTop: number): void => {
  if (!Number.isFinite(scrollTop)) return
  scrollByLocation.set(locationKey(baseId, sourceKey), Math.max(0, scrollTop))
}

export const getKnowledgeScroll = (baseId: string, sourceKey: string): number =>
  scrollByLocation.get(locationKey(baseId, sourceKey)) ?? 0

/** Test isolation hook: clears the single owner's in-memory state. */
export const resetKnowledgeSessionMemory = (): void => {
  lastBaseId = null
  sourceByBase.clear()
  scrollByLocation.clear()
}

/** Drops every remembered location of a base, e.g. when it is deleted. */
export const forgetKnowledgeBase = (baseId: string): void => {
  if (lastBaseId === baseId) lastBaseId = null
  sourceByBase.delete(baseId)
  const prefix = `${baseId}\u0000`
  for (const key of [...scrollByLocation.keys()]) {
    if (key.startsWith(prefix)) scrollByLocation.delete(key)
  }
}

/**
 * The scroll container rendered by DynamicVirtualList. The knowledge source
 * panes all use that list, so the body container is the only thing this hook
 * needs to know about their individual item components.
 */
const SCROLLER_SELECTOR = '.dynamic-virtual-list'

interface KnowledgeSourceScrollMemoryOptions {
  containerRef: RefObject<HTMLElement | null>
  baseId: string
  sourceKey: string
  /** Number of items the active source currently carries; 0 means no list is mounted. */
  itemCount: number
}

/**
 * Restores and records the scroll offset of the active knowledge source list.
 *
 * The source panes are async (notes load later) and swap on category change,
 * so the scroller can appear after the first render and a list can grow while
 * mounted. Capture happens on scroll events while the element is attached:
 * cleanup must never read the element, because passive cleanups run after the
 * pane is detached and Chromium reports scrollTop 0 for detached elements,
 * which would erase the remembered offset.
 *
 * Restoration is driven by the mounted scroller element itself: each element
 * instance is restored at most once, only after it exists and the source has
 * data. Later list mutations keep the user's current position instead of
 * resetting it, while a remounted list (category switch or reopen) is a new
 * element and restores again from memory.
 */
export const useKnowledgeSourceScrollMemory = ({
  containerRef,
  baseId,
  sourceKey,
  itemCount
}: KnowledgeSourceScrollMemoryOptions): void => {
  const restoredScrollers = useRef(new WeakSet<HTMLElement>())
  const lastObservedOffset = useRef<number | null>(null)

  useEffect(() => {
    const scroller = containerRef.current?.querySelector<HTMLElement>(SCROLLER_SELECTOR)
    if (!scroller) return

    // Seed from memory: an element that never scrolled still owns its remembered
    // offset. Only scroll events update it afterwards, so a detached cleanup can
    // commit the last observed value without reading the detached element.
    lastObservedOffset.current = getKnowledgeScroll(baseId, sourceKey)

    const rememberScroll = () => {
      const offset = scroller.scrollTop
      lastObservedOffset.current = offset
      rememberKnowledgeScroll(baseId, sourceKey, offset)
    }
    scroller.addEventListener('scroll', rememberScroll, { passive: true })

    return () => {
      scroller.removeEventListener('scroll', rememberScroll)
      if (lastObservedOffset.current !== null) {
        rememberKnowledgeScroll(baseId, sourceKey, lastObservedOffset.current)
      }
    }
  }, [containerRef, baseId, sourceKey, itemCount])

  useEffect(() => {
    if (itemCount === 0) return
    const scroller = containerRef.current?.querySelector<HTMLElement>(SCROLLER_SELECTOR)
    if (!scroller || restoredScrollers.current.has(scroller)) return

    restoredScrollers.current.add(scroller)
    const savedScrollTop = getKnowledgeScroll(baseId, sourceKey)
    if (savedScrollTop > 0) scroller.scrollTop = savedScrollTop
  }, [containerRef, baseId, sourceKey, itemCount])
}
