import { afterEach, describe, expect, it, vi } from 'vitest'

import { createViewportCommitWaiter, VIEWPORT_COMMIT_TIMEOUT_MS } from '../viewportCommitWaiter'

interface TestState {
  generation: number
  token: object | null
}

const waitForToken = (
  waiter: ReturnType<typeof createViewportCommitWaiter<TestState>>,
  state: TestState,
  token: object
) =>
  waiter.wait(
    state,
    (committedState) => {
      if (committedState.token === token) return true
      if (committedState.generation > state.generation) return false
      return null
    },
    VIEWPORT_COMMIT_TIMEOUT_MS
  )

afterEach(() => {
  vi.useRealTimers()
})

describe('viewportCommitWaiter', () => {
  it('does not run a token side effect before its begin state commits', async () => {
    const waiter = createViewportCommitWaiter<TestState>()
    const token = {}
    const sideEffect = vi.fn()
    const committed = waitForToken(waiter, { generation: 0, token: null }, token)

    void committed.then((isCurrent) => isCurrent && sideEffect())
    await Promise.resolve()
    expect(sideEffect).not.toHaveBeenCalled()

    waiter.notify({ generation: 1, token })
    await expect(committed).resolves.toBe(true)
    expect(sideEffect).toHaveBeenCalledOnce()
  })

  it('rejects a token replaced before its begin state commits', async () => {
    const waiter = createViewportCommitWaiter<TestState>()
    const committed = waitForToken(waiter, { generation: 0, token: null }, {})

    waiter.notify({ generation: 1, token: {} })

    await expect(committed).resolves.toBe(false)
  })

  it('rejects a token invalidated by reset', async () => {
    const waiter = createViewportCommitWaiter<TestState>()
    const committed = waitForToken(waiter, { generation: 2, token: null }, {})

    waiter.notify({ generation: 3, token: null })

    await expect(committed).resolves.toBe(false)
  })

  it('clears pending commits on unmount', async () => {
    const waiter = createViewportCommitWaiter<TestState>()
    const committed = waitForToken(waiter, { generation: 0, token: null }, {})

    waiter.cancelAll()

    await expect(committed).resolves.toBe(false)
  })

  it('accepts an already committed existing navigation token', async () => {
    const waiter = createViewportCommitWaiter<TestState>()
    const token = {}

    await expect(waitForToken(waiter, { generation: 1, token }, token)).resolves.toBe(true)
  })
})

describe('viewportCommitWaiter timeout', () => {
  it('resolves false when never notified', async () => {
    vi.useFakeTimers()
    const waiter = createViewportCommitWaiter<TestState>()
    const assertion = expect(waiter.wait({ generation: 0, token: null }, () => null, 2000)).resolves.toBe(false)

    await vi.advanceTimersByTimeAsync(2000)
    await assertion
  })

  it('does not settle twice: a notify after the timeout is a no-op', async () => {
    vi.useFakeTimers()
    const waiter = createViewportCommitWaiter<TestState>()
    const token = {}
    let settlements = 0
    let last: boolean | undefined
    waiter
      .wait(
        { generation: 0, token: null },
        (committedState) => {
          if (committedState.token === token) return true
          return null
        },
        1000
      )
      .then((value) => {
        settlements += 1
        last = value
      })

    await vi.advanceTimersByTimeAsync(1000)
    expect(settlements).toBe(1)
    expect(last).toBe(false)

    // Late matching notify must not re-settle the already-timed-out waiter.
    waiter.notify({ generation: 1, token })
    await vi.advanceTimersByTimeAsync(5000)
    expect(settlements).toBe(1)
    expect(last).toBe(false)
  })

  it('cancelAll clears the timer: no pending timer survives', async () => {
    vi.useFakeTimers()
    const waiter = createViewportCommitWaiter<TestState>()
    const committed = waiter.wait({ generation: 0, token: null }, () => null, 5000)
    expect(vi.getTimerCount()).toBe(1)

    waiter.cancelAll()
    expect(vi.getTimerCount()).toBe(0)

    await expect(committed).resolves.toBe(false)
    // Advancing past the original deadline settles nothing further.
    await vi.advanceTimersByTimeAsync(10000)
  })

  it('a notify match clears the timer: no pending timer survives', async () => {
    vi.useFakeTimers()
    const waiter = createViewportCommitWaiter<TestState>()
    const token = {}
    const committed = waiter.wait(
      { generation: 0, token: null },
      (committedState) => (committedState.token === token ? true : null),
      5000
    )
    expect(vi.getTimerCount()).toBe(1)

    waiter.notify({ generation: 1, token })
    expect(vi.getTimerCount()).toBe(0)

    await expect(committed).resolves.toBe(true)
  })

  it('a synchronous matcher match arms no timer', async () => {
    vi.useFakeTimers()
    const waiter = createViewportCommitWaiter<TestState>()
    const token = {}

    await expect(
      waiter.wait({ generation: 1, token }, (committedState) => (committedState.token === token ? true : null), 5000)
    ).resolves.toBe(true)
    expect(vi.getTimerCount()).toBe(0)

    await expect(waiter.wait({ generation: 1, token: null }, () => false, 5000)).resolves.toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('viewportCommitWaiter invalid timeout', () => {
  it('resolves false for NaN and negative timeouts without leaking timers', async () => {
    vi.useFakeTimers()
    const waiter = createViewportCommitWaiter<TestState>()

    const nanPromise = waiter.wait({ generation: 0, token: null }, () => null, NaN)
    const negativePromise = waiter.wait({ generation: 0, token: null }, () => null, -1)
    // Degraded to immediate (next-macrotask) timers: both are armed, none leaks.
    expect(vi.getTimerCount()).toBe(2)

    const assertion = Promise.all([
      expect(nanPromise).resolves.toBe(false),
      expect(negativePromise).resolves.toBe(false)
    ])
    await vi.advanceTimersByTimeAsync(10)
    await assertion
    // Settled waiters leave zero residual timers.
    expect(vi.getTimerCount()).toBe(0)
  })
})
