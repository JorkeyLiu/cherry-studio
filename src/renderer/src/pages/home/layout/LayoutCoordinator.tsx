import type { FC, ReactNode } from 'react'
import { createContext, use, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useSyncExternalStore } from 'react'

/**
 * Generic layout coordinator (home scope).
 *
 * Participants (e.g. the composer island) publish only their semantic target
 * size plus a boundary animation phase — never per-frame visual values — on
 * the React snapshot path. The store aggregates participants per slot,
 * batches same-frame updates through one rAF, and publishes a stable
 * snapshot only when something semantically changed. Consumers subscribe per
 * slot, so a second dynamic participant merges into the layout without
 * touching Chat/Messages.
 *
 * Each slot carries its own independent meta: `revision` advances only on
 * size/membership changes (never on phase flips); `operationId` advances on
 * a new idle->animating episode or on an idle-state semantic size change
 * (never for in-animation target updates, never on animating->idle);
 * `transitioning` mirrors whether any participant of the slot is animating.
 * Consumers of one slot therefore never settle on another slot's animation.
 *
 * Visual footprint channel (same protocol, no React render, opt-in
 * consumption) — one live aggregate per slot merged from per-participant
 * frames:
 *
 * Participants additionally publish their live visual footprint per frame
 * through `publishVisual` (e.g. a Motion `onUpdate` measuring the animating
 * shell's border-box), keyed by their own participant id. The store keeps one
 * frame per participant and merges the slot aggregate through the same
 * placement rules as the semantic path (vertical sums heights, horizontal
 * sums widths, overlay/mixed take maxima). A registered participant with no
 * frame yet falls back to its latest semantic measure, so a joining animator
 * never jump-cuts the aggregate; an unmeasurable participant contributes
 * nothing. Visual publishes never touch the React snapshot: no revision, no
 * operationId, no listener notification on the slot/snapshot stores, so
 * per-frame values never re-render any consumer. Frames ride the animation
 * engine's own clock (the same `onUpdate`/completion callbacks driving the
 * visuals) — participants never build a second rAF or observer clock for the
 * visual path. Stale frames fail closed: a publish from an unknown,
 * unmounted, or slot-moved participant id is dropped and never resurrects
 * state. Interested surfaces subscribe imperatively via `subscribeVisual`
 * and apply the aggregate straight to the DOM; a visual tick never
 * begins/ends a layout operation of its own. Consumption is a per-consumer
 * product decision: surfaces that need per-frame geometry while an animation
 * runs subscribe through `useLayoutEpisodeFrame`, which binds each
 * imperative visual footprint to the slot's semantic episode identity
 * (`transitioning`/`operationId`/`revision`) so the consumer can settle
 * under the SAME operation the semantic path opened — no second clock, no
 * second episode, no per-component rAF/observer chain.
 *
 * Terminal convergence invariant: a slot's semantic target (idle) and its
 * visual current (post-completion) must report the same settled box — two
 * quantities of one slot, one measurement fact. The `useLayoutEpisode`
 * helper owns the whole boundary lifecycle (open on boundary flip, frames
 * on the animation clock, one handoff publishing the settled final before
 * the phase flip re-measures at rest) so dynamic components stop copying
 * their own phase/revision/settle chains.
 *
 * Local state only, no Redux, no persistence, no scroll/focus/snapshot
 * writes. This module never reads user content: participants decide what
 * their own measure closures read.
 */
export type LayoutPhase = 'idle' | 'animating'

export interface LayoutSize {
  width: number
  height: number
}

export type LayoutPlacement = 'vertical' | 'horizontal' | 'overlay'

export interface LayoutSlotSummary {
  width: number
  height: number
  participantIds: string[]
  /** Advances only on size/membership changes; never on phase flips. */
  revision: number
  /**
   * Advances on a new idle->animating episode or on an idle-state semantic
   * size change; never for in-animation target updates, never on
   * animating->idle.
   */
  operationId: number
  /** Whether any participant of this slot is currently animating. */
  transitioning: boolean
}

