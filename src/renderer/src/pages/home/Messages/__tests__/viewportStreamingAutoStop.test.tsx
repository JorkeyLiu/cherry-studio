/**
 * Streaming auto-stop at the viewport level: the same sole keeper writer must
 * clamp bottom follow at the active assistant row start, hand the controller to
 * anchored reading, and never resume on passive growth. Manual intent is
 * separate: an explicit resume only re-enters follow — the cap still fires at
 * the top-edge arrival if it is still ahead, while a reply already taller than
 * one screen follows to its end without an immediate yank.
 */
import { act, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  RouteViewportContext,
  type RouteViewportContextValue,
  type StableVisualAnchorMaintainer,
  useStableVisualAnchor
} from '../routeViewportContext'
import { RouteViewportController } from '../routeViewportController'

vi.mock('@renderer/services/scrollSnapshotCache', () => ({
  handleScrollSnapshotCleared: vi.fn(),
  handleScrollSnapshotRead: vi.fn(() => true),
  handleScrollSnapshotSaved: vi.fn(),
  isScrollSnapshotInvalidated: vi.fn(() => false)
}))

const TARGET = { topicId: 't1', route: null }
const REPLY_ID = 'assistant-1'
const CLIENT_HEIGHT = 400
const HEIGHT_INITIAL = 1000
const BOTTOM_INITIAL = HEIGHT_INITIAL - CLIENT_HEIGHT
/** Row start in content coordinates; growth below the row never moves it. */
const ROW_DOC_TOP = 700
/** Visible reply heading sits below the row's own top padding (observed ~10px). */
const HEADER_OFFSET = 10
const HEADER_DOC_TOP = ROW_DOC_TOP + HEADER_OFFSET
const HEIGHT_GROWN = 1600
const HEIGHT_MORE = 2100

const rect = (top: number, height: number): DOMRect =>
  ({
    top,
    bottom: top + height,
    height,
    left: 0,
    right: 300,
    width: 300,
    x: 0,
    y: top,
    toJSON: () => ({})
  }) as DOMRect

class FakeResizeObserver {
  observe = (): void => {}
  unobserve = (): void => {}
  disconnect = (): void => {}
}
class FakeMutationObserver {
  observe = (): void => {}
  disconnect = (): void => {}
  takeRecords = (): MutationRecord[] => []
}

interface Surface {
  container: HTMLDivElement
  ref: { current: HTMLDivElement | null }
  row: HTMLDivElement
  header: HTMLDivElement | null
  sourceRef: { current: { getActiveReplyId: () => string | null } }
  maintainerRef: { current: StableVisualAnchorMaintainer | null }
  setScrollHeight: (value: number) => void
}

interface SurfaceOptions {
  /** Omit the heading (fallback to the row top). Default includes it. */
  header?: 'present' | 'missing' | 'hidden' | 'zero-layout' | 'above-row' | 'with-foreign-decoy'
}

const buildSurface = (opts?: SurfaceOptions): Surface => {
  const container = document.createElement('div')
  container.id = 'messages'
  container.getBoundingClientRect = () => rect(0, CLIENT_HEIGHT)
  let scrollTop = BOTTOM_INITIAL
  let scrollHeight = HEIGHT_INITIAL
  Object.defineProperty(container, 'scrollTop', {
    get: () => scrollTop,
    set: (value: number) => {
      scrollTop = Math.max(0, Math.min(value, Math.max(0, scrollHeight - CLIENT_HEIGHT)))
    },
    configurable: true
  })
  Object.defineProperty(container, 'scrollHeight', {
    get: () => scrollHeight,
    set: (value: number) => {
      scrollHeight = value
    },
    configurable: true
  })
  Object.defineProperty(container, 'clientHeight', { value: CLIENT_HEIGHT, configurable: true })
  const content = document.createElement('div')
  const row = document.createElement('div')
  row.id = `message-${REPLY_ID}`
  row.setAttribute('data-message-id', REPLY_ID)
  row.getBoundingClientRect = () => rect(ROW_DOC_TOP - container.scrollTop, 40)
  const mode = opts?.header ?? 'present'
  let header: HTMLDivElement | null = null
  if (mode === 'with-foreign-decoy') {
    const foreign = document.createElement('div')
    foreign.setAttribute('data-message-id', 'foreign-message')
    const decoy = document.createElement('div')
    decoy.className = 'message-header'
    decoy.getBoundingClientRect = () => rect(ROW_DOC_TOP + 100 - container.scrollTop, 35)
    foreign.append(decoy)
    row.append(foreign)
  }
  if (mode !== 'missing') {
    header = document.createElement('div')
    header.className = 'message-header'
    if (mode === 'hidden') header.hidden = true
    if (mode === 'above-row') {
      header.getBoundingClientRect = () => rect(ROW_DOC_TOP - 5 - container.scrollTop, 35)
    } else if (mode === 'zero-layout') {
      header.getBoundingClientRect = () => rect(HEADER_DOC_TOP - container.scrollTop, 0)
    } else {
      header.getBoundingClientRect = () => rect(HEADER_DOC_TOP - container.scrollTop, 35)
    }
    row.append(header)
  }
  content.append(row)
  container.append(content)
  document.body.append(container)

  return {
    container,
    ref: { current: container },
    row,
    header,
    sourceRef: { current: { getActiveReplyId: () => REPLY_ID } },
    maintainerRef: { current: null },
    setScrollHeight: (value) => {
      scrollHeight = value
    }
  }
}

