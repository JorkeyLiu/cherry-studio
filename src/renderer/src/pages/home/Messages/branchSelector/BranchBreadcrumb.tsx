import { frostedPillSurface } from '@renderer/assets/styles/glassSurface'
import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import styled from 'styled-components'

import { chooseCrumbEntries, type CrumbEntry } from './branchTreeModel'

/**
 * Branch route breadcrumb.
 *
 * The path is the logical topic followed by the branch chain of the viewed
 * route. Every segment — the current route included — is its own navigation
 * target: clicking one switches to that route (the current one only closes the
 * selector). The breadcrumb never opens the branch tree; that is the job of the
 * separate branch button that sits next to it.
 *
 * Two boxes, two jobs:
 *
 * - the slot is the flex item between the branch entry and the tool group. Its
 *   width is allocated above it — the titlebar band publishes the room the right
 *   tool group owns and every wrapper down to this slot passes that definite
 *   width along — so the path gets every pixel the row does not need elsewhere,
 *   and the path itself never decides how much room it gets;
 * - the plate inside it hugs the path — dark, rounded, thin bordered — and the
 *   current segment keeps its translucent green chip. Measuring the slot (never
 *   the plate) keeps the omission decision and the plate's own width apart, which
 *   only holds because the slot is allocated independently of what it renders.
 *
 * When the full path does not fit, whole middle segments are hidden
 * oldest-first (the most recent ancestors survive) and a single `…` marks the
 * hidden run: the first and the current segment always stay, separators exist
 * only between two visible segments, and a segment that is too wide on its own
 * ellipsizes in place.
 *
 * Widths come from an offscreen measure layer (real text, real font, the same
 * per-segment cap as the rendered chip), so the omission decision matches what
 * is rendered; the decision itself is the pure `chooseCrumbEntries`.
 */

export type BranchCrumbSegment = {
  /** Branch id of the segment, null for the topic (main route) segment. */
  branchId: string | null
  label: string
}

interface BranchBreadcrumbProps {
  /** Full path, root first; the last entry is the current route. */
  segments: BranchCrumbSegment[]
  /** Full path, used as the crumb's title and accessible name. */
  fullLabel: string
  /** Test id of a segment button. */
  segmentTestId: (branchId: string | null) => string
  onSelect: (branchId: string | null) => void
}

/** One crumb chip's horizontal padding — the measure layer renders the same box. */
const SEGMENT_PADDING_X = 7
/** The plate's own side insets. It carries no border, so these are all its chrome. */
const PLATE_PADDING_LEFT = 8
const PLATE_PADDING_RIGHT = 7
/** Room the plate consumes around its path: its two side insets, nothing else. */
const CRUMB_CHROME_WIDTH = PLATE_PADDING_LEFT + PLATE_PADDING_RIGHT
/** Per-segment cap, mirrored by the measure layer so measurement matches rendering. */
const SEGMENT_MAX_WIDTH = 140
const CURRENT_MAX_WIDTH = 180

