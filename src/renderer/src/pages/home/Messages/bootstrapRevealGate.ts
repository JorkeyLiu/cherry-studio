/**
 * Cold-start bootstrap reveal gate — the ONE definition of first-window
 * presentation readiness.
 *
 * Scope boundary: this gate is only for the first positioning reveal of a
 * cold-start bootstrap session (default/latest, pending navigation lane and
 * saved-restore lane). Runtime topic switches, activation sessions and
 * ordinary pending-navigation reveals never call it; their route pipeline
 * stays unchanged. Callers must arm it with a bootstrap-session guard.
 *
 * A bootstrap reveal requires:
 * - the projection is proven by the unchanged `resolveTargetProjectionReadiness`
 *   gate in `routeFirstPlacement` (the pre-paint attempt still owns first
 *   placement and the placement ack still gates the stable commit);
 * - first-window presentation is complete: runtime.filesPath is determined,
 *   the current topic's context closure has an EXPLICIT determined signal,
 *   document.fonts has settled, and the context divider row is mounted when
 *   the authoritative boundary message is resident in the current window;
 * - the container geometry is still for `BOOTSTRAP_GEOMETRY_STABLE_FRAMES`
 *   consecutive rAF samples. Component-level async content (e.g. the math
 *   runtime) is not enumerated; a height change from any source resets the
 *   stillness count and is covered by this geometric term.
 *
 * The wait is bounded by `BOOTSTRAP_REVEAL_TIMEOUT_MS`; a timeout still
 * reveals so a slow font/IPC/component never hangs the cold start. Every path
 * resolves a boolean (never rejects), cancels its own frame/timer, and
 * re-checks the guard so a route/topic/epoch/mount change never reveals a
 * stale session.
 */

export const BOOTSTRAP_REVEAL_TIMEOUT_MS = 1500

/**
 * Consecutive unchanged geometry samples required before revealing. Three
 * frames cover the first-scroll + image/font relayout burst without turning
 * the cold start into a long animation wait.
 */
export const BOOTSTRAP_GEOMETRY_STABLE_FRAMES = 3

/** Live facts read from the existing contextInfoService/store state. */
export interface BootstrapPresentationFacts {
  topicId: string
  /** `runtime.filesPath`; '' until app init dispatches getAppInfo. */
  filesPath: string | null | undefined
  /**
   * Explicit "authority has answered" signal from `useContextClosure`.
   * Never inferred from `isAuthoritativePending !== true`: before a cold
   * fetch starts, or while it is in flight, that value is also non-pending.
   */
  contextClosureDetermined: boolean | undefined
  /** Authoritative boundary id, or an authoritative null (no divider). */
  contextBoundaryMessageId: string | null | undefined
  /**
   * Render-plan resident marker: the legacy group key where the boundary
   * divider belongs when the boundary message is in the current window, else
   * null. The DOM check below matches this key, so a stale divider from an
   * older route/window cannot satisfy the gate.
   */
  contextBoundaryDividerKey: string | null | undefined
  contextAnchorGroupKey: string | null | undefined
  contextHasMessages: boolean | undefined
}

export interface BootstrapRevealGateInput {
  container: HTMLElement | null
  /** Target row whose container-relative offset joins the geometry signature. */
  targetMessageId: string | null
  /** Bootstrap-session currency: topic + route + mount + session epoch + transition epoch. */
  isStillTarget: () => boolean
  getPresentationFacts: () => BootstrapPresentationFacts
  /** Existing `window.api.getAppInfo()` read; must never throw. */
  readAppInfoFilesPath: () => Promise<string | null | undefined>
  timeoutMs?: number
}

const scheduleFrame = (callback: () => void): number => {
  if (typeof requestAnimationFrame === 'function') return requestAnimationFrame(() => callback())
  return setTimeout(callback, 16) as unknown as number
}

const cancelFrame = (handle: number): void => {
  if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(handle)
  else clearTimeout(handle as unknown as ReturnType<typeof setTimeout>)
}

/** filesPath is determined when non-empty, or when App_Info settled with no path. */
const isFilesPathDetermined = (
  facts: BootstrapPresentationFacts,
  appInfoSettled: boolean,
  appInfoFilesPath: string | null | undefined
): boolean => {
  // No runtime slice (isolated renderer harness): there is no filesPath
  // dependency to wait for.
  if (typeof facts.filesPath !== 'string') return true
  if (facts.filesPath.length > 0) return true
  if (!appInfoSettled) return false
  return !(typeof appInfoFilesPath === 'string' && appInfoFilesPath.length > 0)
}

/**
 * The divider is decidable ONLY on the explicit closure-determined signal.
 * Legal empty routes are already reported determined by `useContextClosure`
 * (accept-null path), so no local timing/pending inference is needed here.
 */
const isContextClosureDetermined = (facts: BootstrapPresentationFacts): boolean =>
  facts.contextClosureDetermined === true

