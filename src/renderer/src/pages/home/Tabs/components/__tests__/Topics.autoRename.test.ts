import type { Topic } from '@renderer/types'
import { describe, expect, it } from 'vitest'

import { resolveManualAutoRenameProjection } from '../Topics'

function makeLatest(overrides: Partial<Topic> = {}): Topic {
  return {
    id: 'topic-1',
    assistantId: 'assistant-1',
    name: 'New Topic',
    pinned: false,
    prompt: '',
    isAutoNamingEligible: false,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    messages: [],
    ...overrides
  } as Topic
}

describe('resolveManualAutoRenameProjection (manual Auto Rename authoritative flag)', () => {
  it('projects name + false eligibility on authoritative success (consumes, never re-arms)', () => {
    const latest = makeLatest({ pinned: true, prompt: 'keep-me', isAutoNamingEligible: true })
    const data = resolveManualAutoRenameProjection(
      { name: 'Summarized Name', isAutoNamingEligible: false },
      'Summarized Name',
      latest
    )
    expect(data).not.toBeNull()
    expect(data!.name).toBe('Summarized Name')
    expect(data!.isAutoNamingEligible).toBe(false)
    expect(data!.pinned).toBe(true)
    expect(data!.prompt).toBe('keep-me')
  })

  it('same-name collision locks Main no-op current-wire behavior: projection is same-value only', () => {
    // Main atomically no-ops on preimage mismatch and returns the current
    // wire unchanged: an intervening manual rename to exactly summaryText
    // already carries name=summaryText and flag=false. Within the existing
    // wire (no new IPC result type) that return matches both checks, so the
    // projection can only re-apply the same name/false values — the manual
    // rename survives unchanged.
    const latest = makeLatest({ name: 'Summarized Name', isAutoNamingEligible: false, pinned: true })
    const data = resolveManualAutoRenameProjection(
      { name: 'Summarized Name', isAutoNamingEligible: false },
      'Summarized Name',
      latest
    )
    expect(data).not.toBeNull()
    expect(data!.name).toBe(latest.name)
    expect(data!.isAutoNamingEligible).toBe(false)
    expect(data!.isAutoNamingEligible).toBe(latest.isAutoNamingEligible)
    expect(data!.pinned).toBe(latest.pinned)
  })

  it('name mismatch (changed preimage) skips projection', () => {
    const latest = makeLatest()
    expect(
      resolveManualAutoRenameProjection(
        { name: 'My Manual Title', isAutoNamingEligible: false },
        'Stale Summary',
        latest
      )
    ).toBeNull()
  })

  it('conditional rejection (returned flag not the requested false) skips projection', () => {
    const latest = makeLatest()
    expect(resolveManualAutoRenameProjection({ name: 'Summarized Name' }, 'Summarized Name', latest)).toBeNull()
    expect(
      resolveManualAutoRenameProjection(
        { name: 'Summarized Name', isAutoNamingEligible: null },
        'Summarized Name',
        latest
      )
    ).toBeNull()
    expect(
      resolveManualAutoRenameProjection(
        { name: 'Summarized Name', isAutoNamingEligible: true },
        'Summarized Name',
        latest
      )
    ).toBeNull()
  })
})
