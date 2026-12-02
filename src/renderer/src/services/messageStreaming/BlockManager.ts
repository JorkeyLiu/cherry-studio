import { loggerService } from '@logger'
import type { AppDispatch, RootState } from '@renderer/store'
import { withClosureTopics } from '@renderer/store/closureOwnership'
import { updateOneBlock, upsertOneBlock } from '@renderer/store/messageBlock'
import { newMessagesActions } from '@renderer/store/newMessage'
import type { MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockType } from '@renderer/types/newMessage'
import { isTrustedContentMirrorPatch } from '@shared/chatDb/contentMirror'

import type { AssistantExecutionState } from './executionState'
import type { WriteBarrier } from './writeBarrier'

const logger = loggerService.withContext('BlockManager')

/**
 * Legacy/test save mocks may return nothing instead of a promise. Treat only
 * genuine thenables as trackable persistence — anything else means there is
 * no in-flight write to drain.
 */
function isThenable(value: unknown): value is Promise<void> {
  return (
    value !== null &&
    (typeof value === 'object' || typeof value === 'function') &&
    typeof (value as { then?: unknown }).then === 'function'
  )
}

interface ActiveBlockInfo {
  id: string
  type: MessageBlockType
}

interface BlockManagerDependencies {
  dispatch: AppDispatch
  getState: () => RootState
  saveUpdatedBlockToDB: (
    blockId: string | null,
    messageId: string,
    topicId: string,
    localBlock: MessageBlock
  ) => Promise<void>
  saveUpdatesToDB: (
    messageId: string,
    topicId: string,
    messageUpdates: Partial<any>,
    blocksToUpdate: MessageBlock[]
  ) => Promise<void>
  assistantMsgId: string
  topicId: string
  /** Execution write barrier for F2 finalization quiescence (optional). */
  barrier?: WriteBarrier
  /**
   * Request-local execution state. Every generation owns one instance and the
   * caller passes it in; Redux is only an optional mirror, never a fallback.
   */
  executionState: AssistantExecutionState
  // 节流器管理从外部传入
  /**
   * Third argument is the trusted content-mirror election for this delta: the
   * caller knows the block type, so only it may claim an exempt (no-effects)
   * write. Omitted/false keeps the ordinary persisting path (which publishes
   * its Main effects).
   */
  throttledBlockUpdate: (id: string, blockUpdate: any, mirrorEligible?: boolean) => void
  /**
   * Flush (never drop) every pending throttled trailing write, preserving
   * the last state of each block. Always wired to the execution scheduler's
   * `flushAll`: the scheduler — not the caller — owns the pending scope, so
   * no block set is tracked or passed here.
   */
  flushAllThrottledUpdates: () => void
  cancelThrottledBlockUpdate: (id: string) => void
  /**
   * Queue an authoritative direct save on the block's scheduler write chain.
   * The callback is invoked only after older scheduler writes for that block
   * settle; later throttled updates queue behind it. Optional for legacy
   * callers/tests without a live scheduler.
   */
  enqueueImmediateBlockWrite?: (id: string, write: () => Promise<unknown> | unknown) => Promise<void>
  /**
   * Notify the execution-owned UI overlay that the local execution fact
   * advanced. The overlay piggybacks this call on the existing streaming
   * cadence (throttle/RAF mirror + immediate/transition writes) — it owns no
   * timer and recomputes nothing itself. Optional: executions without a UI
   * consumer omit it.
   */
  notifyExecutionDelta?: () => void
  /**
   * Run pending Redux-mirror callbacks inline without touching DB writes.
   * Wired to the execution scheduler drain; called by terminal paths after
   * quiescence so the final projection publishes complete text.
   */
  drainMirrors: () => void
}

