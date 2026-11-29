/**
 * AssistantExecutionState immutable snapshot sharing.
 *
 * Blocks held by the execution state are deeply frozen and shared by
 * reference across snapshots: only the lightweight `message`/roster is deep
 * copied per notify. These tests pin the sharing contract — stable block
 * identity across snapshots, old-snapshot immunity to later patches,
 * frozen-write rejection without internal pollution, message isolation, and
 * appendReference integrity on frozen blocks.
 */
import { AssistantExecutionState } from '@renderer/services/messageStreaming/executionState'
import type { Message, MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { describe, expect, it } from 'vitest'

const TOPIC = 't-snap'
const MSG = 'm-snap'

function mkMessage(blockIds: string[] = ['b1']): Message {
  return {
    id: MSG,
    topicId: TOPIC,
    role: 'assistant',
    blocks: [...blockIds],
    status: 'processing'
  } as unknown as Message
}

function mkBlock(id: string, content: string): MessageBlock {
  return {
    id,
    messageId: MSG,
    type: MessageBlockType.MAIN_TEXT,
    status: MessageBlockStatus.STREAMING,
    content,
    citationReferences: [{ citationBlockId: 'cite-1', citationBlockSource: 'websearch' }],
    metadata: { nested: { flag: true } },
    createdAt: new Date().toISOString()
  } as unknown as MessageBlock
}

describe('AssistantExecutionState immutable snapshots', () => {
  it('shares stable block references across snapshots while isolating message/roster', () => {
    const exec = new AssistantExecutionState(mkMessage(['b1']), [mkBlock('b1', 'one')])
    const first = exec.snapshot()
    const second = exec.snapshot()

    // Same frozen block object across snapshots — no per-notify deep copy.
    expect(second.blocks).toHaveLength(1)
    expect(second.blocks[0]).toBe(first.blocks[0])
    expect(second.blocks[0]).toBe(exec.getBlock('b1'))
    // New arrays / deep-copied message per snapshot.
    expect(second.blocks).not.toBe(first.blocks)
    expect(second.orderedIds).not.toBe(first.orderedIds)
    expect(second.orderedIds).toEqual(['b1'])
    expect(second.message).not.toBe(first.message)
    expect(second.message).toEqual(first.message)
    expect(second.message.blocks).not.toBe(exec.getMessage().blocks)
  })

  it('later patches do not move previously captured snapshots', () => {
    const exec = new AssistantExecutionState(mkMessage(['b1']), [mkBlock('b1', 'one')])
    const before = exec.snapshot()

    exec.applyBlockPatch('b1', { content: 'two' } as Partial<MessageBlock>)
    exec.upsertBlock(mkBlock('b2', 'fresh'))
    exec.appendBlockReference('b2')

    expect((before.blocks[0] as { content?: unknown }).content).toBe('one')
    expect(before.orderedIds).toEqual(['b1'])
    expect(before.message.blocks).toEqual(['b1'])

    const after = exec.snapshot()
    expect((after.blocks.find((b) => b.id === 'b1') as { content?: unknown })?.content).toBe('two')
    // Patched block is a new frozen object; untouched snapshots keep the old one.
    expect(after.blocks.find((b) => b.id === 'b1')).not.toBe(before.blocks[0])
    expect(after.orderedIds).toEqual(['b1', 'b2'])
  })

  it('rejects top-level and nested writes on snapshot/internal blocks without polluting state', () => {
    const exec = new AssistantExecutionState(mkMessage(['b1']), [mkBlock('b1', 'one')])
    const snap = exec.snapshot()
    const snapBlock = snap.blocks[0] as unknown as Record<string, unknown>
    const internal = exec.getBlock('b1') as unknown as Record<string, unknown>

    expect(Object.isFrozen(snapBlock)).toBe(true)
    expect(() => {
      snapBlock.content = 'mutated'
    }).toThrow()
    expect(() => {
      ;(snapBlock.metadata as Record<string, unknown>).nested = { flag: false }
    }).toThrow()
    expect(() => {
      internal.content = 'mutated'
    }).toThrow()

    // Internal fact unpolluted: reads still see the original value.
    expect((exec.getBlock('b1') as { content?: unknown }).content).toBe('one')
    expect((exec.snapshot().blocks[0] as { content?: unknown }).content).toBe('one')
  })

  it('keeps snapshot message isolated from live state', () => {
    const exec = new AssistantExecutionState(mkMessage(['b1']), [mkBlock('b1', 'one')])
    const snap = exec.snapshot()

    snap.message.blocks.push('rogue')
    ;(snap.message as unknown as Record<string, unknown>).status = 'success'

    expect(exec.getMessage().blocks).toEqual(['b1'])
    expect(exec.getBlockIds()).toEqual(['b1'])
    expect(exec.getMissingBlockIds()).toEqual([])
  })

  it('appendBlockReference keeps frozen blocks intact and ordered', () => {
    const exec = new AssistantExecutionState(mkMessage([]), [])
    exec.upsertBlock(mkBlock('b1', 'one'))
    exec.appendBlockReference('b1')
    exec.appendBlockReference('b1')

    expect(exec.getBlockIds()).toEqual(['b1'])
    const ordered = exec.getOrderedBlocks()
    expect(ordered).toHaveLength(1)
    expect(ordered[0]).toBe(exec.getBlock('b1'))
    expect(Object.isFrozen(ordered[0])).toBe(true)
    expect((ordered[0] as { content?: unknown }).content).toBe('one')
  })

  it('copy-on-write: patching one block keeps the other snapshot reference stable', () => {
    const exec = new AssistantExecutionState(mkMessage(['b1', 'b2']), [mkBlock('b1', 'one'), mkBlock('b2', 'two')])
    const before = exec.snapshot()

    exec.applyBlockPatch('b1', { content: 'one-patched' } as Partial<MessageBlock>)
    const after = exec.snapshot()

    expect(after.blocks.find((b) => b.id === 'b2')).toBe(before.blocks.find((b) => b.id === 'b2'))
    expect(after.blocks.find((b) => b.id === 'b1')).not.toBe(before.blocks.find((b) => b.id === 'b1'))
  })

  it('rejects roster-array push on snapshot blocks without affecting internal order', () => {
    const exec = new AssistantExecutionState(mkMessage(['b1']), [mkBlock('b1', 'one')])
    const snap = exec.snapshot()
    expect(Object.isFrozen(snap.blocks)).toBe(true)
    expect(() => {
      ;(snap.blocks as unknown as MessageBlock[]).push(mkBlock('rogue', 'x'))
    }).toThrow()
    expect(exec.getBlockIds()).toEqual(['b1'])
    expect(exec.getOrderedBlocks()).toHaveLength(1)
  })
})