export interface LayoutSnapshot {
  revision: number
  operationId: number
  transitioning: boolean
  slots: Record<string, LayoutSlotSummary>
}

export interface LayoutParticipantOptions {
  id: string
  slot: string
  placement: LayoutPlacement
  phase: LayoutPhase
  measure: () => LayoutSize | null
  /**
   * Explicit keyed invalidation signal: re-registers (and re-measures) when
   * it changes. Use for semantic inputs (expanded/width/height keys); DOM
   * freshness for ref-read sizes comes from explicit invalidate() calls
   * (e.g. a content-box ResizeObserver), never from per-render effects.
   */
  invalidationKey?: unknown
}

interface ParticipantRecord {
  id: string
  slot: string
  placement: LayoutPlacement
  phase: LayoutPhase
  getMeasure: () => LayoutSize | null
}

interface SlotAggregate {
  width: number
  height: number
  participantIds: string[]
  transitioning: boolean
  fingerprint: string
}

const EMPTY_SLOT: LayoutSlotSummary = {
  width: 0,
  height: 0,
  participantIds: [],
  revision: 0,
  operationId: 0,
  transitioning: false
}

const INITIAL_SNAPSHOT: LayoutSnapshot = { revision: 0, operationId: 0, transitioning: false, slots: {} }

const normalizeSize = (size: LayoutSize | null): LayoutSize | null => {
  if (!size) return null
  const { width, height } = size
  if (typeof width !== 'number' || typeof height !== 'number') return null
  if (!Number.isFinite(width) || !Number.isFinite(height)) return null
  if (width < 0 || height < 0) return null
  return { width, height }
}

const aggregateSlot = (participants: ParticipantRecord[], measured: Map<string, LayoutSize>): SlotAggregate | null => {
  const ids: string[] = []
  const phases: string[] = []
  let placement: LayoutPlacement | null = null
  let mixed = false
  let width = 0
  let height = 0
  let widthMax = 0
  let heightMax = 0
  let widthSum = 0
  let heightSum = 0
  for (const participant of participants) {
    const size = measured.get(participant.id)
    if (!size) continue
    ids.push(participant.id)
    phases.push(participant.phase)
    if (placement === null) {
      placement = participant.placement
    } else if (placement !== participant.placement) {
      mixed = true
    }
    widthSum += size.width
    heightSum += size.height
    if (size.width > widthMax) widthMax = size.width
    if (size.height > heightMax) heightMax = size.height
  }
  if (ids.length === 0) return null
  ids.sort()
  if (!mixed && placement === 'horizontal') {
    width = widthSum
    height = heightMax
  } else if (!mixed && placement === 'vertical') {
    width = widthMax
    height = heightSum
  } else {
    width = widthMax
    height = heightMax
  }
  const fingerprint = `${width}x${height}|${[...phases].sort().join(',')}|${ids.join(',')}`
  const transitioning = phases.some((phase) => phase === 'animating')
  return { width, height, participantIds: ids, transitioning, fingerprint }
}

/**
 * Per-slot visual aggregate over one frame per participant. A registered
 * participant with no frame yet falls back to its latest semantic measure
 * (so a joining animator never jump-cuts the aggregate); an unmeasurable
 * participant contributes nothing. Placement rules are exactly the semantic
 * ones via `aggregateSlot`: same surface, same slot, same merge.
 */
const aggregateVisual = (
  participants: ParticipantRecord[],
  visuals: Map<string, { slot: string; size: LayoutSize }>
): LayoutSize | null => {
  const effectiveParticipants: ParticipantRecord[] = []
  const effective = new Map<string, LayoutSize>()
  for (const participant of participants) {
    const visual = visuals.get(participant.id)
    if (visual && visual.slot === participant.slot) {
      effectiveParticipants.push(participant)
      effective.set(participant.id, visual.size)
      continue
    }
    try {
      const semantic = normalizeSize(participant.getMeasure())
      if (semantic) {
        effectiveParticipants.push(participant)
        effective.set(participant.id, semantic)
      }
    } catch {
      // A throwing measure contributes nothing to the visual aggregate.
    }
  }
  const aggregate = aggregateSlot(effectiveParticipants, effective)
  if (!aggregate) return null
  return { width: aggregate.width, height: aggregate.height }
}

