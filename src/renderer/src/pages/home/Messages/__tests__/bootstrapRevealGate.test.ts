/**
 * Cold-start bootstrap reveal gate (`waitForBootstrapRevealReady`).
 *
 * Proves the unified gate with a real DOM container and controlled frames:
 * - presentation completeness (filesPath/explicit closure determination/
 *   divider residency/fonts) gates the reveal even when geometry is still;
 * - geometry changes restart the stillness run, including the target row's
 *   container-relative offset;
 * - complete + still reveals; bounded timeout still reveals;
 * - a lost bootstrap guard (topic/route/session/transition/mount) never
 *   reveals and cancels its frame/timer.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BOOTSTRAP_GEOMETRY_STABLE_FRAMES,
  BOOTSTRAP_REVEAL_TIMEOUT_MS,
  type BootstrapPresentationFacts,
  type BootstrapRevealGateInput,
  waitForBootstrapRevealReady
} from '../bootstrapRevealGate'

let frames: Map<number, FrameRequestCallback>
let nextFrameId: number

const flushFrame = (): void => {
  const due = [...frames.entries()]
  frames.clear()
  for (const [, callback] of due) callback(performance.now())
}

const microtasks = async (): Promise<void> => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve()
}

const track = (promise: Promise<boolean>): { settled: () => boolean; value: () => boolean | undefined } => {
  let done = false
  let result: boolean | undefined
  void promise.then((v) => {
    done = true
    result = v
  })
  return { settled: () => done, value: () => result }
}

const completeFacts = (overrides: Partial<BootstrapPresentationFacts> = {}): BootstrapPresentationFacts => ({
  topicId: 'topic-a',
  filesPath: '/files',
  contextClosureDetermined: true,
  contextBoundaryMessageId: null,
  contextBoundaryDividerKey: null,
  contextAnchorGroupKey: 'anchor',
  contextHasMessages: true,
  ...overrides
})

describe('cold-start bootstrap reveal gate', () => {
  let container: HTMLElement
  let originalFonts: unknown

  beforeEach(() => {
    vi.useFakeTimers()
    frames = new Map()
    nextFrameId = 0
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      const id = ++nextFrameId
      frames.set(id, callback)
      return id
    })
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      frames.delete(id)
    })
    container = document.createElement('div')
    document.body.appendChild(container)
    originalFonts = Object.getOwnPropertyDescriptor(document, 'fonts')?.value
  })

  afterEach(() => {
    container.remove()
    if (originalFonts === undefined) {
      Reflect.deleteProperty(document, 'fonts')
    } else {
      Object.defineProperty(document, 'fonts', { configurable: true, value: originalFonts })
    }
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  const openGate = (
    facts: BootstrapPresentationFacts,
    overrides: Partial<BootstrapRevealGateInput> = {}
  ): { gate: ReturnType<typeof track>; facts: (next: BootstrapPresentationFacts) => void } => {
    let current = facts
    const gate = track(
      waitForBootstrapRevealReady({
        container,
        targetMessageId: null,
        isStillTarget: () => true,
        getPresentationFacts: () => current,
        readAppInfoFilesPath: async () => null,
        ...overrides
      })
    )
    return { gate, facts: (next) => (current = next) }
  }

  it('does not reveal on still geometry while filesPath and closure are pending', async () => {
    let resolveAppInfo: (path: string | null) => void = () => undefined
    const appInfo = new Promise<string | null>((resolve) => {
      resolveAppInfo = resolve
    })
    const { gate, facts } = openGate(
      completeFacts({
        filesPath: '',
        contextClosureDetermined: false,
        contextBoundaryMessageId: null
      }),
      { readAppInfoFilesPath: () => appInfo }
    )

    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES + 2; i += 1) flushFrame()
    await microtasks()
    expect(gate.settled()).toBe(false)

    resolveAppInfo(null)
    await microtasks()
    // App_Info settled with no path: filesPath is determined unavailable.
    facts(completeFacts({ filesPath: '', contextClosureDetermined: true, contextBoundaryMessageId: 'b1' }))
    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()

    expect(gate.value()).toBe(true)
    expect(frames.size).toBe(0)
  })

  it('uses the explicit determined signal and skips App_Info when filesPath is published', async () => {
    const readAppInfo = vi.fn(async () => '/never')
    const { gate, facts } = openGate(completeFacts({ contextClosureDetermined: false }), {
      readAppInfoFilesPath: readAppInfo
    })

    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()
    expect(gate.settled()).toBe(false)
    expect(readAppInfo).not.toHaveBeenCalled()

    // Authority has answered null: divider absent by definition.
    facts(completeFacts({ contextClosureDetermined: true }))
    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()

    expect(gate.value()).toBe(true)
    expect(readAppInfo).not.toHaveBeenCalled()
  })

  it('treats a not-yet-started closure as undetermined even though it is not pending', async () => {
    const { gate, facts } = openGate(completeFacts({ contextClosureDetermined: undefined }))

    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES + 1; i += 1) flushFrame()
    await microtasks()
    expect(gate.settled()).toBe(false)

    facts(completeFacts({ contextClosureDetermined: true }))
    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()
    expect(gate.value()).toBe(true)
  })

  it('does not release while the closure fetch is loading', async () => {
    const { gate, facts } = openGate(completeFacts({ contextClosureDetermined: false }))

    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES + 2; i += 1) flushFrame()
    await microtasks()
    expect(gate.settled()).toBe(false)

    facts(completeFacts({ contextClosureDetermined: true }))
    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()
    expect(gate.value()).toBe(true)
  })

  it('releases on an authoritative null boundary', async () => {
    const { gate } = openGate(
      completeFacts({
        contextClosureDetermined: true,
        contextBoundaryMessageId: null,
        contextBoundaryDividerKey: null,
        contextAnchorGroupKey: null,
        contextHasMessages: false
      })
    )
    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()
    expect(gate.value()).toBe(true)
  })

  it('waits for the resident divider to be in the DOM', async () => {
    const { gate, facts } = openGate(
      completeFacts({ contextBoundaryMessageId: 'b1', contextBoundaryDividerKey: 'legacy-b' })
    )

    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES + 2; i += 1) flushFrame()
    await microtasks()
    expect(gate.settled()).toBe(false)

    const divider = document.createElement('div')
    divider.setAttribute('data-context-boundary', '')
    divider.setAttribute('data-context-legacy-key', 'legacy-b')
    container.appendChild(divider)
    facts(completeFacts({ contextBoundaryMessageId: 'b1', contextBoundaryDividerKey: 'legacy-b' }))
    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()
    expect(gate.value()).toBe(true)
  })

  it('does not wait for a divider whose boundary is outside the current window', async () => {
    const { gate } = openGate(completeFacts({ contextBoundaryMessageId: 'b1', contextBoundaryDividerKey: null }))

    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()
    expect(gate.value()).toBe(true)
  })

  it('waits for document.fonts.ready before releasing', async () => {
    let resolveFonts: () => void = () => undefined
    const fontsReady = new Promise<void>((resolve) => {
      resolveFonts = resolve
    })
    Object.defineProperty(document, 'fonts', { configurable: true, value: { ready: fontsReady } })
    const { gate } = openGate(completeFacts())

    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES + 1; i += 1) flushFrame()
    await microtasks()
    expect(gate.settled()).toBe(false)

    resolveFonts()
    await fontsReady
    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()

    expect(gate.value()).toBe(true)
  })

  it('restarts the stillness run when the container height changes', async () => {
    let height = 100
    Object.defineProperty(container, 'scrollHeight', { configurable: true, get: () => height })
    const { gate } = openGate(completeFacts())

    flushFrame()
    height = 200
    flushFrame()
    flushFrame()
    await microtasks()
    expect(gate.settled()).toBe(false)

    flushFrame()
    await microtasks()
    expect(gate.value()).toBe(true)
    expect(frames.size).toBe(0)
  })

  it('includes the target row offset in the geometry signature', async () => {
    const row = document.createElement('div')
    row.id = 'message-m1'
    let top = 10
    Object.defineProperty(row, 'getBoundingClientRect', {
      configurable: true,
      value: () => ({ top, bottom: top + 20, height: 20 })
    })
    container.appendChild(row)
    const { gate } = openGate(completeFacts(), { targetMessageId: 'm1' })

    flushFrame()
    top = 40
    flushFrame()
    flushFrame()
    await microtasks()
    expect(gate.settled()).toBe(false)

    flushFrame()
    await microtasks()
    expect(gate.value()).toBe(true)
  })

  it('reveals on the bounded timeout even while presentation is incomplete', async () => {
    const { gate } = openGate(completeFacts({ filesPath: '' }), {
      readAppInfoFilesPath: () => new Promise(() => undefined)
    })

    flushFrame()
    vi.advanceTimersByTime(BOOTSTRAP_REVEAL_TIMEOUT_MS)
    await microtasks()

    expect(gate.value()).toBe(true)
    expect(frames.size).toBe(0)
  })

  it('never reveals after the bootstrap guard is lost (switch/unmount/epoch)', async () => {
    let current = true
    const { gate } = openGate(completeFacts(), { isStillTarget: () => current })

    current = false
    flushFrame()
    await microtasks()

    expect(gate.value()).toBe(false)
    expect(frames.size).toBe(0)
    vi.advanceTimersByTime(BOOTSTRAP_REVEAL_TIMEOUT_MS)
    await microtasks()
    expect(gate.value()).toBe(false)
  })

  it('does not reject when the existing App_Info read rejects', async () => {
    const { gate } = openGate(completeFacts({ filesPath: '' }), {
      readAppInfoFilesPath: async () => Promise.reject(new Error('ipc unavailable'))
    })

    flushFrame()
    await microtasks()
    for (let i = 0; i < BOOTSTRAP_GEOMETRY_STABLE_FRAMES; i += 1) flushFrame()
    await microtasks()

    expect(gate.value()).toBe(true)
  })

  it('skips the wait entirely when the caller has no bootstrap session guard', async () => {
    const { gate } = openGate(completeFacts(), { isStillTarget: () => false })

    await microtasks()

    expect(gate.settled()).toBe(true)
    expect(gate.value()).toBe(false)
    // No rAF/timer is armed: a non-bootstrap reveal cannot be slowed here.
    expect(frames.size).toBe(0)
  })
})