export class BlockManager {
  private deps: BlockManagerDependencies
  private readonly exec: AssistantExecutionState
  /** Execution-scoped pending writes live in the scheduler; this manager keeps no block set. */
  /**
   * Terminal settlement for this execution. The first terminal callback
   * (onComplete/onError) to run claims the slot; later terminals are
   * no-ops so success is never overwritten by a trailing error (or the
   * reverse) and the final publish happens exactly once.
   */
  private terminalClaimed = false
  /** Guarded terminal settlement: resolves when settled, never rejects. */
  private terminalDone: Promise<void> | null = null

  // 简化后的状态管理
  private _activeBlockInfo: ActiveBlockInfo | null = null
  private _lastBlockType: MessageBlockType | null = null // 保留用于错误处理

  constructor(dependencies: BlockManagerDependencies) {
    this.deps = dependencies
    this.exec = dependencies.executionState
  }

  /** Request-local execution fact for this generation (never the Redux mirror). */
  get executionState(): AssistantExecutionState {
    return this.exec
  }

  /** Live loaded check: the message may be evicted mid-generation, so never cache. */
  private isLoaded(): boolean {
    try {
      return !!this.deps.getState()?.messages?.entities?.[this.deps.assistantMsgId]
    } catch {
      return false
    }
  }

  /** Runtime mirror gate for throttled trailing writes (DB always runs). */
  liveLoaded = (): boolean => this.isLoaded()

  /**
   * Track an execution persistence promise on the barrier when present.
   *
   * Legacy/test save mocks may return nothing instead of a promise (the
   * pre-F2 call sites were plain `void` fire-and-forget). Only thenables are
   * tracked — there is nothing to drain otherwise, and calling `.catch` on
   * a non-promise would synchronously abort the streaming callback chain.
   */
  private trackSave(promise: Promise<void> | void): void {
    if (!isThenable(promise)) {
      return
    }
    if (this.deps.barrier) {
      this.deps.barrier.track(promise)
    }
    void promise.catch(() => {
      // Save helpers log internally; the barrier observes settlement only.
    })
  }

  /** Flush every pending trailing write (scheduler owns the pending scope). */
  private flushAll(): void {
    try {
      this.deps.flushAllThrottledUpdates()
    } catch (error) {
      logger.warn('[flushAll] Failed to flush throttled updates:', error as Error)
    }
  }

  // Getters
  get activeBlockInfo() {
    return this._activeBlockInfo
  }

  get lastBlockType() {
    return this._lastBlockType
  }

  get hasInitialPlaceholder() {
    return this._activeBlockInfo?.type === MessageBlockType.UNKNOWN
  }

  get initialPlaceholderBlockId() {
    return this.hasInitialPlaceholder ? this._activeBlockInfo?.id || null : null
  }

  // Setters
  set lastBlockType(value: MessageBlockType | null) {
    this._lastBlockType = value
  }

  set activeBlockInfo(value: ActiveBlockInfo | null) {
    this._activeBlockInfo = value
  }