export const BranchBreadcrumb = ({ segments, fullLabel, segmentTestId, onSelect }: BranchBreadcrumbProps) => {
  const slotRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const [entries, setEntries] = useState<CrumbEntry[]>([])
  const [fontTick, setFontTick] = useState(0)

  // Re-measure once webfonts settle: CJK metrics change segment widths.
  useEffect(() => {
    const ready = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts?.ready
    if (!ready || typeof ready.then !== 'function') return
    let cancelled = false
    void ready.then(() => {
      if (!cancelled) setFontTick((tick) => tick + 1)
    })
    return () => {
      cancelled = true
    }
  }, [])

  const layout = useCallback((): void => {
    const slot = slotRef.current
    const measure = measureRef.current
    if (!slot || !measure) return
    const widths: number[] = []
    let separatorWidth = 6
    let gapWidth = 12
    for (const child of Array.from(measure.children) as HTMLElement[]) {
      const width = child.getBoundingClientRect().width
      const kind = child.dataset.kind
      if (kind === 'segment') widths[Number(child.dataset.index)] = width
      else if (kind === 'separator') separatorWidth = width
      else if (kind === 'gap') gapWidth = width
    }
    const next = chooseCrumbEntries({
      segmentCount: segments.length,
      segmentWidths: widths,
      separatorWidth,
      gapWidth,
      availableWidth: slot.getBoundingClientRect().width - CRUMB_CHROME_WIDTH
    })
    setEntries((previous) => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next))
  }, [segments.length])

  // `entries` deliberately survives a change of `segments`: the decision is made
  // against the slot's allocated width, which no crumb list can shrink, so the
  // stale list is replaced by the next measuring pass instead of holding the slot
  // small. A reset here would only paper over a slot that decides its own size.
  useLayoutEffect(() => {
    layout()
  }, [layout, fullLabel, fontTick])

  useLayoutEffect(() => {
    const slot = slotRef.current
    if (!slot || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => layout())
    observer.observe(slot)
    return () => observer.disconnect()
  }, [layout])

  const currentIndex = segments.length - 1
  const rendered = entries.length > 0 ? entries : segments.map((_, index) => ({ kind: 'segment' as const, index }))

  return (
    <Slot ref={slotRef} data-testid="branch-crumb-slot">
      <Plate>
        <nav data-testid="branch-selector-breadcrumb" title={fullLabel} aria-label={fullLabel}>
          <List>
            {rendered.map((entry, position) => {
              const separator = position > 0 ? <Separator aria-hidden="true">/</Separator> : null
              if (entry.kind === 'gap') {
                return (
                  <Fragment key={`gap-${position}`}>
                    {separator}
                    <Gap aria-hidden="true">…</Gap>
                  </Fragment>
                )
              }
              const segment = segments[entry.index]
              if (!segment) return null
              const isCurrent = entry.index === currentIndex
              return (
                <Fragment key={`segment-${entry.index}`}>
                  {separator}
                  <Segment
                    type="button"
                    data-testid={segmentTestId(segment.branchId)}
                    data-current={isCurrent ? 'true' : undefined}
                    aria-current={isCurrent ? 'true' : undefined}
                    title={segment.label}
                    onClick={(event) => {
                      event.stopPropagation()
                      onSelect(segment.branchId)
                    }}>
                    {segment.label}
                  </Segment>
                </Fragment>
              )
            })}
          </List>
        </nav>
        {/* Offscreen measure layer: real text metrics, never part of the flow. */}
        <Measure ref={measureRef} aria-hidden="true">
          {segments.map((segment, index) => (
            <span
              key={`measure-${segment.branchId ?? 'main'}-${index}`}
              data-kind="segment"
              data-index={index}
              data-current={index === currentIndex ? 'true' : undefined}>
              {segment.label}
            </span>
          ))}
          <span data-kind="separator">/</span>
          <span data-kind="gap">…</span>
        </Measure>
      </Plate>
    </Slot>
  )
}

/**
 * The flex item: it takes whatever the row has left between the branch entry
 * and the tool group, so the path is never squeezed to an arbitrary width. It
 * has no visual identity of its own.
 */
const Slot = styled.div`
  display: flex;
  align-items: center;
  flex: 1 1 0;
  min-width: 0;
  // Allocated by the row above, never by the path it holds. Its blank pixels
  // stay hit-transparent: the titlebar drag root behind them keeps them.
  pointer-events: none;
`

/**
 * The accepted navigation base: hugs the breadcrumb path with a seamless
 * frosted-glass pill right cap and a delicate vertical hairline separating it
 * from the branch button.
 */
