import * as fs from 'node:fs'

import reducer, { newMessagesActions } from '@renderer/store/newMessage'
import type { Message } from '@renderer/types/newMessage'
import { describe, expect, it } from 'vitest'

function msg(id: string): Message {
  return { id, topicId: 't1' } as unknown as Message
}

/**
 * Production wiring for atomic pagination capability (A).
 *
 * Both ordinary pagination directions merge through ONE loader plus the
 * navigation around-merge, and every one of them must publish via the
 * single-commit `messagesWindowMerged` action (merged messages + route +
 * response-window capability). A bare `messagesReceived(merged)` would clear the
 * mutable capability and publish an intermediate all-immutable frame.
 */
describe('Messages window-merge wiring (atomic capability)', () => {
  const source = fs.readFileSync('src/renderer/src/pages/home/Messages/Messages.tsx', 'utf8')

  it('ordinary pagination publishes merged messages + route + capability atomically', () => {
    const idx = source.indexOf('const startWindowPageLoad')
    expect(idx).toBeGreaterThanOrEqual(0)
    const slice = source.slice(idx, idx + 26000)
    expect(slice).toMatch(/fetchMessagesWindow/)
    expect(slice).toMatch(/mergeWindowIntoTopic/)
    expect(slice).toMatch(/messagesWindowMerged/)
    expect(slice).toMatch(/mutableMessageIds/)
    expect(slice).toMatch(/route:\s*routeAtStart/)
    const code = slice
      .split('\n')
      .filter((l) => !l.trim().startsWith('//'))
      .join('\n')
    expect(code).not.toMatch(/messagesReceived\(\{\s*topicId:\s*topicIdAtStart,\s*messages:\s*merged/)
  })

  it('both directions share exactly ONE ordinary pagination loader', () => {
    // One definition, reached for either direction through the shared
    // directional parameter — never a second loader or a second compensation
    // path for the newer direction.
    expect((source.match(/const startWindowPageLoad/g) ?? []).length).toBe(1)
    expect(source).not.toMatch(/const loadNewerMessages/)
    expect(source).not.toMatch(/const startOlderWindowLoad/)
    expect(source).toMatch(/startWindowPageLoad\(direction\)/)
    const idx = source.indexOf('const startWindowPageLoad')
    expect(idx).toBeGreaterThanOrEqual(0)
    const slice = source.slice(idx, idx + 26000)
    // Bounded pagination transition derived from the accepted merge BEFORE
    // publication: the loaded edge grows by the page, the opposite-edge trim
    // never crosses the live reading row, and only the loaded edge takes the
    // response's authoritative completeness flag.
    expect(slice).toMatch(/canAdvancePaginationWindow/)
    expect(slice).toMatch(/applyWindowTransition\(\{\s*kind: 'paginate'/)
    // The read's own declaration enters through the single Main-meta adapter,
    // so its flags keep the rows they were declared on.
    expect(slice).toMatch(/responseWindow:\s*readWindowAuthority\(response\.window\)/)
  })

  it('navigation around-merge publishes via the same atomic action', () => {
    const idx = source.indexOf('Atomic staged publication (blocks then merged')
    expect(idx).toBeGreaterThanOrEqual(0)
    const slice = source.slice(idx, idx + 4000)
    expect(slice).toMatch(/messagesWindowMerged/)
    expect(slice).toMatch(/ensured\.mutableMessageIds/)
    expect(slice).toMatch(/route:\s*routeAtStart/)
  })

  it('single commit installs merged order and merged capability together (no intermediate clear)', () => {
    let s = reducer(undefined, { type: '@@init' } as never)
    s = reducer(s, newMessagesActions.messagesReceived({ topicId: 't1', messages: [msg('m2'), msg('m3')] }))
    s = reducer(
      s,
      newMessagesActions.rebaseRouteMessages({
        topicId: 't1',
        messages: [msg('m2'), msg('m3')],
        route: null,
        mutableMessageIds: ['m2']
      })
    )
    const beforeCap = [...(s.mutableMessageIdsByTopic['t1'] ?? [])]
    expect(beforeCap).toEqual(['m2'])
    // The production pagination/navigate path dispatches exactly ONE action.
    s = reducer(
      s,
      newMessagesActions.messagesWindowMerged({
        topicId: 't1',
        messages: [msg('m0'), msg('m1'), msg('m2'), msg('m3')],
        route: null,
        mutableMessageIds: ['m0']
      })
    )
    expect(s.messageIdsByTopic['t1']).toEqual(['m0', 'm1', 'm2', 'm3'])
    expect(new Set(s.mutableMessageIdsByTopic['t1'])).toEqual(new Set(['m2', 'm0']))
  })
})
