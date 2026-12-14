import { MessageBlockStatus, MessageBlockType, type ThinkingMessageBlock } from '@renderer/types/newMessage'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type * as AntdModule from 'antd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ThinkingBlock from '../ThinkingBlock'

const mockUseSettings = vi.fn()
const mockUseTranslation = vi.fn()
const motionState = vi.hoisted(() => ({ options: null as any, motionAvailable: true, measureHeight: 300 }))

vi.mock('@renderer/hooks/useSettings', () => ({
  useSettings: () => mockUseSettings()
}))

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => mockUseTranslation()
}))

vi.mock('antd', async (importOriginal) => {
  const actual = await importOriginal<typeof AntdModule>()
  return {
    ...actual,
    Tooltip: ({ children }: any) => <div data-testid="tooltip">{children}</div>
  }
})

vi.mock('@renderer/components/ThinkingEffect', () => ({
  __esModule: true,
  default: ({ variant = 'header', thinkingTimeText, content }: any) =>
    variant === 'preview' ? (
      <div data-thinking-effect="preview">{String(content)}</div>
    ) : (
      <div data-thinking-effect="header">{thinkingTimeText}</div>
    )
}))

vi.mock('../../../Markdown/Markdown', () => ({
  __esModule: true,
  default: ({ block }: any) => <div data-testid="mock-markdown">{block.content}</div>
}))

vi.mock('../../measuredHeightMotion', () => ({
  detectHeightMotionAvailable: () => motionState.motionAvailable,
  useMeasuredExpansion: (options: any) => {
    motionState.options = options
  }
}))

const para = (label: string, chars: number) => label.repeat(Math.ceil(chars / label.length)).slice(0, chars)
// Three ~1100-char paragraphs -> three segments; first slice is segment 1 only.
const longContent = [para('alpha-', 1100), para('bravo-', 1100), para('charlie-', 1100)].join('\n\n')

const block = (
  status: MessageBlockStatus,
  content = 'one short reasoning line\ntwo short reasoning lines'
): ThinkingMessageBlock => ({
  id: 'fold-presence-block',
  messageId: 'fold-presence-message',
  type: MessageBlockType.THINKING,
  status,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  content,
  thinking_millsec: 1200
})

/** Deterministic rAF queue: nothing appends until a test flushes a frame. */
const installFakeRaf = () => {
  const queue = new Map<number, FrameRequestCallback>()
  let nextId = 0
  const raf = vi.fn((cb: FrameRequestCallback) => {
    nextId += 1
    queue.set(nextId, cb)
    return nextId
  })
  const cancel = vi.fn((handle: number) => queue.delete(handle))
  vi.stubGlobal('requestAnimationFrame', raf)
  vi.stubGlobal('cancelAnimationFrame', cancel)
  const flushFrame = () => {
    const callbacks = [...queue.values()]
    queue.clear()
    act(() => {
      for (const cb of callbacks) cb(0)
    })
  }
  const flushAll = () => {
    // Each flush may schedule the next frame; bounded by segment count.
    for (let i = 0; i < 50 && queue.size > 0; i += 1) flushFrame()
  }
  return { queue, raf, cancel, flushFrame, flushAll }
}

