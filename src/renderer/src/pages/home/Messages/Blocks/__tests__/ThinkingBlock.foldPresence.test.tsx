import { MessageBlockStatus, MessageBlockType, type ThinkingMessageBlock } from '@renderer/types/newMessage'
import { act, fireEvent, render, screen } from '@testing-library/react'
import type * as AntdModule from 'antd'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import ThinkingBlock from '../ThinkingBlock'

const mockUseSettings = vi.fn()
const mockUseTranslation = vi.fn()
const motionState = vi.hoisted(() => ({ options: null as any }))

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
  useMeasuredExpansion: (options: any) => {
    motionState.options = options
  }
}))

const block = (status: MessageBlockStatus): ThinkingMessageBlock => ({
  id: 'fold-presence-block',
  messageId: 'fold-presence-message',
  type: MessageBlockType.THINKING,
  status,
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  content: 'one short reasoning line\ntwo short reasoning lines',
  thinking_millsec: 1200
})

describe('ThinkingBlock fold presence', () => {
  beforeEach(() => {
    motionState.options = null
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: false })
    mockUseTranslation.mockReturnValue({
      t: (key: string) => (key === 'common.copy' ? 'Copy' : key)
    })
  })

  afterEach(() => {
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

  it('has exactly one body renderer across preview -> expanded -> preview', async () => {
    mockUseSettings.mockReturnValue({ fontSize: 14, thoughtAutoCollapse: true })
    render(<ThinkingBlock block={block(MessageBlockStatus.STREAMING)} />)
    expect(document.querySelector('[data-thinking-effect="preview"]')).toBeTruthy()
    // Collapsed streaming preview is a live growth surface: the same frame
    // height controller observes it so 1->2 row growth tweens with the fold.
    expect(motionState.options?.observeContentGrowth).toBe(true)
    expect(motionState.options?.expanded).toBe(true)
    expect(screen.queryByTestId('mock-markdown')).toBeNull()

    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    expect(screen.getAllByTestId('mock-markdown')).toHaveLength(1)
    expect(document.querySelector('[data-thinking-effect="preview"]')).toBeNull()
    fireEvent.click(screen.getByTestId('collapse-header-thought'))
    // Streaming collapse mounts the preview in the SAME render: the one open
    // frame retargets from its live body height to the preview endpoint,
    // instead of closing to zero and growing the preview as a second episode.
    expect(screen.queryByTestId('mock-markdown')).toBeNull()
    expect(document.querySelector('[data-thinking-effect="preview"]')).toBeTruthy()

    await act(async () => {
      motionState.options.onFoldSettled(false)
    })
    expect(screen.queryByTestId('mock-markdown')).toBeNull()
    expect(document.querySelector('[data-thinking-effect="preview"]')).toBeTruthy()
  })
})