const sameVisual = (a: LayoutSize | null, b: LayoutSize | null): boolean => {
  if (a === null || b === null) return a === b
  return a.width === b.width && a.height === b.height
}

interface LayoutStore {
  subscribe: (listener: () => void) => () => void
  subscribeSlot: (slot: string, listener: () => void) => () => void
  getSnapshot: () => LayoutSnapshot
  getSlot: (slot: string) => LayoutSlotSummary
  register: (record: ParticipantRecord) => void
  unregister: (id: string) => void
  invalidate: () => void
  /**
   * Imperative visual footprint publish (no React render): records one
   * participant's live per-frame size and recomputes the slot aggregate,
   * notifying only visual subscribers. Never touches the snapshot,
   * revisions, operation ids, or slot/snapshot listeners. Fail-closed: a
   * publish from an unknown, unmounted, or slot-moved participant id is
   * dropped (returns false). Returns true when the slot aggregate changed
   * and subscribers ran.
   */
  publishVisual: (participantId: string, slot: string, size: LayoutSize) => boolean
  subscribeVisual: (slot: string, listener: () => void) => () => void
  getVisual: (slot: string) => LayoutSize | null
}
const sameIds = (a: string[], b: string[]): boolean => a.length === b.length && a.every((id, index) => id === b[index])

