import type { StreamOutputMeasurement } from '@renderer/types'
import type { Message } from '@renderer/types/newMessage'
import { AssistantMessageStatus } from '@renderer/types/newMessage'
import { render } from '@testing-library/react'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('i18next', () => ({
  t: (key: string) =>
    key === 'settings.messages.metrics' ? 'Client streaming receive speed (tok/s); token count is estimated' : key
}))

vi.mock('@renderer/services/EventService', () => ({
  EVENT_NAMES: { NAVIGATE_TO_MESSAGE: 'NAVIGATE_TO_MESSAGE' },
  EventEmitter: { emit: vi.fn() }
}))

vi.mock('antd', () => ({
  Popover: ({ content, children }: { content: ReactNode; children: ReactNode }) => (
    <div>
      <div data-testid="popover-content">{content}</div>
      {children}
    </div>
  )
}))

const { default: MessageTokens } = await import('../MessageTokens')

const makeMessage = (overrides: Partial<Message> = {}): Message =>
  ({
    id: 'm1',
    role: 'assistant',
    assistantId: 'a1',
    topicId: 't1',
    createdAt: '2024-01-01T00:00:00Z',
    status: AssistantMessageStatus.SUCCESS,
    blocks: [],
    usage: { prompt_tokens: 10, completion_tokens: 20, total_tokens: 30 },
    ...overrides
  }) as Message

const renderTokens = (message: Message) => render(<MessageTokens message={message} />)

const textOf = (message: Message) => renderTokens(message).container.textContent ?? ''

const measurement = (estimated_tokens = 30, duration_millsec = 2000) => ({
  basis: 'client-received-v1' as const,
  estimated_tokens,
  duration_millsec
})

