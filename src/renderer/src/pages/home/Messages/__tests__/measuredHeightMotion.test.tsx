import { act, render } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HeightMotionScheduler } from '../heightMotionDriver'
import {
  BRISK_HEIGHT_MOTION_MS,
  createMeasuredHeightMotion,
  type MeasuredHeightResizeObserver,
  type ResizeObserverFactory,
  useMeasuredExpansion,
  useStreamingHeightFollow
} from '../measuredHeightMotion'

/** Deterministic frame clock: the test advances time and fires frames by hand. */
const makeScheduler = () => {
  let nextId = 0
  const queued = new Map<number, (now: number) => void>()
  let nowMs = 1000
  const scheduler: HeightMotionScheduler = {
    requestFrame: (callback) => {
      nextId += 1
      queued.set(nextId, callback)
      return nextId
    },
    cancelFrame: (handle) => {
      queued.delete(handle)
    },
    now: () => nowMs
  }
  return {
    scheduler,
    pending: () => queued.size,
    advance: (dtMs: number) => {
      nowMs += dtMs
      const callbacks = [...queued.values()]
      queued.clear()
      for (const callback of callbacks) callback(nowMs)
    }
  }
}

const rect = (height: number, width = 200): DOMRect =>
  ({
    height,
    width,
    top: 0,
    left: 0,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({})
  }) as DOMRect

// Content nodes carry `data-test-height` (their natural size); every other
// node reports its inline height. This keeps measurement honest across render,
// retarget and cleanup instead of freezing one rect at fixture time.
beforeEach(() => {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
    const element = this as HTMLElement
    const declared = element.getAttribute?.('data-test-height')
    const widthDeclared = element.getAttribute?.('data-test-width')
    const height = declared !== null ? Number(declared) : Number.parseFloat(element.style?.height || '') || 0
    return rect(height, widthDeclared !== null ? Number(widthDeclared) : 200)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  document.body.innerHTML = ''
})

const makeFrame = (contentHeight: number): { frame: HTMLElement; content: HTMLElement } => {
  const frame = document.createElement('div')
  const content = document.createElement('div')
  content.dataset.testHeight = String(contentHeight)
  frame.append(content)
  document.body.append(frame)
  return { frame, content }
}

describe('createMeasuredHeightMotion', () => {
  it('retargets from the live height and settles every write', () => {
    const clock = makeScheduler()
    const { frame, content } = makeFrame(240)
    const settled: string[] = []
    const controller = createMeasuredHeightMotion({
      frame,
      content,
      durationMs: BRISK_HEIGHT_MOTION_MS,
      scheduler: clock.scheduler,
      onSettledLayout: () => settled.push(frame.style.height)
    })
    void controller.animateTo(100, 0, 'keep')
    expect(frame.style.height).toBe('0px')
    expect(settled.at(-1)).toBe('0px')

    clock.advance(70)
    const live = frame.style.height
    expect(live).not.toBe('0px')
    // A fresh growth retargets from where the box actually is, not from 0.
    void controller.animateTo(240, undefined, 'keep')
    expect(frame.style.height).toBe(live)
    expect(clock.pending()).toBe(1)
    clock.advance(BRISK_HEIGHT_MOTION_MS)
    expect(frame.style.height).toBe('240px')
    expect(settled.at(-1)).toBe('240px')
    expect(settled.length).toBeGreaterThan(3)
    controller.dispose()
  })

  it('settle cancels the running motion and releases the inline height', () => {
    const clock = makeScheduler()
    const { frame, content } = makeFrame(200)
    let settled = 0
    const controller = createMeasuredHeightMotion({
      frame,
      content,
      scheduler: clock.scheduler,
      onSettledLayout: () => {
        settled += 1
      }
    })
    void controller.animateTo(200, 0, 'keep')
    expect(frame.style.height).toBe('0px')
    expect(clock.pending()).toBe(1)

    controller.settle()
    expect(clock.pending()).toBe(0)
    expect(frame.style.height).toBe('')
    const afterSettle = settled
    clock.advance(BRISK_HEIGHT_MOTION_MS)
    expect(settled).toBe(afterSettle)
    expect(frame.style.height).toBe('')
  })

  it('applies an endpoint in the same pass without scheduled frames', () => {
    const clock = makeScheduler()
    const { frame, content } = makeFrame(160)
    const controller = createMeasuredHeightMotion({ frame, content, scheduler: clock.scheduler })
    controller.applyImmediate(0, 'keep')
    expect(frame.style.height).toBe('0px')
    expect(clock.pending()).toBe(0)
    controller.applyImmediate(0, 'auto')
    expect(frame.style.height).toBe('')
    expect(clock.pending()).toBe(0)
  })

  it('observes only the content and disconnects on stop and dispose', () => {
    const { frame, content } = makeFrame(120)
    const disconnect = vi.fn()
    const observe = vi.fn()
    let notify: () => void = () => undefined
    const factory: ResizeObserverFactory = (callback) => {
      notify = callback
      return { observe, disconnect } as MeasuredHeightResizeObserver
    }
    const controller = createMeasuredHeightMotion({ frame, content, resizeObserverFactory: factory })
    controller.startObserving(() => undefined)
    expect(observe).toHaveBeenCalledWith(content)
    expect(observe).toHaveBeenCalledTimes(1)
    notify()
    controller.stopObserving()
    expect(disconnect).toHaveBeenCalledTimes(1)
    // A new observation creates a new observer; dispose must disconnect it too.
    controller.startObserving(() => undefined)
    controller.dispose()
    expect(observe).toHaveBeenCalledTimes(2)
    expect(disconnect).toHaveBeenCalledTimes(2)
  })
})

