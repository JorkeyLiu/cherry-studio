/**
 * Commands-only isolation of the top branch selector row (`TopicContent`).
 *
 * The branch row needs exactly one viewport capability — the stable
 * `requestTopRoute` command — and never renders phase/version/connection, so
 * it subscribes to `RouteViewportCommandsContext` only. This suite proves the
 * isolation through the REAL provider:
 * - a Commands-only consumer does NOT re-render when the projection
 *   broadcasts a version bump (`notifyChanged`), while a version consumer
 *   does,
 * - the Commands value identity is stable across the broadcast,
 * - the stable `requestTopRoute` command still routes through the single
 *   controller entry and dispatches the selected-route switch (the only
 *   viewport use `TopicContent` retains).
 *
 * `Messages` keeps observing phase/connection for its own lane; that lane is
 * untouched here and covered by its own suites.
 */
import { act, render } from '@testing-library/react'
import { useEffect, useRef } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  type RouteViewportCommands,
  RouteViewportProvider,
  useRouteViewport,
  useRouteViewportCommands
} from '../routeViewportContext'

vi.mock('@renderer/services/scrollSnapshotCache', () => ({
  handleScrollSnapshotCleared: vi.fn(),
  handleScrollSnapshotRead: vi.fn(() => true),
  handleScrollSnapshotSaved: vi.fn(),
  isScrollSnapshotInvalidated: vi.fn(() => false)
}))

const dispatchMock = vi.hoisted(() => vi.fn())
vi.mock('@renderer/store', () => ({
  useAppDispatch: () => dispatchMock,
  useAppSelector: () => null
}))

let keyvStore: Map<string, unknown>
beforeEach(() => {
  keyvStore = new Map()
  ;(window as unknown as { keyv: unknown }).keyv = {
    get: (k: string) => keyvStore.get(k),
    set: (k: string, v: unknown) => {
      keyvStore.set(k, v)
    },
    remove: (k: string) => {
      keyvStore.delete(k)
    }
  }
  dispatchMock.mockClear()
})

const CommandsOnlyProbe = ({
  renders,
  onCommands
}: {
  renders: { count: number }
  onCommands: (c: RouteViewportCommands) => void
}) => {
  const commands = useRouteViewportCommands()
  renders.count += 1
  const ref = useRef(commands)
  ref.current = commands
  useEffect(() => {
    onCommands(commands)
  }, [commands, onCommands])
  return null
}

const VersionProbe = ({ renders }: { renders: { count: number } }) => {
  const { version } = useRouteViewport()
  renders.count += 1
  void version
  return null
}

describe('route viewport Commands-only isolation (TopicContent contract)', () => {
  it('does not re-render a Commands-only consumer on a version broadcast', () => {
    const commandsRenders = { count: 0 }
    const versionRenders = { count: 0 }
    let commands: RouteViewportCommands | null = null
    const view = render(
      <RouteViewportProvider topicId="t1" initialRoute={null}>
        <CommandsOnlyProbe renders={commandsRenders} onCommands={(c) => (commands = c)} />
        <VersionProbe renders={versionRenders} />
      </RouteViewportProvider>
    )
    expect(commands).not.toBeNull()
    const live = commands as unknown as RouteViewportCommands
    expect(commandsRenders.count).toBe(1)
    const versionRendersAfterMount = versionRenders.count
    expect(versionRendersAfterMount).toBeGreaterThanOrEqual(1)

    act(() => {
      live.notifyChanged()
    })

    // The version consumer re-rendered; the Commands-only row did not.
    expect(versionRenders.count).toBeGreaterThan(versionRendersAfterMount)
    expect(commandsRenders.count).toBe(1)
    view.unmount()
  })

  it('keeps the Commands value identity stable across version broadcasts', () => {
    const seen: RouteViewportCommands[] = []
    const view = render(
      <RouteViewportProvider topicId="t1" initialRoute={null}>
        <CommandsOnlyProbe renders={{ count: 0 }} onCommands={(c) => seen.push(c)} />
      </RouteViewportProvider>
    )
    const first = seen[seen.length - 1]
    act(() => {
      first.notifyChanged()
    })
    act(() => {
      first.notifyChanged()
    })
    // No new Commands identity was published by the broadcasts.
    expect(seen.length).toBe(1)
    expect(seen[0]).toBe(first)
    view.unmount()
  })

  it('still routes through the single requestTopRoute entry and dispatches the switch', () => {
    let commands: RouteViewportCommands | null = null
    const view = render(
      <RouteViewportProvider topicId="t1" initialRoute={null}>
        <CommandsOnlyProbe renders={{ count: 0 }} onCommands={(c) => (commands = c)} />
      </RouteViewportProvider>
    )
    const live = commands as unknown as RouteViewportCommands
    let outcome: { epoch: number; fresh: boolean } | null = null
    act(() => {
      outcome = live.requestTopRoute('t1', 'b-9')
    })
    expect(outcome).toEqual(expect.objectContaining({ fresh: true }))
    expect(dispatchMock.mock.calls.map((call) => call[0])).toEqual([
      expect.objectContaining({ type: 'topicBranch/activeBranchSet', payload: { topicId: 't1', branchId: 'b-9' } })
    ])
    view.unmount()
  })
})