describe('MessageTokens assistant footer', () => {
  it('renders input/output counts and the measured client-received speed', () => {
    const text = textOf(
      makeMessage({
        usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 999 } as Message['usage'],
        metrics: {
          completion_tokens: 100,
          time_first_token_millsec: 9900,
          time_completion_millsec: 100,
          stream_output: measurement(100, 1000)
        }
      })
    )

    expect(text).toContain('↑10')
    expect(text).toContain('↓100')
    expect(text).toContain('100.0 tok/s')
    expect(text).not.toContain('Tokens')
    expect(text).not.toContain('999')
  })

  it('keeps the saved speed when usage changes', () => {
    const message = makeMessage({
      usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110 } as Message['usage'],
      metrics: { stream_output: measurement(100, 1000) }
    })
    const { container, rerender } = render(<MessageTokens message={message} />)
    expect(container.textContent).toContain('100.0 tok/s')

    rerender(
      <MessageTokens
        message={makeMessage({
          usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } as Message['usage'],
          metrics: { stream_output: measurement(100, 1000) }
        })}
      />
    )

    expect(container.textContent).toContain('100.0 tok/s')
    expect(container.textContent).toContain('↓3')
  })

  it('shows the speed when a measurement exists but usage is absent', () => {
    const text = textOf(
      makeMessage({
        usage: undefined,
        metrics: { stream_output: measurement(50, 1000) }
      })
    )

    expect(text).toContain('50.0 tok/s')
    expect(text).not.toContain('↓')
    expect(text).not.toContain('undefined')
  })

  it('keeps a valid zero estimate as a zero rate', () => {
    const text = textOf(
      makeMessage({
        usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 } as Message['usage'],
        metrics: { stream_output: measurement(0, 200) }
      })
    )

    expect(text).toContain('0.0 tok/s')
  })

  it('shows no speed for legacy metrics without a stream measurement', () => {
    const text = textOf(
      makeMessage({
        usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 } as Message['usage'],
        metrics: { completion_tokens: 30, time_first_token_millsec: 500, time_completion_millsec: 2000 }
      })
    )

    expect(text).toContain('↓30')
    expect(text).not.toContain('tok/s')
  })

  it.each([
    ['wrong basis', { ...measurement(), basis: 'legacy-v0' }],
    ['zero duration', measurement(30, 0)],
    ['negative duration', measurement(30, -1)],
    ['non-finite duration', measurement(30, Number.NaN)],
    ['infinite duration', measurement(30, Number.POSITIVE_INFINITY)],
    ['negative estimate', measurement(-1, 1000)],
    ['non-finite estimate', measurement(Number.NaN, 1000)]
  ])('omits speed for a malformed measurement: %s', (_label, stream_output) => {
    const text = textOf(
      makeMessage({
        usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 } as Message['usage'],
        metrics: { stream_output: stream_output as StreamOutputMeasurement }
      })
    )

    expect(text).toContain('↓30')
    expect(text).not.toContain('tok/s')
  })

  it.each([
    AssistantMessageStatus.PENDING,
    AssistantMessageStatus.PROCESSING,
    AssistantMessageStatus.SEARCHING,
    AssistantMessageStatus.ERROR,
    AssistantMessageStatus.PAUSED
  ])('omits speed for a %s response', (status) => {
    const text = textOf(
      makeMessage({
        status,
        usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 } as Message['usage'],
        metrics: { stream_output: measurement(30, 1000) }
      })
    )

    expect(text).toContain('↓30')
    expect(text).not.toContain('tok/s')
  })

  it('explains that the speed is client-received and the token count is estimated', () => {
    const { getByTestId } = renderTokens(
      makeMessage({
        usage: { prompt_tokens: 10, completion_tokens: 100, total_tokens: 110 } as Message['usage'],
        metrics: { stream_output: measurement(100, 1000) }
      })
    )

    expect(getByTestId('popover-content').textContent).toBe(
      'Client streaming receive speed (tok/s); token count is estimated'
    )
  })

  it('renders the popover without requiring TTFT', () => {
    const { getByTestId } = renderTokens(
      makeMessage({
        usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 } as Message['usage'],
        metrics: { stream_output: measurement(30, 1000) }
      })
    )

    expect(getByTestId('popover-content').textContent).toContain('estimated')
  })

  it('renders no popover when no speed can be computed', () => {
    const { queryByTestId } = renderTokens(
      makeMessage({
        usage: { prompt_tokens: 10, completion_tokens: 30, total_tokens: 40 } as Message['usage'],
        metrics: { completion_tokens: 30, time_first_token_millsec: 1000, time_completion_millsec: 0 }
      })
    )

    expect(queryByTestId('popover-content')).toBeNull()
  })

  it('preserves the cost string', () => {
    const text = textOf(
      makeMessage({
        usage: { prompt_tokens: 1000, completion_tokens: 2000, total_tokens: 3000 } as Message['usage'],
        metrics: { stream_output: measurement(2000, 1000) },
        model: { pricing: { input_per_million_tokens: 1, output_per_million_tokens: 1 } }
      } as Partial<Message>)
    )

    expect(text).toContain('$0.003000')
  })
})

describe('MessageTokens user footer', () => {
  const userMessage = (usage: Message['usage']) =>
    makeMessage({ role: 'user', status: 'success' as Message['status'], usage })

  it('renders the prompt token count as input only', () => {
    const text = textOf(userMessage({ prompt_tokens: 12, completion_tokens: 0, total_tokens: 34 } as Message['usage']))

    expect(text).toContain('↑12')
    expect(text).not.toContain('↓')
    expect(text).not.toContain('tok/s')
    expect(text).not.toContain('Tokens')
    expect(text).not.toContain('34')
  })

  it('falls back to the recorded total when prompt tokens are absent', () => {
    const text = textOf(userMessage({ total_tokens: 34 } as Message['usage']))

    expect(text).toContain('↑34')
    expect(text).not.toContain('↓')
    expect(text).not.toContain('tok/s')
  })

  it('renders nothing when no usable input token count exists', () => {
    const text = textOf(userMessage({ total_tokens: Number.NaN } as Message['usage']))

    expect(text).toBe('')
  })
})