/**
 * Divider completeness. The precise source is the render plan's resident
 * marker paired with the mounted DOM node: the plan says the authoritative
 * boundary message belongs to the current window and supplies its legacy
 * group key; only a committed `[data-context-boundary]` node carrying that
 * exact key proves the row is actually in the DOM. A render-plan marker by
 * itself describes the next React tree, not a painted row, while any divider
 * node without the current key can be stale from an older window. When the
 * boundary is outside the window the divider is legitimately absent (later
 * expansion is handled by the existing keeper), so this term completes
 * immediately rather than burning the timeout.
 */
const isContextDividerComplete = (container: HTMLElement, facts: BootstrapPresentationFacts): boolean => {
  if (!facts.contextBoundaryMessageId) return true
  const dividerKey = facts.contextBoundaryDividerKey
  if (!dividerKey) return true
  const dividers = container.querySelectorAll('[data-context-boundary]')
  for (const node of dividers) {
    if (node.getAttribute('data-context-legacy-key') === dividerKey) return true
  }
  return false
}

/**
 * Resolve true only when the caller may proceed to the (still hidden)
 * first-position commit; false means the session is no longer current and the
 * caller must not place/reveal anything.
 */
export const waitForBootstrapRevealReady = (input: BootstrapRevealGateInput): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const container = input.container
    if (!container || !input.isStillTarget()) {
      resolve(false)
      return
    }
    const timeoutMs = input.timeoutMs ?? BOOTSTRAP_REVEAL_TIMEOUT_MS
    const startedAt = Date.now()
    let frame: number | null = null
    let timer: ReturnType<typeof setTimeout> | null = null
    let finished = false
    let fontsReady = false
    let appInfoSettled = false
    let appInfoFilesPath: string | null | undefined = null
    let stableFrames = 0
    let lastSignature: string | null = null

    const finish = (result: boolean): void => {
      if (finished) return
      finished = true
      if (frame !== null) cancelFrame(frame)
      if (timer !== null) clearTimeout(timer)
      resolve(result)
    }

    const fonts = (document as Document & { fonts?: { ready?: Promise<unknown> } }).fonts
    if (fonts && typeof fonts.ready?.then === 'function') {
      // Both outcomes count: a font-load failure must not hold the first screen.
      void fonts.ready.then(
        () => {
          fontsReady = true
        },
        () => {
          fontsReady = true
        }
      )
    } else {
      fontsReady = true
    }

    // Only ask for App_Info when the store has not published filesPath yet.
    // This is the existing IPC, never a new channel; resolution with an empty
    // path (or rejection) means "determined unavailable".
    const initial = input.getPresentationFacts()
    if (typeof initial.filesPath === 'string' && initial.filesPath.length === 0) {
      let read: Promise<string | null | undefined>
      try {
        read = input.readAppInfoFilesPath()
      } catch {
        read = Promise.resolve(null)
      }
      void Promise.resolve(read).then(
        (path) => {
          appInfoFilesPath = path
          appInfoSettled = true
          if (!input.isStillTarget()) finish(false)
        },
        () => {
          appInfoSettled = true
          if (!input.isStillTarget()) finish(false)
        }
      )
    } else {
      appInfoSettled = true
    }

    const geometrySignature = (): string => {
      let height = ''
      try {
        height = String(container.scrollHeight)
      } catch {
        height = ''
      }
      let offset = ''
      const row = input.targetMessageId ? document.getElementById(`message-${input.targetMessageId}`) : null
      if (row && row.isConnected && container.contains(row)) {
        try {
          const delta = row.getBoundingClientRect().top - container.getBoundingClientRect().top
          if (Number.isFinite(delta)) offset = delta.toFixed(2)
        } catch {
          offset = ''
        }
      }
      return `${height}|${offset}`
    }

    const step = (): void => {
      if (finished) return
      if (!input.isStillTarget()) {
        finish(false)
        return
      }
      if (Date.now() - startedAt >= timeoutMs) {
        finish(input.isStillTarget())
        return
      }
      const facts = input.getPresentationFacts()
      const complete =
        isFilesPathDetermined(facts, appInfoSettled, appInfoFilesPath) &&
        isContextClosureDetermined(facts) &&
        isContextDividerComplete(container, facts) &&
        fontsReady
      const signature = geometrySignature()
      // The first complete sample is the first still frame; a changed
      // signature restarts at one, while an incomplete presentation resets
      // to zero.
      if (!complete) stableFrames = 0
      else if (signature !== lastSignature) stableFrames = 1
      else stableFrames += 1
      lastSignature = signature
      if (complete && stableFrames >= BOOTSTRAP_GEOMETRY_STABLE_FRAMES) {
        finish(input.isStillTarget())
        return
      }
      frame = scheduleFrame(step)
    }

    timer = setTimeout(() => finish(input.isStillTarget()), timeoutMs)
    frame = scheduleFrame(step)
  })