const driveBottom = (controller: RouteViewportController): void => {
  const { epoch } = controller.request({
    kind: 'top',
    topicId: TARGET.topicId,
    targetRoute: TARGET.route,
    saved: null
  })
  expect(controller.currentViewport).toBe('bottom')
  controller.appliedWindow(epoch)
  controller.firstPositioned(epoch, 'placed')
  controller.revealed(epoch)
  const out = controller.commitStable(epoch, {
    messageId: null,
    intraRowOffset: null,
    scrollTop: BOTTOM_INITIAL,
    isAtBottom: true
  })
  expect(out.committed).toBe(true)
  expect(controller.currentViewport).toBe('bottom')
}

const renderKeeper = (
  controller: RouteViewportController,
  surface: Surface
): { rerender: (version: number) => void; unmount: () => void } => {
  const Harness = ({ containerRef }: { containerRef: { current: HTMLDivElement | null } }) => {
    surface.maintainerRef.current = useStableVisualAnchor(
      containerRef as React.RefObject<HTMLElement | null>,
      surface.sourceRef as React.RefObject<{ getActiveReplyId: () => string | null }>
    )
    return null
  }
  const value = (version: number): RouteViewportContextValue => ({
    controller,
    version,
    connectionGeneration: 0,
    notifyChanged: () => {},
    freezeDisplayed: () => false,
    readSnapshot: () => null,
    requestTopRoute: () => ({ epoch: controller.currentEpoch, fresh: true }),
    registerCapturer: () => {},
    viewportPhaseAttr: 'revealed'
  })
  const rendered = render(
    <RouteViewportContext value={value(0)}>
      <Harness containerRef={surface.ref} />
    </RouteViewportContext>
  )
  return {
    rerender: (version: number) => {
      rendered.rerender(
        <RouteViewportContext value={value(version)}>
          <Harness containerRef={surface.ref} />
        </RouteViewportContext>
      )
    },
    unmount: () => rendered.unmount()
  }
}

let store: Map<string, unknown>

beforeEach(() => {
  store = new Map()
  document.body.innerHTML = ''
  ;(window as unknown as { keyv: unknown }).keyv = {
    get: (key: string) => store.get(key),
    set: (key: string, value: unknown) => {
      store.set(key, value)
    },
    remove: (key: string) => {
      store.delete(key)
    }
  }
  const CSSApi = (globalThis as unknown as { CSS?: { escape?: (v: string) => string } }).CSS
  if (!CSSApi?.escape) vi.stubGlobal('CSS', { escape: (v: string) => v })
  vi.stubGlobal('ResizeObserver', FakeResizeObserver)
  vi.stubGlobal('MutationObserver', FakeMutationObserver)
})