describe('useMeasuredExpansion', () => {
  const Harness = ({
    expanded,
    scheduler,
    onSettledLayout
  }: {
    expanded: boolean
    scheduler: HeightMotionScheduler
    onSettledLayout?: () => void
  }) => {
    const frameRef = useRef<HTMLDivElement | null>(null)
    const contentRef = useRef<HTMLDivElement | null>(null)
    useMeasuredExpansion({
      expanded,
      frameRef,
      contentRef,
      durationMs: BRISK_HEIGHT_MOTION_MS,
      scheduler,
      onSettledLayout
    })
    return (
      <div ref={frameRef}>
        <div ref={contentRef} data-test-height="100">
          body
        </div>
      </div>
    )
  }

  it('applies the settled collapsed state on mount with no animation, then animates on expand', async () => {
    const clock = makeScheduler()
    let settled = 0
    const { container, rerender } = render(
      <Harness expanded={false} scheduler={clock.scheduler} onSettledLayout={() => (settled += 1)} />
    )
    const frame = container.firstElementChild as HTMLElement
    expect(frame.style.height).toBe('0px')
    expect(clock.pending()).toBe(0)
    expect(settled).toBe(0)

    act(() => rerender(<Harness expanded scheduler={clock.scheduler} onSettledLayout={() => (settled += 1)} />))
    expect(frame.style.height).toBe('0px')
    expect(clock.pending()).toBe(1)
    await act(async () => {
      clock.advance(BRISK_HEIGHT_MOTION_MS)
      await Promise.resolve()
    })
    expect(frame.style.height).toBe('')
    expect(settled).toBeGreaterThan(1)
  })

  it('applies the endpoint in the same pass when reduced motion is requested', () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
    const clock = makeScheduler()
    const { container, rerender } = render(<Harness expanded={false} scheduler={clock.scheduler} />)
    const frame = container.firstElementChild as HTMLElement
    act(() => rerender(<Harness expanded scheduler={clock.scheduler} />))
    expect(frame.style.height).toBe('')
    expect(clock.pending()).toBe(0)
  })

  it('animates collapse from the real pre-removal height when the body is conditionally unmounted', async () => {
    // Content height is derived from the ACTUAL conditional child, not a fixed
    // attribute: when the consumer removes the body on collapse, measuring the
    // content in the layout effect would read 0 and collapse would be 0 -> 0.
    const BODY_HEIGHT = 140
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      const el = this as HTMLElement
      if (el.dataset.testContent === 'true') {
        return rect(el.querySelector('[data-body]') ? BODY_HEIGHT : 0)
      }
      return rect(Number.parseFloat(el.style?.height || '') || 0)
    })
    const clock = makeScheduler()
    const ConditionalHarness = ({ expanded }: { expanded: boolean }) => {
      const frameRef = useRef<HTMLDivElement | null>(null)
      const contentRef = useRef<HTMLDivElement | null>(null)
      useMeasuredExpansion({ expanded, frameRef, contentRef, scheduler: clock.scheduler })
      return (
        <div ref={frameRef}>
          <div ref={contentRef} data-test-content="true">
            {expanded ? <div data-body="true">thought body</div> : null}
          </div>
        </div>
      )
    }
    const { container, rerender } = render(<ConditionalHarness expanded />)
    const frame = container.firstElementChild as HTMLElement
    const content = frame.firstElementChild as HTMLElement
    expect(content.querySelector('[data-body]')).not.toBeNull()
    expect(frame.style.height).toBe('') // expanded settles to natural auto

    act(() => rerender(<ConditionalHarness expanded={false} />))
    // The body is genuinely gone in this commit; the motion must still start
    // from the 140px it had before removal and interpolate down to 0.
    expect(content.querySelector('[data-body]')).toBeNull()
    expect(frame.style.height).toBe(`${BODY_HEIGHT}px`)
    expect(clock.pending()).toBe(1)

    await act(async () => {
      clock.advance(70)
      await Promise.resolve()
    })
    const midway = Number.parseFloat(frame.style.height)
    expect(midway).toBeGreaterThan(0)
    expect(midway).toBeLessThan(BODY_HEIGHT)

    await act(async () => {
      clock.advance(200)
      await Promise.resolve()
    })
    expect(frame.style.height).toBe('0px')
    expect(clock.pending()).toBe(0)
  })

  it('retargets the one open frame on a content-surface swap instead of closing to zero and growing back', async () => {
    const BODY_HEIGHT = 200
    const PREVIEW_HEIGHT = 80
    const clock = makeScheduler()
    const SwapHarness = ({ contentKey }: { contentKey: 'body' | 'preview' }) => {
      const frameRef = useRef<HTMLDivElement | null>(null)
      const contentRef = useRef<HTMLDivElement | null>(null)
      useMeasuredExpansion({
        expanded: true,
        contentKey,
        frameRef,
        contentRef,
        scheduler: clock.scheduler
      })
      return (
        <div ref={frameRef}>
          <div ref={contentRef} data-test-height={String(contentKey === 'body' ? BODY_HEIGHT : PREVIEW_HEIGHT)}>
            {contentKey}
          </div>
        </div>
      )
    }
    const { container, rerender } = render(<SwapHarness contentKey="body" />)
    const frame = container.firstElementChild as HTMLElement
    expect(frame.style.height).toBe('')

    // A streaming body owns an explicit live height when the surface swaps.
    frame.style.height = `${BODY_HEIGHT}px`
    act(() => rerender(<SwapHarness contentKey="preview" />))
    // One episode from the live height; no close-to-zero handoff and no blank gap.
    expect(frame.style.height).toBe(`${BODY_HEIGHT}px`)
    expect(clock.pending()).toBe(1)

    await act(async () => {
      clock.advance(70)
      await Promise.resolve()
    })
    const midway = Number.parseFloat(frame.style.height)
    expect(midway).toBeGreaterThan(PREVIEW_HEIGHT)
    expect(midway).toBeLessThan(BODY_HEIGHT)

    await act(async () => {
      clock.advance(200)
      await Promise.resolve()
    })
    expect(frame.style.height).toBe('')
    expect(clock.pending()).toBe(0)
  })
})