const createLayoutStore = (): LayoutStore => {
  const participants = new Map<string, ParticipantRecord>()
  let snapshot: LayoutSnapshot = INITIAL_SNAPSHOT
  const globalListeners = new Set<() => void>()
  const slotListeners = new Map<string, Set<() => void>>()
  // Latest imperative visual footprint per participant (never in the React
  // snapshot). Consumers read the per-slot aggregate merged from these.
  const participantVisuals = new Map<string, { slot: string; size: LayoutSize }>()
  const visualListeners = new Map<string, Set<() => void>>()
  // Retired per-slot meta survives removal so a re-added slot continues its
  // own revision/operationId sequence instead of restarting at zero.
  const slotMeta = new Map<string, { revision: number; operationId: number }>()
  let scheduled = false
  let lastFingerprint: string | null = null

  const flush = (): void => {
    const bySlot = new Map<string, ParticipantRecord[]>()
    for (const participant of participants.values()) {
      const list = bySlot.get(participant.slot)
      if (list) {
        list.push(participant)
      } else {
        bySlot.set(participant.slot, [participant])
      }
    }
    const measured = new Map<string, LayoutSize>()
    for (const participant of participants.values()) {
      try {
        const size = normalizeSize(participant.getMeasure())
        if (size) measured.set(participant.id, size)
      } catch {
        // A throwing measure never breaks the layout pass; the participant
        // simply contributes nothing this frame.
      }
    }
    const nextSlots: Record<string, LayoutSlotSummary> = {}
    const fingerprints: string[] = []
    let transitioning = false
    const changedSlots = new Set<string>()
    for (const [slot, list] of bySlot) {
      list.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      const aggregate = aggregateSlot(list, measured)
      if (!aggregate) continue
      fingerprints.push(`${slot}:${aggregate.fingerprint}`)
      if (aggregate.transitioning) transitioning = true
      const prev = snapshot.slots[slot]
      const stored = slotMeta.get(slot)
      const sizeChanged =
        !prev ||
        prev.width !== aggregate.width ||
        prev.height !== aggregate.height ||
        !sameIds(prev.participantIds, aggregate.participantIds)
      const wasAnimating = prev ? prev.transitioning : false
      let revision = prev ? prev.revision : (stored?.revision ?? 0)
      let operationId = prev ? prev.operationId : (stored?.operationId ?? 0)
      if (sizeChanged) revision += 1
      if (!wasAnimating && aggregate.transitioning) {
        // A new idle->animating episode (first sight while animating counts).
        operationId += 1
      } else if (!wasAnimating && !aggregate.transitioning && sizeChanged) {
        // An idle-state semantic size change (first sight counts).
        operationId += 1
      }
      // In-animation target updates advance revision only; animating->idle
      // advances neither.
      slotMeta.set(slot, { revision, operationId })
      if (prev && !sizeChanged && prev.transitioning === aggregate.transitioning) {
        nextSlots[slot] = prev
      } else {
        nextSlots[slot] = {
          width: aggregate.width,
          height: aggregate.height,
          participantIds: aggregate.participantIds,
          revision,
          operationId,
          transitioning: aggregate.transitioning
        }
        changedSlots.add(slot)
      }
    }
    fingerprints.sort()
    const fingerprint = fingerprints.join(';')
    if (fingerprint === lastFingerprint) return
    lastFingerprint = fingerprint
    const prevSlots = snapshot.slots
    for (const slot of Object.keys(prevSlots)) {
      if (!nextSlots[slot]) changedSlots.add(slot)
    }
    snapshot = {
      revision: snapshot.revision + 1,
      operationId: snapshot.operationId + 1,
      transitioning,
      slots: nextSlots
    }
    for (const listener of Array.from(globalListeners)) {
      try {
        listener()
      } catch {}
    }
    for (const slot of changedSlots) {
      const listeners = slotListeners.get(slot)
      if (!listeners) continue
      for (const listener of Array.from(listeners)) {
        try {
          listener()
        } catch {}
      }
    }
  }

  const schedule = (): void => {
    if (scheduled) return
    scheduled = true
    const run = (): void => {
      scheduled = false
      flush()
    }
    try {
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(run)
        return
      }
    } catch {}
    setTimeout(run, 0)
  }

  const notifyVisual = (slot: string): void => {
    const listeners = visualListeners.get(slot)
    if (!listeners || listeners.size === 0) return
    for (const listener of Array.from(listeners)) {
      try {
        listener()
      } catch {}
    }
  }

  const readVisualAggregate = (slot: string): LayoutSize | null => {
    const list: ParticipantRecord[] = []
    for (const participant of participants.values()) {
      if (participant.slot === slot) list.push(participant)
    }
    if (list.length === 0) return null
    return aggregateVisual(list, participantVisuals)
  }

  return {
    subscribe: (listener: () => void) => {
      globalListeners.add(listener)
      return () => {
        globalListeners.delete(listener)
      }
    },
    subscribeSlot: (slot: string, listener: () => void) => {
      let listeners = slotListeners.get(slot)
      if (!listeners) {
        listeners = new Set()
        slotListeners.set(slot, listeners)
      }
      listeners.add(listener)
      return () => {
        const current = slotListeners.get(slot)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) slotListeners.delete(slot)
      }
    },
    getSnapshot: () => snapshot,
    getSlot: (slot: string) => snapshot.slots[slot] ?? EMPTY_SLOT,
    register: (record: ParticipantRecord) => {
      const prev = participants.get(record.id)
      const moved = prev !== undefined && prev.slot !== record.slot
      const oldSlot = moved && prev ? prev.slot : null
      const beforeOld = oldSlot ? readVisualAggregate(oldSlot) : null
      const beforeNew = readVisualAggregate(record.slot)
      if (prev === undefined || moved) {
        // A fresh id never inherits a lingering frame, and a slot move
        // drops the stale-slot frame: re-registration never reuses a stale
        // visual. (Stale publishes after unregister are dropped in
        // `publishVisual`, so any leftover here is defensive only.)
        participantVisuals.delete(record.id)
      }
      participants.set(record.id, record)
      if (oldSlot) {
        const afterOld = readVisualAggregate(oldSlot)
        if (!sameVisual(beforeOld, afterOld)) notifyVisual(oldSlot)
      }
      const afterNew = readVisualAggregate(record.slot)
      if (!sameVisual(beforeNew, afterNew)) notifyVisual(record.slot)
      schedule()
    },
    unregister: (id: string) => {
      const record = participants.get(id)
      if (!record && !participantVisuals.has(id)) return
      const slot = record?.slot ?? participantVisuals.get(id)?.slot
      const before = slot ? readVisualAggregate(slot) : null
      const removed = record ? participants.delete(id) : false
      participantVisuals.delete(id)
      if (slot) {
        // A slot with no participants left keeps no visual state: late
        // subscribers read null until a participant returns.
        let remaining = false
        for (const participant of participants.values()) {
          if (participant.slot === slot) {
            remaining = true
            break
          }
        }
        if (!remaining) {
          for (const [participantId, visual] of participantVisuals) {
            if (visual.slot === slot) participantVisuals.delete(participantId)
          }
        }
        const after = readVisualAggregate(slot)
        if (!sameVisual(before, after)) notifyVisual(slot)
      }
      if (removed) schedule()
    },
    invalidate: () => {
      schedule()
    },
    publishVisual: (participantId: string, slot: string, size: LayoutSize) => {
      // Fail-closed: frames from an unknown, unmounted, or slot-moved
      // participant never touch the aggregate and never resurrect state.
      const record = participants.get(participantId)
      if (!record || record.slot !== slot) return false
      const normalized = normalizeSize(size)
      if (!normalized) return false
      const prev = participantVisuals.get(participantId)
      if (
        prev !== undefined &&
        prev.slot === slot &&
        prev.size.width === normalized.width &&
        prev.size.height === normalized.height
      ) {
        return false
      }
      const before = readVisualAggregate(slot)
      participantVisuals.set(participantId, { slot, size: normalized })
      const after = readVisualAggregate(slot)
      if (sameVisual(before, after)) return false
      notifyVisual(slot)
      return true
    },
    subscribeVisual: (slot: string, listener: () => void) => {
      let listeners = visualListeners.get(slot)
      if (!listeners) {
        listeners = new Set()
        visualListeners.set(slot, listeners)
      }
      listeners.add(listener)
      return () => {
        const current = visualListeners.get(slot)
        if (!current) return
        current.delete(listener)
        if (current.size === 0) visualListeners.delete(slot)
      }
    },
    getVisual: (slot: string) => readVisualAggregate(slot)
  }
}