const Plate = styled.div`
  position: relative;
  display: flex;
  align-items: center;
  box-sizing: border-box;
  width: max-content;
  max-width: 100%;
  height: 26px;
  min-width: 0;
  padding: 0 ${PLATE_PADDING_RIGHT}px 0 ${PLATE_PADDING_LEFT}px;
  border: none;
  border-radius: 0 9999px 9999px 0;
  ${frostedPillSurface}
  box-shadow:
    inset 0 1px 0 0 rgba(255, 255, 255, 0.13),
    inset -1px 0 0 0 rgba(255, 255, 255, 0.08),
    inset 0 -1px 0 0 rgba(255, 255, 255, 0.03);
  overflow: hidden;
  // The plate is the pill's own hit target: the slot around it is
  // hit-transparent, and this box — never wider than the pill — restores the
  // hits without cutting the window's drag region anywhere else.
  pointer-events: auto;
  -webkit-app-region: no-drag;

  &::before {
    content: '';
    position: absolute;
    left: 0;
    top: 50%;
    transform: translateY(-50%);
    width: 1px;
    height: 12px;
    background: var(--color-border);
    pointer-events: none;
  }

  body[theme-mode='light'] & {
    box-shadow:
      inset 0 1px 0 0 rgba(255, 255, 255, 0.9),
      inset -1px 0 0 0 rgba(0, 0, 0, 0.06),
      inset 0 -1px 0 0 rgba(0, 0, 0, 0.08);
  }
`

const List = styled.div`
  display: flex;
  align-items: center;
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
`

const Segment = styled.button`
   flex: none;
   max-width: ${SEGMENT_MAX_WIDTH}px;
   min-width: 0;
   padding: 1px ${SEGMENT_PADDING_X}px;
   border: 0;
   border-radius: 9999px;
   background: none;
   color: var(--color-text-2);
   font-family: inherit;
   font-size: 12px;
   line-height: 1.5;
   white-space: nowrap;
   overflow: hidden;
   text-overflow: ellipsis;
  cursor: pointer;
  transition:
    background-color 0.15s ease,
    color 0.15s ease;
  // Navigation control inside the draggable chat header: opt out so the
  // click reaches the segment instead of starting a window drag.
  -webkit-app-region: no-drag;
  &:hover {
    background: var(--color-list-item);
    color: var(--color-text-1);
  }

  &[data-current='true'] {
    flex: 0 1 auto;
    max-width: ${CURRENT_MAX_WIDTH}px;
    color: var(--color-text-1);
    font-weight: 600;
  }
`

/**
 * The separator owns its own side spacing instead of a flex gap, so the
 * omission math stays "one measured separator width" per visible boundary:
 * the measured span below carries the same padding, and the crumb keeps a
 * comfortable distance to the chip on either side.
 */
const Separator = styled.span`
  flex: none;
  padding: 0 4px;
  color: var(--color-text-3);
  font-size: 11px;
  line-height: 1;
  user-select: none;
`

const Gap = styled.span`
  flex: none;
  padding: 2px 2px;
  color: var(--color-text-3);
  font-size: 12px;
  line-height: 1.5;
  user-select: none;
`

/**
 * The measure layer mirrors the rendered chip box model (border-box, same
 * padding, same per-segment cap), so a clamped chip measures as the width it
 * really paints instead of its full label width.
 */
const Measure = styled.div`
  position: fixed;
  left: -10000px;
  top: 0;
  visibility: hidden;
  pointer-events: none;
  overflow: visible;
  white-space: nowrap;
  font-family: inherit;
  font-size: 12px;
  line-height: 1.5;

  & > span {
    display: inline-block;
    box-sizing: border-box;
    // The same horizontal box as the rendered chip: one padding token, so a
    // chip measures the width it really paints.
    padding: 1px ${SEGMENT_PADDING_X}px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: ${SEGMENT_MAX_WIDTH}px;
  }

  & > span[data-current='true'] {
    max-width: ${CURRENT_MAX_WIDTH}px;
    font-weight: 600;
  }

  & > span[data-kind='separator'] {
    padding: 0 4px;
    font-size: 11px;
  }

  & > span[data-kind='gap'] {
    padding: 2px 2px;
  }
`