describe('useStreamingHeightFollow', () => {
  const Harness = ({
    active,
    resetKey,
    scheduler,
    factory,
    onSettledLayout
  }: {
    active: boolean
    resetKey: string
    scheduler: HeightMotionScheduler
    factory: ResizeObserverFactory
    onSettledLayout?: () => void
  }) => {
    const frameRef = useRef<HTMLDivElement | null>(null)
    const contentRef = useRef<HTMLDivElement | null>(null)
    useStreamingHeightFollow({
      active,
      resetKey,
      frameRef,
      contentRef,
      enabled: true,
      scheduler,
      resizeObserverFactory: factory,
      onSettledLayout
    })
    return (
      <div ref={frameRef}>
        <div ref={contentRef} data-test-height="100">
          body
        </div>
      </div>
    )
  }

  it('constrains from the baseline, follows growth from live height, and releases on unmount', () => {
    const clock = makeScheduler()
    let notify: (() => void) | null = null
    const disconnect = vi.fn()
    const factory: ResizeObserverFactory = (callback) => {
      notify = callback
      return { observe: vi.fn(), disconnect } as MeasuredHeightResizeObserver
    }
    const { container, unmount } = render(
      <Harness active resetKey="block:0" scheduler={clock.scheduler} factory={factory} />
    )
    const frame = container.firstElementChild as HTMLElement
    const content = frame.firstElementChild as HTMLElement
    expect(frame.style.height).toBe('100px')
    expect(frame.style.overflow).toBe('hidden')
    expect(notify).not.toBeNull()
    // A line-wrap growth: content is 120px, frame still 100px.
    content.dataset.testHeight = '120'
    act(() => notify?.())
    expect(frame.style.height).toBe('100px')
    expect(clock.pending()).toBe(1)
    act(() => clock.advance(BRISK_HEIGHT_MOTION_MS))
    expect(frame.style.height).toBe('120px')

    // A width change re-baselines without animating.
    content.dataset.testWidth = '320'
    content.dataset.testHeight = '90'
    act(() => notify?.())
    expect(frame.style.height).toBe('90px')
    expect(clock.pending()).toBe(0)

    unmount()
    expect(frame.style.height).toBe('')
    expect(frame.style.overflow).toBe('')
    expect(disconnect).toHaveBeenCalled()
  })

  it('does not arm while inactive (historic content never animates)', () => {
    const clock = makeScheduler()
    const disconnect = vi.fn()
    const factory: ResizeObserverFactory = () => ({ observe: vi.fn(), disconnect })
    const { container } = render(
      <Harness active={false} resetKey="block:0" scheduler={clock.scheduler} factory={factory} />
    )
    const frame = container.firstElementChild as HTMLElement
    expect(frame.style.height).toBe('')
    expect(clock.pending()).toBe(0)
    expect(disconnect).not.toHaveBeenCalled()
  })
})
