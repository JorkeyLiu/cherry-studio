export type ViewportCommitMatcher<T> = (committedState: T) => boolean | null

/**
 * Shared bound for every viewport commit wait: a commit that never lands
 * (unmounted container, lost notify, superseded transition) must not hold
 * a pending promise open. Timeout resolves `false` — the same terminal
 * state as supersede/cancel — so callers flow into the existing
 * cancel/failVisibleTransition handling. Never rejects.
 */
export const VIEWPORT_COMMIT_TIMEOUT_MS = 2000

interface PendingCommit<T> {
  matcher: ViewportCommitMatcher<T>
  resolve: (committed: boolean) => void
  timer: ReturnType<typeof setTimeout> | undefined
}

export interface ViewportCommitWaiter<T> {
  wait: (committedState: T, matcher: ViewportCommitMatcher<T>, timeoutMs: number) => Promise<boolean>
  notify: (committedState: T) => void
  cancelAll: () => void
}

export const createViewportCommitWaiter = <T>(): ViewportCommitWaiter<T> => {
  const pending = new Set<PendingCommit<T>>()

  // Exactly-once settlement: the first of notify-match / timeout / cancelAll
  // wins; late arrivals find the waiter already removed and no-op.
  const settle = (waiter: PendingCommit<T>, committed: boolean) => {
    if (!pending.has(waiter)) return
    pending.delete(waiter)
    if (waiter.timer !== undefined) {
      clearTimeout(waiter.timer)
      waiter.timer = undefined
    }
    waiter.resolve(committed)
  }

  return {
    wait(committedState, matcher, timeoutMs) {
      const result = matcher(committedState)
      // Synchronous match settles without arming any timer.
      if (result !== null) return Promise.resolve(result)

      return new Promise<boolean>((resolve) => {
        const waiter: PendingCommit<T> = { matcher, resolve, timer: undefined }
        pending.add(waiter)
        // Fail-closed bound: a non-finite/non-positive timeout degrades to an
        // immediate (next-macrotask) `false`, never to an unarmed leak.
        const ms = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0
        waiter.timer = setTimeout(() => settle(waiter, false), ms)
      })
    },
    notify(committedState) {
      for (const waiter of pending) {
        const result = waiter.matcher(committedState)
        if (result !== null) settle(waiter, result)
      }
    },
    cancelAll() {
      for (const waiter of pending) settle(waiter, false)
    }
  }
}