afterEach(() => {
  try {
    delete (window as unknown as { keyv?: unknown }).keyv
  } catch {}
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

describe('streaming auto-stop in the shared keeper', () => {
  it('follows short growth, clamps at the visible heading, and never resumes on later growth', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface()
    const keeper = renderKeeper(controller, surface)

    // Short growth whose bottom is still above the heading: ordinary follow.
    act(() => {
      surface.setScrollHeight(1100)
      keeper.rerender(1)
    })
    expect(surface.container.scrollTop).toBe(1100 - CLIENT_HEIGHT)
    expect(controller.currentViewport).toBe('bottom')

    // Growth whose bottom would push the heading above the top: clamp so the
    // heading (ROW_DOC_TOP + 10) lands at 0, while the adopted anchor stays
    // row-based (row top lands at -10, the real residual).
    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      keeper.rerender(2)
    })
    expect(surface.container.scrollTop).toBe(HEADER_DOC_TOP)
    expect(controller.currentViewport).toBe('anchored')
    expect(controller.getAnchorFor(TARGET)).toEqual({ kind: 'message', messageId: REPLY_ID, offset: -HEADER_OFFSET })
    expect(surface.header).not.toBeNull()
    if (surface.header === null) throw new Error('expected header to be present')
    expect(surface.header.getBoundingClientRect().top - surface.container.getBoundingClientRect().top).toBe(0)
    expect(controller.userIntentPending).toBe(false)

    // Passive further growth holds the row (heading stays at 0); no resume.
    act(() => {
      surface.setScrollHeight(HEIGHT_MORE)
      keeper.rerender(3)
    })
    expect(surface.container.scrollTop).toBe(HEADER_DOC_TOP)
    expect(controller.currentViewport).toBe('anchored')
    expect(surface.header).not.toBeNull()
    if (surface.header === null) throw new Error('expected header to be present')
    expect(surface.header.getBoundingClientRect().top - surface.container.getBoundingClientRect().top).toBe(0)
    keeper.unmount()
  })

  it('reserves the scroll host top inset for the heading and holds it through later growth', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface()
    // The scroll host declares 64px of top clearance (scroll-padding-top).
    surface.container.style.scrollPaddingTop = '64px'
    const keeper = renderKeeper(controller, surface)

    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      keeper.rerender(1)
    })
    // Heading lands on the 64px usable line; the saved anchor stays
    // row-based (64 - 10 = 54), not the heading offset.
    expect(surface.container.scrollTop).toBe(HEADER_DOC_TOP - 64)
    expect(controller.currentViewport).toBe('anchored')
    // The adopted offset is the real row position after the clamped write,
    // measured in the keeper's row-top-minus-scrollport coordinate system.
    expect(controller.getAnchorFor(TARGET)).toEqual({
      kind: 'message',
      messageId: REPLY_ID,
      offset: 64 - HEADER_OFFSET
    })
    expect(surface.header).not.toBeNull()
    if (surface.header === null) throw new Error('expected header to be present')
    expect(surface.header.getBoundingClientRect().top - surface.container.getBoundingClientRect().top).toBe(64)

    // Continued stream growth holds the heading on the usable line.
    act(() => {
      surface.setScrollHeight(HEIGHT_MORE)
      keeper.rerender(2)
    })
    expect(surface.container.scrollTop).toBe(HEADER_DOC_TOP - 64)
    expect(controller.currentViewport).toBe('anchored')
    expect(surface.header).not.toBeNull()
    if (surface.header === null) throw new Error('expected header to be present')
    expect(surface.header.getBoundingClientRect().top - surface.container.getBoundingClientRect().top).toBe(64)
    keeper.unmount()
  })

  it('ignores a nested foreign heading and stops at the owned heading', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface({ header: 'with-foreign-decoy' })
    const keeper = renderKeeper(controller, surface)

    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      keeper.rerender(1)
    })
    expect(surface.container.scrollTop).toBe(HEADER_DOC_TOP)
    expect(controller.currentViewport).toBe('anchored')
    expect(controller.getAnchorFor(TARGET)).toEqual({ kind: 'message', messageId: REPLY_ID, offset: -HEADER_OFFSET })
    keeper.unmount()
  })

  it('falls back to the row top when no trustworthy heading is laid out', () => {
    const modes = ['missing', 'hidden', 'zero-layout', 'above-row'] as const
    for (const header of modes) {
      const controller = new RouteViewportController(TARGET)
      driveBottom(controller)
      const surface = buildSurface({ header })
      const keeper = renderKeeper(controller, surface)
      act(() => {
        surface.setScrollHeight(HEIGHT_GROWN)
        keeper.rerender(1)
      })
      expect(surface.container.scrollTop, `fallback mode: ${header}`).toBe(ROW_DOC_TOP)
      expect(controller.currentViewport, `fallback mode: ${header}`).toBe('anchored')
      expect(controller.getAnchorFor(TARGET), `fallback mode: ${header}`).toEqual({
        kind: 'message',
        messageId: REPLY_ID,
        offset: 0
      })
      keeper.unmount()
    }
  })

  it('a live user interaction vetoes the automatic stop (manual input outranks)', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface()
    const keeper = renderKeeper(controller, surface)
    controller.declareUserIntent()
    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      keeper.rerender(1)
    })
    expect(surface.container.scrollTop).toBe(HEIGHT_GROWN - CLIENT_HEIGHT)
    expect(controller.currentViewport).toBe('bottom')
    expect(controller.getAnchorFor(TARGET)).toBeNull()
    controller.clearUserIntent()
    keeper.unmount()
  })

  it('manual resume while the top-edge arrival is still ahead still auto-stops at arrival', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface()
    const keeper = renderKeeper(controller, surface)

    // At resume time the content bottom (600) is below the heading's arrival
    // line (HEADER_DOC_TOP = 710): the arrival is still ahead.
    act(() => {
      surface.maintainerRef.current?.noteManualBottomResume(REPLY_ID)
      keeper.rerender(1)
    })
    expect(surface.container.scrollTop).toBe(BOTTOM_INITIAL)
    expect(controller.currentViewport).toBe('bottom')

    // Later growth pushes the bottom past the arrival line: the cap fires
    // exactly as on send-follow, despite the manual resume.
    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      keeper.rerender(2)
    })
    expect(surface.container.scrollTop).toBe(HEADER_DOC_TOP)
    expect(controller.currentViewport).toBe('anchored')
    expect(controller.getAnchorFor(TARGET)).toEqual({ kind: 'message', messageId: REPLY_ID, offset: -HEADER_OFFSET })

    // Passive growth afterwards never resumes follow.
    act(() => {
      surface.setScrollHeight(HEIGHT_MORE)
      keeper.rerender(3)
    })
    expect(surface.container.scrollTop).toBe(HEADER_DOC_TOP)
    expect(controller.currentViewport).toBe('anchored')
    keeper.unmount()
  })

  it('manual resume after the top edge passed follows this reply to its end without a yank', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface()
    const keeper = renderKeeper(controller, surface)

    // The reply already spans more than one usable viewport at resume time.
    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      surface.maintainerRef.current?.noteManualBottomResume(REPLY_ID)
      keeper.rerender(1)
    })
    // The arrival is behind, so the resume settles to follow-to-end: no
    // clamp and no anchored-reading transition, despite the tall reply.
    expect(surface.container.scrollTop).toBe(HEIGHT_GROWN - CLIENT_HEIGHT)
    expect(controller.currentViewport).toBe('bottom')
    expect(controller.getAnchorFor(TARGET)).toBeNull()

    // Further growth of the same reply keeps following; no immediate yank.
    act(() => {
      surface.setScrollHeight(HEIGHT_MORE)
      keeper.rerender(2)
    })
    expect(surface.container.scrollTop).toBe(HEIGHT_MORE - CLIENT_HEIGHT)
    expect(controller.currentViewport).toBe('bottom')

    // Clearing the resume state (as a new send does) re-arms the cap: the
    // harness keeps the same reply id, so the active reply now clamps at its
    // own heading instead of continuing to follow.
    act(() => {
      surface.maintainerRef.current?.clearManualBottomResume()
      keeper.rerender(3)
    })
    expect(surface.container.scrollTop).toBe(HEADER_DOC_TOP)
    expect(controller.currentViewport).toBe('anchored')
    keeper.unmount()
  })

  it('no active candidate, a hidden row, and a foreign route never stop follow', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface()
    surface.sourceRef.current.getActiveReplyId = () => null
    const keeper = renderKeeper(controller, surface)
    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      keeper.rerender(1)
    })
    expect(surface.container.scrollTop).toBe(HEIGHT_GROWN - CLIENT_HEIGHT)
    expect(controller.currentViewport).toBe('bottom')

    surface.sourceRef.current.getActiveReplyId = () => REPLY_ID
    surface.row.hidden = true
    act(() => {
      surface.setScrollHeight(HEIGHT_MORE)
      keeper.rerender(2)
    })
    expect(surface.container.scrollTop).toBe(HEIGHT_MORE - CLIENT_HEIGHT)
    expect(controller.currentViewport).toBe('bottom')
    keeper.unmount()
  })
})
