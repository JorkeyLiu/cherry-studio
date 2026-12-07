/**
 * Streaming auto-stop at the viewport level: the same sole keeper writer must
 * clamp bottom follow at the active assistant row start, hand the controller to
 * anchored reading, and never resume on passive growth. Manual intent and an
 * explicit bypass outrank the automatic stop.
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
  sourceRef: { current: { getActiveReplyId: () => string | null } }
  maintainerRef: { current: StableVisualAnchorMaintainer | null }
  setScrollHeight: (value: number) => void
}

const buildSurface = (): Surface => {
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
  content.append(row)
  container.append(content)
  document.body.append(container)

  return {
    container,
    ref: { current: container },
    row,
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
  it('follows short growth, clamps at the row start, and never resumes on later growth', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface()
    const keeper = renderKeeper(controller, surface)

    // Short growth whose bottom is still above the row start: ordinary follow.
    act(() => {
      surface.setScrollHeight(1100)
      keeper.rerender(1)
    })
    expect(surface.container.scrollTop).toBe(1100 - CLIENT_HEIGHT)
    expect(controller.currentViewport).toBe('bottom')

    // Growth whose bottom would push the row start above the top: clamp there.
    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      keeper.rerender(2)
    })
    expect(surface.container.scrollTop).toBe(ROW_DOC_TOP)
    expect(controller.currentViewport).toBe('anchored')
    expect(controller.getAnchorFor(TARGET)).toEqual({ kind: 'message', messageId: REPLY_ID, offset: 0 })
    expect(controller.userIntentPending).toBe(false)

    // Passive further growth holds the row; no automatic resume.
    act(() => {
      surface.setScrollHeight(HEIGHT_MORE)
      keeper.rerender(3)
    })
    expect(surface.container.scrollTop).toBe(ROW_DOC_TOP)
    expect(controller.currentViewport).toBe('anchored')
    keeper.unmount()
  })

  it('reserves the scroll host top inset so the pinned heading stays below the floating band', () => {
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
    expect(surface.container.scrollTop).toBe(ROW_DOC_TOP - 64)
    expect(controller.currentViewport).toBe('anchored')
    // The adopted offset is the real row position after the clamp, measured in
    // the keeper's row-top-minus-scrollport coordinate system.
    expect(controller.getAnchorFor(TARGET)).toEqual({ kind: 'message', messageId: REPLY_ID, offset: 64 })
    keeper.unmount()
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

  it('an explicit bypass for the current response keeps following through growth', () => {
    const controller = new RouteViewportController(TARGET)
    driveBottom(controller)
    const surface = buildSurface()
    const keeper = renderKeeper(controller, surface)
    act(() => {
      surface.maintainerRef.current?.bypassAutoStop(REPLY_ID)
      keeper.rerender(1)
    })
    act(() => {
      surface.setScrollHeight(HEIGHT_GROWN)
      keeper.rerender(2)
    })
    expect(surface.container.scrollTop).toBe(HEIGHT_GROWN - CLIENT_HEIGHT)
    expect(controller.currentViewport).toBe('bottom')

    // A new response (different id / cleared bypass) re-arms the cap.
    act(() => {
      surface.maintainerRef.current?.clearAutoStopBypass()
      keeper.rerender(3)
    })
    act(() => {
      surface.setScrollHeight(HEIGHT_MORE)
      keeper.rerender(4)
    })
    expect(surface.container.scrollTop).toBe(ROW_DOC_TOP)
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