const LayoutStoreContext = createContext<LayoutStore | null>(null)

export const LayoutCoordinatorProvider: FC<{ children: ReactNode }> = ({ children }) => {
  const [store] = useState<LayoutStore>(() => createLayoutStore())
  return <LayoutStoreContext value={store}>{children}</LayoutStoreContext>
}

const useLayoutStore = (): LayoutStore | null => use(LayoutStoreContext)

/**
 * Whole-snapshot subscription. The snapshot reference only changes when the
 * semantic fingerprint changed, so same-value reports never re-render.
 */
export const useLayoutSnapshot = (): LayoutSnapshot => {
  const store = useLayoutStore()
  const subscribe = useCallback((listener: () => void) => (store ? store.subscribe(listener) : () => {}), [store])
  const getSnapshot = useCallback((): LayoutSnapshot => store?.getSnapshot() ?? INITIAL_SNAPSHOT, [store])
  return useSyncExternalStore(subscribe, getSnapshot)
}

/**
 * Per-slot subscription: only re-renders when this slot's own summary
 * reference changed — size/membership, phase, or slot meta transitions each
 * mint a new reference, while unrelated slots never disturb this consumer.
 * Returns a stable empty summary when the slot has no measurable
 * participant yet.
 */
export const useLayoutSlot = (slot: string): LayoutSlotSummary => {
  const store = useLayoutStore()
  const subscribe = useCallback(
    (listener: () => void) => (store ? store.subscribeSlot(slot, listener) : () => {}),
    [store, slot]
  )
  const getSlot = useCallback((): LayoutSlotSummary => store?.getSlot(slot) ?? EMPTY_SLOT, [store, slot])
  return useSyncExternalStore(subscribe, getSlot)
}