  /**
   * 智能更新策略：根据块类型连续性自动判断使用节流还是立即更新
   *
   * F2: completion/type-change paths flush (never cancel-drop) the pending
   * throttled trailing write so the last streaming state always persists;
   * every produced DB write is tracked on the execution barrier when present.
   */
  smartBlockUpdate(
    blockId: string,
    changes: Partial<MessageBlock>,
    blockType: MessageBlockType,
    isComplete: boolean = false
  ) {
    // Local-first: the execution state is updated before any Redux mirror.
    const existing = this.exec.getBlock(blockId)
    let localAfter: Readonly<MessageBlock>
    if (existing) {
      localAfter = this.exec.applyBlockPatch(blockId, changes) ?? existing
    } else {
      const stub = { id: blockId, messageId: this.deps.assistantMsgId, type: blockType, ...changes } as MessageBlock
      this.exec.upsertBlock(stub)
      localAfter = this.exec.getBlock(blockId) ?? stub
    }
    const isBlockTypeChanged = this._lastBlockType !== null && this._lastBlockType !== blockType
    // Safely narrow existing MessageBlock and incoming changes to THINKING/content-bearing shapes before reading content
    const isExistingThinkingEmpty = (() => {
      if (!existing || existing.type !== MessageBlockType.THINKING) return false
      const thinkingBlock = existing
      const existingContent = thinkingBlock.content
      return existingContent == null || (typeof existingContent === 'string' && existingContent.trim() === '')
    })()
    // Only a potential first thinking chunk needs an incoming trim check;
    // other streaming deltas never pay a full-string scan here.
    const incomingContent = 'content' in changes && typeof changes.content === 'string' ? changes.content : undefined
    const isFirstThinkingChunk =
      blockType === MessageBlockType.THINKING &&
      isExistingThinkingEmpty &&
      incomingContent !== undefined &&
      this._lastBlockType === blockType &&
      !isBlockTypeChanged &&
      !isComplete &&
      incomingContent.trim() !== ''
    if (isBlockTypeChanged || isComplete || isFirstThinkingChunk) {
      // 如果块类型改变，则排空待写的节流更新（保留最后状态，由scheduler统一pending范围）
      if (isBlockTypeChanged && this._activeBlockInfo) {
        this.flushAll()
      }
      // 如果当前块完成，则排空当前块的节流更新（保留最后状态）
      if (isComplete) {
        this.flushAll()
        this._activeBlockInfo = null // 块完成时清空activeBlockInfo
      } else {
        this._activeBlockInfo = { id: blockId, type: blockType } // 更新活跃块信息
      }
      if (this.isLoaded()) {
        this.deps.dispatch(withClosureTopics(updateOneBlock({ id: blockId, changes }), this.deps.topicId))
        this.deps.notifyExecutionDelta?.()
      }
      // Serialization boundary: the DB layer structured-clones the payload
      // and never mutates it, so the frozen internal ref crosses unchanged.
      // Read the execution fact at write time: a first-thinking/complete patch
      // can be followed by more deltas before a slow older slot settles, and
      // those newer deltas must not be replaced by the captured snapshot.
      const writeImmediate = (): Promise<void> => {
        const current = this.exec.getBlock(blockId) ?? localAfter
        return this.deps.saveUpdatedBlockToDB(
          blockId,
          this.deps.assistantMsgId,
          this.deps.topicId,
          current as MessageBlock
        )
      }
      if (this.deps.enqueueImmediateBlockWrite) {
        // Same per-block chain: older in-flight/queued writes settle first,
        // this authoritative patch runs next, later deltas queue behind it.
        // No cross-channel IPC FIFO assumption.
        this.trackSave(this.deps.enqueueImmediateBlockWrite(blockId, writeImmediate))
      } else {
        // Legacy callers without a scheduler: flush already preserved any
        // trailing state, so write directly without cancelling it.
        this.trackSave(writeImmediate())
      }
      this._lastBlockType = blockType
    } else {
      this._activeBlockInfo = { id: blockId, type: blockType } // 更新活跃块信息
      // Trust boundary: only a delta this call site can prove is a
      // content-only, non-terminal patch of a mirror-eligible content block
      // may ride the exempt (effect-free) path. Tool/citation/image/file
      // argument or attachment streaming, terminal statuses and unknown block
      // types stay ordinary writes that persist and publish their effects.
      const mirrorEligible = isTrustedContentMirrorPatch(blockType, changes)
      this.deps.throttledBlockUpdate(blockId, changes, mirrorEligible)
      // Throttled streaming chunks also advance the local execution fact
      // immediately; the throttler only mirrors to Redux/DB on its cadence.
      void localAfter
    }
  }