describe('ThinkingBlock fold presence', () => {
  let fakeRaf: ReturnType<typeof installFakeRaf>

  beforeEach(() => {
    motionState.options = null
    motionState.motionAvailable = true
    motionState.measureHeight = 300
    // jsdom has no layout: give the measuring node a deterministic height so
    // the fixed target = min(measured, 420) is assertable through the hook options.
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      const height = this.getAttribute?.('data-testid') === 'thinking-measuring-node' ? motionState.measureHeight : 0
      return {
        height,
        width: 200,
        top: 0,
        left: 0,
        right: 200,
        bottom: height,
        x: 0,
        y: 0,
        toJSON: () => ({})
      } as DOMRect
    })
    fakeRaf = installFakeRaf()
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: false })
    mockUseTranslation.mockReturnValue({
      t: (key: string) => (key === 'common.copy' ? 'Copy' : key)
    })
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    vi.clearAllMocks()
  })

  it('keeps the outgoing body mounted through close and removes it on driver completion', async () => {
    render(<ThinkingBlock block={block(MessageBlockStatus.SUCCESS)} />)
    expect(screen.getByTestId('mock-markdown')).toBeTruthy()
    expect(screen.getAllByTestId('mock-markdown')).toHaveLength(1)

    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.getByTestId('mock-markdown')).toBeTruthy()
    const frame = document.querySelector('[data-thought-fold-frame="true"]') as HTMLElement
    expect(frame.getAttribute('aria-hidden')).toBe('true')
    expect(frame.hasAttribute('inert')).toBe(true)

    await act(async () => {
      motionState.options.onFoldSettled(false)
    })
    expect(screen.queryByTestId('mock-markdown')).toBeNull()
  })

  it('has exactly one body renderer across preview -> expanded -> preview (streaming stays full mount)', async () => {
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: true })
    render(<ThinkingBlock block={block(MessageBlockStatus.STREAMING)} />)
    expect(document.querySelector('[data-thinking-effect="preview"]')).toBeTruthy()
    expect(motionState.options?.observeContentGrowth).toBe(true)
    expect(motionState.options?.expanded).toBe(true)
    expect(screen.queryByTestId('mock-markdown')).toBeNull()

    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    // Streaming expand: live full Markdown mount in the click render, no chunking.
    expect(screen.getAllByTestId('mock-markdown')).toHaveLength(1)
    expect(screen.queryByTestId('thinking-segment')).toBeNull()
    expect(document.querySelector('[data-thinking-effect="preview"]')).toBeNull()
    expect(motionState.options?.observeContentGrowth).toBe(true)

    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.queryByTestId('mock-markdown')).toBeNull()
    expect(document.querySelector('[data-thinking-effect="preview"]')).toBeTruthy()

    await act(async () => {
      motionState.options.onFoldSettled(false)
    })
    expect(screen.queryByTestId('mock-markdown')).toBeNull()
    expect(document.querySelector('[data-thinking-effect="preview"]')).toBeTruthy()
  })

  it('chunks a completed expand: first slice immediate, rest appended per frame', () => {
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: true })
    render(<ThinkingBlock block={block(MessageBlockStatus.SUCCESS, longContent)} />)
    expect(screen.queryByTestId('mock-markdown')).toBeNull()

    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    // First chunk present in the click render — formatted, no provisional node.
    expect(screen.queryByTestId('thinking-provisional')).toBeNull()
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(1)
    expect(screen.getAllByTestId('mock-markdown')).toHaveLength(1)
    expect(screen.getByTestId('mock-markdown').textContent).toContain('alpha-')
    expect(screen.getByTestId('mock-markdown').textContent).not.toContain('bravo-')
    // Growth observation armed (but suppressed by the hook) while chunking
    // under a fixed target: contentKey stays 'body' and the target is the
    // measured min(300, 420) from the invisible measuring node.
    expect(motionState.options?.contentKey).toBe('body')
    expect(motionState.options?.observeContentGrowth).toBe(true)
    expect(motionState.options?.chunkingInProgress).toBe(true)
    expect(motionState.options?.fixedTargetPx).toBe(300)
    expect(motionState.options?.fixedTargetRef?.current).toBe(300)
    const measuringNode = screen.getByTestId('thinking-measuring-node')
    expect(measuringNode.getAttribute('aria-hidden')).toBe('true')
    expect(measuringNode.textContent).toContain('alpha-')
    expect(fakeRaf.queue.size).toBe(1)

    fakeRaf.flushFrame()
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(2)
    expect(motionState.options?.contentKey).toBe('body')
    // Target stays fixed across appends (single tween), node still present.
    expect(motionState.options?.fixedTargetRef?.current).toBe(300)
    expect(screen.getByTestId('thinking-measuring-node')).toBeTruthy()

    fakeRaf.flushFrame()
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(3)
    expect(screen.getAllByTestId('mock-markdown')).toHaveLength(3)
    // Settled: no further frames scheduled, growth released, node gone.
    expect(fakeRaf.queue.size).toBe(0)
    expect(motionState.options?.observeContentGrowth).toBe(false)
    expect(motionState.options?.chunkingInProgress).toBe(false)
    expect(screen.queryByTestId('thinking-measuring-node')).toBeNull()
  })

  it('caps the fixed target at the settled body cap for long content', () => {
    motionState.measureHeight = 9999
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: true })
    render(<ThinkingBlock block={block(MessageBlockStatus.SUCCESS, longContent)} />)
    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.getByTestId('thinking-measuring-node')).toBeTruthy()
    expect(motionState.options?.fixedTargetRef?.current).toBe(420)
  })

  it('cancels chunk scheduling on collapse mid-chunk and resets on next expand', async () => {
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: true })
    render(<ThinkingBlock block={block(MessageBlockStatus.SUCCESS, longContent)} />)
    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(1)
    expect(fakeRaf.queue.size).toBe(1)

    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    // Outgoing partial body stays for the close episode; scheduler cancelled.
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(1)
    expect(fakeRaf.cancel).toHaveBeenCalled()
    fakeRaf.flushAll()
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(1)

    await act(async () => {
      motionState.options.onFoldSettled(false)
    })
    expect(screen.queryByTestId('mock-markdown')).toBeNull()

    // Fresh expand restarts chunking from the first slice.
    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(1)
    fakeRaf.flushAll()
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(3)
  })

  it('initial-expanded completed block chunks from the first slice', () => {
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: false })
    render(<ThinkingBlock block={block(MessageBlockStatus.SUCCESS, longContent)} />)
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(1)
    fakeRaf.flushAll()
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(3)
  })

  it('mounts all segments immediately when motion is unavailable', () => {
    motionState.motionAvailable = false
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: true })
    render(<ThinkingBlock block={block(MessageBlockStatus.SUCCESS, longContent)} />)
    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.queryByTestId('thinking-provisional')).toBeNull()
    expect(screen.getAllByTestId('thinking-segment')).toHaveLength(3)
    expect(screen.getAllByTestId('mock-markdown')).toHaveLength(3)
    expect(fakeRaf.queue.size).toBe(0)
    // No measuring node / fixed target on the reduced-motion path.
    expect(screen.queryByTestId('thinking-measuring-node')).toBeNull()
    expect(motionState.options?.fixedTargetPx).toBeNull()
    expect(motionState.options?.fixedTargetRef?.current).toBeNull()
  })

  it('removes the measuring node and fixed target on collapse mid-chunk', () => {
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: true })
    render(<ThinkingBlock block={block(MessageBlockStatus.SUCCESS, longContent)} />)
    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.getByTestId('thinking-measuring-node')).toBeTruthy()
    expect(motionState.options?.fixedTargetRef?.current).toBe(300)

    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.queryByTestId('thinking-measuring-node')).toBeNull()
    expect(motionState.options?.fixedTargetPx).toBeNull()
    expect(motionState.options?.fixedTargetRef?.current).toBeNull()
    expect(motionState.options?.chunkingInProgress).toBe(false)
  })
})