/**
 * Participate in the layout protocol. Safe to call inside useLayoutEffect:
 * registration only mutates the internal participant map and schedules one
 * batched rAF flush — never a synchronous React state write. Unmount always
 * unregisters. The measure closure stays fresh through an internal ref, so
 * per-frame Motion inline styles never reach React: only semantic target
 * changes publish a new slot summary.
 */
export const useLayoutParticipant = (options: LayoutParticipantOptions): { invalidate: () => void } => {
  const store = useLayoutStore()
  const { id, slot, placement, phase, measure, invalidationKey } = options
  const measureRef = useRef(measure)
  measureRef.current = measure

  useLayoutEffect(() => {
    if (!store) return
    store.register({
      id,
      slot,
      placement,
      phase,
      getMeasure: () => measureRef.current()
    })
    return () => {
      store.unregister(id)
    }
    // Measure freshness comes from the ref above, never from deps: only
    // identity/semantic inputs re-register.
  }, [store, id, slot, placement, phase, invalidationKey])

  const invalidate = useCallback(() => {
    store?.invalidate()
  }, [store])

  return useMemo(() => ({ invalidate }), [invalidate])
}

/**
 * Stable imperative visual publisher for one participant of one slot. The
 * returned callback writes straight into the store (no React state, no rAF
 * batching): call it from a Motion `onUpdate` or any per-frame measuring
 * site. Stable across renders; safe to capture in animation callbacks.
 * Publishes from an unmounted or slot-moved id fail closed (return false).
 */
export const usePublishLayoutVisual = (slot: string, participantId: string): ((size: LayoutSize) => boolean) => {
  const store = useLayoutStore()
  return useCallback(
    (size: LayoutSize): boolean => {
      try {
        return store?.publishVisual(participantId, slot, size) ?? false
      } catch {
        return false
      }
    },
    [store, slot, participantId]
  )
}

/**
 * Imperative visual subscription for one slot: `onVisual` runs synchronously
 * on every published per-frame aggregate footprint (outside React render —
 * never `setState` here; write straight to the DOM). The current aggregate
 * is also delivered once on subscribe so late canvas mounts converge
 * immediately. Unsubscribes on unmount or slot change.
 */
export const useLayoutVisual = (slot: string, onVisual: (size: LayoutSize) => void): void => {
  const store = useLayoutStore()
  const onVisualRef = useRef(onVisual)
  onVisualRef.current = onVisual
  useLayoutEffect(() => {
    if (!store) return
    try {
      const current = store.getVisual(slot)
      if (current) onVisualRef.current(current)
    } catch {}
    return store.subscribeVisual(slot, () => {
      try {
        const next = store.getVisual(slot)
        if (next) onVisualRef.current(next)
      } catch {}
    })
  }, [store, slot])
}

/**
 * Episode-scoped visual frame: one imperative per-frame footprint plus the
 * semantic episode identity it belongs to. Fully generic — no viewport,
 * scroll, or route knowledge: the consumer injects its own sink (e.g. the
 * chat canvas settling through the shared keeper) at the boundary.
 *
 * - `size` is the slot's live visual footprint this frame (never a React
 *   render input; apply it straight to the DOM).
 * - `transitioning`/`operationId`/`revision` are the slot's CURRENT semantic
 *   episode identity, read imperatively at the same tick — never stored in
 *   React state, never opening a new operation. Frames of one animation
 *   therefore share one identity and settle under the operation the semantic
 *   path already opened; a stale frame (cancelled episode, route change,
 *   unmounted consumer) carries an identity the sink's gates refuse.
 */
export interface LayoutEpisodeFrame {
  size: LayoutSize
  transitioning: boolean
  operationId: number
  revision: number
}