  /**
   * 处理块转换
   */
  async handleBlockTransition(newBlock: MessageBlock, newBlockType: MessageBlockType) {
    logger.debug('handleBlockTransition', { newBlock, newBlockType })
    this._lastBlockType = newBlockType
    this._activeBlockInfo = { id: newBlock.id, type: newBlockType } // 设置新的活跃块信息

    // Local-first: execution fact owns the ordered reference.
    this.exec.upsertBlock(newBlock)
    this.exec.appendBlockReference(newBlock.id)
    // Dispatch/DB handoff: Redux (`upsertOneBlock`) and the DB layer only
    // store/serialize the payload without mutating it, so the frozen internal
    // ref crosses here unchanged.
    const localBlock = (this.exec.getBlock(newBlock.id) ?? newBlock) as MessageBlock
    const orderedIds = this.exec.getBlockIds()

    // Redux is an optional live mirror: only when the message is still loaded.
    // Never inject a window-outside/detached message or orphan blocks.
    if (this.isLoaded()) {
      this.deps.dispatch(
        newMessagesActions.updateMessage({
          topicId: this.deps.topicId,
          messageId: this.deps.assistantMsgId,
          updates: { blockInstruction: { id: newBlock.id } }
        })
      )
      this.deps.dispatch(withClosureTopics(upsertOneBlock(localBlock), this.deps.topicId))
      this.deps.dispatch(
        newMessagesActions.upsertBlockReference({
          messageId: this.deps.assistantMsgId,
          blockId: newBlock.id,
          status: newBlock.status,
          blockType: newBlock.type
        })
      )
      this.deps.notifyExecutionDelta?.()
    }

    // DB streaming writes use the local execution fact, never the Redux entity.
    const save = this.deps.saveUpdatesToDB(this.deps.assistantMsgId, this.deps.topicId, { blocks: orderedIds }, [
      localBlock
    ])
    if (this.deps.barrier && isThenable(save)) {
      await this.deps.barrier.track(save)
    } else {
      await save
    }
  }

  /**
   * F2 finalization quiescence: flush every pending throttled trailing write
   * (the scheduler owns the pending scope — no caller-owned set is
   * iterated here), then resolve after all tracked DB writes settle.
   * Never rejects. Scoped to this execution's scheduler — no global
   * wait, no cross-message blocking.
   */
  async quiesceWrites(): Promise<void> {
    this.flushAll()
    if (this.deps.barrier) {
      await this.deps.barrier.quiesce()
    }
  }
  /**
   * Synchronously claim the execution terminal slot. Returns false when a
   * terminal already claimed it, in which case the caller must skip its
   * terminal body (no second publish, no second persist).
   */
  tryStartTerminal(): boolean {
    if (this.terminalClaimed) {
      return false
    }
    this.terminalClaimed = true
    return true
  }
  /**
   * Register the claimed terminal promise. First registration wins; later
   * ones are ignored. Attaches observed handlers synchronously so a
   * dispatcher-dropped terminal never surfaces as an unhandled rejection,
   * and stores a guarded copy that resolves when settled but never rejects
   * (terminal failures are logged here; the original promise still carries
   * its own outcome to its direct caller per the existing contract).
   */
  trackTerminal(promise: Promise<void> | void): void {
    if (!this.terminalClaimed || this.terminalDone) {
      return
    }
    if (!isThenable(promise)) {
      this.terminalDone = Promise.resolve()
      return
    }
    this.terminalDone = promise.then(
      () => {},
      (error: unknown) => {
        logger.error('[terminal] Terminal processing rejected:', error as Error)
      }
    )
  }
  /**
   * Resolve after the registered terminal settles. Never rejects; a
   * terminal that never fired resolves immediately. Owners await this before
   * disposing scheduler ownership so no pending terminal write is lost.
   */
  async awaitTerminal(): Promise<void> {
    const done = this.terminalDone
    if (!done) {
      return
    }
    await done
  }
  /**
   * Run pending Redux-mirror callbacks inline (DB writes untouched). Called
   * by terminal paths after quiescence so the final projection publishes
   * complete text even when a frame was withheld and the owner is about to
   * dispose (which cancels RAF).
   */
  drainMirrors(): void {
    try {
      this.deps.drainMirrors()
    } catch (error) {
      logger.warn('[drainMirrors] Failed to drain pending mirrors:', error as Error)
    }
  }
}
