/**
 * Narrow per-consumer projection tokens (navigation / structure).
 *
 * The Main success envelope carries one conservative affected-topic set per
 * projection consumer (`ChatDbMutationEffects`: closure / navigation /
 * structure). Closure keeps its own total token (`contextClosure`); the two
 * passive projection readers below get their own NARROW topic-scoped tokens
 * so a consumer never reads the closure total token and unrelated topics
 * never refresh.
 *
 * - `ConversationNavigation` subscribes to the navigation namespace and
 *   refetches its snapshot only when THIS route's token changes.
 * - `useRouteScopedSegments` subscribes to the structure namespace the same
 *   way for its bundled structural read.
 *
 * Token shape is per-topic generation plus a global epoch (fail-closed
 * broadcast): `"<gen>:<epoch>"`. A malformed or channel-required-but-missing
 * effect notifies ALL topics in every namespace (never a silent no-op
 * success); a Main failure never reaches here (`unwrap` throws first, so a
 * failure publishes nothing).
 *
 * Caller-local only: no Redux, no persistence, no cross-window broadcast.
 */
export type ProjectionTokenListener = () => void

interface TopicTokenNamespace {
  subscribe: (listener: ProjectionTokenListener) => () => void
  getToken: (topicId: string) => string
  notifyTopics: (topicIds: readonly string[]) => void
  notifyAll: () => void
  resetForTests: () => void
}

function createTopicTokenNamespace(): TopicTokenNamespace {
  const generationsByTopic = new Map<string, number>()
  const listeners = new Set<ProjectionTokenListener>()
  let epoch = 0

  const emit = (): void => {
    for (const listener of [...listeners]) {
      try {
        listener()
      } catch {
        // Best-effort: one failing subscriber never blocks the others.
      }
    }
  }

  return {
    subscribe: (listener: ProjectionTokenListener): (() => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    getToken: (topicId: string): string => `${generationsByTopic.get(topicId) ?? 0}:${epoch}`,
    notifyTopics: (topicIds: readonly string[]): void => {
      let changed = false
      for (const topicId of topicIds) {
        if (typeof topicId !== 'string' || topicId.length === 0) continue
        generationsByTopic.set(topicId, (generationsByTopic.get(topicId) ?? 0) + 1)
        changed = true
      }
      if (changed) emit()
    },
    notifyAll: (): void => {
      epoch += 1
      emit()
    },
    resetForTests: (): void => {
      generationsByTopic.clear()
      listeners.clear()
      epoch = 0
    }
  }
}

const navigationTokens = createTopicTokenNamespace()
const structureTokens = createTopicTokenNamespace()

/** Subscribe to navigation-effect invalidations (outline reader). */
export function subscribeNavigationInvalidations(listener: ProjectionTokenListener): () => void {
  return navigationTokens.subscribe(listener)
}

/** Narrow navigation token for one topic (never the closure total token). */
export function getNavigationToken(topicId: string): string {
  return navigationTokens.getToken(topicId)
}

/** Notify navigation readers of exactly these topics. */
export function notifyNavigationTopics(topicIds: readonly string[]): void {
  navigationTokens.notifyTopics(topicIds)
}

/** Fail-closed navigation broadcast: every topic's token advances. */
export function notifyNavigationAll(): void {
  navigationTokens.notifyAll()
}

/** Subscribe to structure-effect invalidations (route-segments reader). */
export function subscribeStructureInvalidations(listener: ProjectionTokenListener): () => void {
  return structureTokens.subscribe(listener)
}

/** Narrow structure token for one topic (never the closure total token). */
export function getStructureToken(topicId: string): string {
  return structureTokens.getToken(topicId)
}

/** Notify structure readers of exactly these topics. */
export function notifyStructureTopics(topicIds: readonly string[]): void {
  structureTokens.notifyTopics(topicIds)
}

/** Fail-closed structure broadcast: every topic's token advances. */
export function notifyStructureAll(): void {
  structureTokens.notifyAll()
}

/** Test-only reset for both namespaces. */
export function resetProjectionTokensForTests(): void {
  navigationTokens.resetForTests()
  structureTokens.resetForTests()
}