/**
 * Episode-frame subscription for one slot: `onFrame` runs synchronously on
 * every published per-frame aggregate footprint with the slot's live semantic
 * episode identity attached (outside React render — never `setState` here).
 * The current aggregate footprint is also delivered once on subscribe so
 * late mounts converge immediately. Unsubscribes on unmount or slot change.
 * Adds no clock of its own: frames arrive on the participant's
 * animation-engine callbacks via `publishVisual`.
 */
export const useLayoutEpisodeFrame = (slot: string, onFrame: (frame: LayoutEpisodeFrame) => void): void => {
  const store = useLayoutStore()
  const onFrameRef = useRef(onFrame)
  onFrameRef.current = onFrame
  useLayoutEffect(() => {
    if (!store) return
    const emit = (): void => {
      try {
        const size = store.getVisual(slot)
        if (!size) return
        const summary = store.getSlot(slot)
        onFrameRef.current({
          size,
          transitioning: summary.transitioning,
          operationId: summary.operationId,
          revision: summary.revision
        })
      } catch {}
    }
    emit()
    return store.subscribeVisual(slot, emit)
  }, [store, slot])
}

/**
 * Dynamic-size episode options: one participant's canonical target plus its
 * live current, sharing the animation engine's clock.
 */
export interface LayoutEpisodeOptions {
  id: string
  slot: string
  placement: LayoutPlacement
  /**
   * Boundary signal: any identity/semantic input whose flip opens a new
   * episode while idle (e.g. expanded/collapsed). Pass a stable primitive —
   * per-frame values must never appear here. A flip while already animating
   * stays inside the in-flight episode (no extra episode opens); the newest
   * completion closes that episode, and a completion landing between flips
   * lets the next flip open a fresh one.
   */
  boundaryKey: unknown
  /**
   * Canonical target: the settled box the slot will occupy. Receives the
   * live phase: `idle` reads MUST be the settled border-box fact (the
   * terminal convergence invariant); `animating` reads are the prediction
   * converging to it. Never reads per-frame animation inline styles.
   */
  measureTarget: (phase: LayoutPhase) => LayoutSize | null
  /**
   * Live box read for the visual channel. Called only from `publishFrame`,
   * which the caller wires to the animation engine's own per-frame callback
   * (e.g. Motion `onUpdate`) — never on a second rAF/observer clock.
   * A throwing/NaN read publishes nothing.
   */
  readCurrent: () => LayoutSize | null
  /**
   * Explicit keyed invalidation for semantic target inputs (see
   * `useLayoutParticipant`); the phase flip re-registers on its own.
   */
  invalidationKey?: unknown
}

export interface LayoutEpisode {
  /**
   * Publish one visual frame from `readCurrent`. Stable across renders;
   * safe to capture in animation callbacks. Returns the store result.
   */
  publishFrame: () => boolean
  /**
   * Completion handoff: publishes the settled visual final, then closes the
   * episode — but only when the live box has converged to the episode's
   * locked intent (early/auxiliary completions are ignored). Stable; wire to the
   * animation engine's completion callback.
   */
  complete: () => void
  /** Re-measure the semantic target (content-box freshness, etc). */
  invalidate: () => void
}

/**
 * Convergence tolerance (px) for the completion gate below: covers subpixel
 * rounding plus the border-box/client-box residue between a live rect read
 * and a clientWidth-derived target (e.g. a 1px total border on the shell).
 * Real in-flight gaps are tens of px, so this never masks a live animation.
 */
const EPISODE_CLOSE_EPSILON_PX = 2

