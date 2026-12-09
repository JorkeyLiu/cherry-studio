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
  it('projects name + true eligibility on authoritative success', () => {
    const latest = makeLatest({ pinned: true, prompt: 'keep-me', isAutoNamingEligible: false })
    const data = resolveManualAutoRenameProjection(
      { name: 'Summarized Name', isAutoNamingEligible: true },
      'Summarized Name',
      latest
    )
    expect(data).not.toBeNull()
    expect(data!.name).toBe('Summarized Name')
    expect(data!.isAutoNamingEligible).toBe(true)
    expect(data!.pinned).toBe(true)
    expect(data!.prompt).toBe('keep-me')
  })

  it('same-name collision (intervening manual rename to exactly summaryText) keeps protected state: skips projection', () => {
    // Main atomically no-ops on preimage mismatch and returns the current wire
    // unchanged: name coincidentally equals summaryText but the authoritative
    // eligibility is still false. Caller must skip so Redux keeps it false.
    const latest = makeLatest({ name: 'Summarized Name', isAutoNamingEligible: false })
    const data = resolveManualAutoRenameProjection(
      { name: 'Summarized Name', isAutoNamingEligible: false },
      'Summarized Name',
      latest
    )
    expect(data).toBeNull()
    expect(latest.isAutoNamingEligible).toBe(false)
  })

  it('name mismatch (changed preimage) skips projection', () => {
    const latest = makeLatest()
    expect(
      resolveManualAutoRenameProjection(
        { name: 'My Manual Title', isAutoNamingEligible: true },
        'Stale Summary',
        latest
      )
    ).toBeNull()
  })

  it('missing returned flag (not authoritative true) skips projection', () => {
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
        { name: 'Summarized Name', isAutoNamingEligible: false },
        'Summarized Name',
        latest
      )
    ).toBeNull()
  })
})