/**
 * Owns one dynamic participant's whole boundary lifecycle so components stop
 * copying their own phase/publish/complete chains: episode open on boundary
 * flip, visual frames on the animation clock, and one completion handoff
 * that converges the visual final before the idle re-measure. Unmount
 * unregisters; no timers, no rAF, no observers inside.
 *
 * Completion is convergence-gated: `complete` closes the episode only when
 * the live box already matches the episode's own locked intent — the
 * animating prediction, re-read fresh so reversals and content growth track
 * the latest intent — on the placement's
 * stacking dimension (height for vertical/overlay, width for
 * horizontal/overlay). Visual-only affordances that never enter layout (e.g.
 * a hover widening on a vertical slot) therefore cannot veto the close.
 * Completions from auxiliary animations sharing the same node (hover/tap
 * tweens that finish while the boundary animation just started) arrive
 * unconverged and are ignored, so a stillborn close can never freeze later
 * flips into a stuck episode. The real boundary completion converges and
 * closes.
 */
export const useLayoutEpisode = (options: LayoutEpisodeOptions): LayoutEpisode => {
  const store = useLayoutStore()
  const { id, slot, placement, boundaryKey, measureTarget, readCurrent, invalidationKey } = options
  const [animating, setAnimating] = useState(false)
  const phase: LayoutPhase = animating ? 'animating' : 'idle'
  const measureTargetRef = useRef(measureTarget)
  measureTargetRef.current = measureTarget
  const readCurrentRef = useRef(readCurrent)
  readCurrentRef.current = readCurrent
  const phaseRef = useRef(phase)
  phaseRef.current = phase

  // Boundary-only episode open: the first mount never opens one.
  const mountedRef = useRef(false)
  useEffect(() => {
    if (!mountedRef.current) {
      mountedRef.current = true
      return
    }
    setAnimating(true)
  }, [boundaryKey])

  useLayoutEffect(() => {
    if (!store) return
    store.register({
      id,
      slot,
      placement,
      phase,
      getMeasure: () => measureTargetRef.current(phaseRef.current)
    })
    return () => {
      store.unregister(id)
    }
    // Freshness comes from the refs above; only identity/semantic inputs
    // (plus the phase flip itself) re-register.
  }, [store, id, slot, placement, phase, invalidationKey])

  const publishVisual = usePublishLayoutVisual(slot, id)
  const publishFrame = useCallback((): boolean => {
    let size: LayoutSize | null = null
    try {
      size = readCurrentRef.current()
    } catch {
      return false
    }
    if (!size) return false
    try {
      return publishVisual(size)
    } catch {
      return false
    }
  }, [publishVisual])

  const complete = useCallback((): void => {
    // Converge the visual channel on the settled box first, so late
    // subscribers never read a stale mid-flight value.
    publishFrame()
    // Convergence gate: close only when the live box already matches the
    // episode's locked intent (the animating prediction — never the idle
    // read, which mid-flight IS the live box and would rubber-stamp any
    // early completion). An early/auxiliary completion (hover/tap tween on
    // the same node) arrives far from the locked intent and must not
    // stillborn-close the episode — the boundary completion converges on
    // its own prediction and closes.
    let current: LayoutSize | null = null
    let intent: LayoutSize | null = null
    try {
      current = readCurrentRef.current()
      intent = measureTargetRef.current('animating')
    } catch {
      return
    }
    if (!current || !intent) return
    // Placement's stacking dimension only: a vertical slot's width may
    // legitimately rest on a visual-only affordance (hover widening) that
    // never enters the semantic target, so width must not veto its close.
    const converged =
      placement === 'horizontal'
        ? Math.abs(current.width - intent.width) <= EPISODE_CLOSE_EPSILON_PX
        : placement === 'overlay'
          ? Math.abs(current.width - intent.width) <= EPISODE_CLOSE_EPSILON_PX &&
            Math.abs(current.height - intent.height) <= EPISODE_CLOSE_EPSILON_PX
          : Math.abs(current.height - intent.height) <= EPISODE_CLOSE_EPSILON_PX
    if (converged) setAnimating(false)
  }, [publishFrame, placement])

  const invalidate = useCallback((): void => {
    store?.invalidate()
  }, [store])

  return useMemo(() => ({ publishFrame, complete, invalidate }), [publishFrame, complete, invalidate])
}
