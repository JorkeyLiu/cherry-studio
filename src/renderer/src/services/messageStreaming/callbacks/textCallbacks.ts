import { loggerService } from '@logger'
import { WEB_SEARCH_SOURCE } from '@renderer/types'
import type { ProviderMetadata } from '@renderer/types/chunk'
import type { CitationMessageBlock, MainTextMessageBlock, MessageBlock } from '@renderer/types/newMessage'
import { MessageBlockStatus, MessageBlockType } from '@renderer/types/newMessage'
import { createMainTextBlock } from '@renderer/utils/messageUtils/create'

import type { BlockManager } from '../BlockManager'

const logger = loggerService.withContext('TextCallbacks')
type CitationRefs = NonNullable<MainTextMessageBlock['citationReferences']>

const EMPTY_CITATION_REFERENCES: CitationRefs = []
Object.freeze(EMPTY_CITATION_REFERENCES)

import type { AssistantExecutionState } from '../executionState'

interface TextCallbacksDependencies {
  blockManager: BlockManager
  getState: any
  assistantMsgId: string
  executionState: AssistantExecutionState
  getCitationBlockId: () => string | null
  getCitationBlockIdFromTool: () => string | null
}

export const createTextCallbacks = (deps: TextCallbacksDependencies) => {
  const { blockManager, getState, assistantMsgId, getCitationBlockId, getCitationBlockIdFromTool } = deps
  const executionState = deps.executionState

  // One citation pair is the common streaming shape. Reuse the exact array
  // for identical 0/1-reference patches so downstream postProcess sees a
  // stable prop between deltas; a changed id/source still creates a fresh one.
  let cachedCitationKey: string | null = null
  let cachedCitationRefs: CitationRefs | null = null
  const citationRefsFor = (blockId: string | null, source: unknown): CitationRefs => {
    if (!blockId) {
      return EMPTY_CITATION_REFERENCES
    }
    const key = `${blockId}\u0000${String(source)}`
    if (cachedCitationKey === key && cachedCitationRefs) {
      return cachedCitationRefs
    }
    const refs: CitationRefs = [
      { citationBlockId: blockId, citationBlockSource: source as CitationRefs[number]['citationBlockSource'] }
    ]
    Object.freeze(refs)
    cachedCitationKey = key
    cachedCitationRefs = refs
    return refs
  }

  // 内部维护的状态
  let mainTextBlockId: string | null = null
  // Track thoughtSignature for Gemini thought signature persistence
  let currentThoughtSignature: string | undefined

  return {
    getCurrentMainTextBlockId: () => mainTextBlockId,
    onTextStart: async () => {
      if (blockManager.hasInitialPlaceholder) {
        const changes = {
          type: MessageBlockType.MAIN_TEXT,
          content: '',
          status: MessageBlockStatus.STREAMING
        }
        mainTextBlockId = blockManager.initialPlaceholderBlockId!
        blockManager.smartBlockUpdate(mainTextBlockId, changes, MessageBlockType.MAIN_TEXT, true)
      } else if (!mainTextBlockId) {
        const newBlock = createMainTextBlock(assistantMsgId, '', {
          status: MessageBlockStatus.STREAMING
        })
        mainTextBlockId = newBlock.id
        await blockManager.handleBlockTransition(newBlock, MessageBlockType.MAIN_TEXT)
      }
    },

    onTextChunk: async (text: string, providerMetadata?: ProviderMetadata) => {
      const citationBlockId = getCitationBlockId() || getCitationBlockIdFromTool()
      // Local-first: detached executions hold the citation block only locally.
      const localCitation = citationBlockId ? executionState.getBlock(citationBlockId) : undefined
      const reduxCitation = citationBlockId
        ? (getState().messageBlocks.entities[citationBlockId] as CitationMessageBlock | undefined)
        : undefined
      const citationBlockSource =
        (localCitation as CitationMessageBlock | undefined)?.response?.source ??
        reduxCitation?.response?.source ??
        WEB_SEARCH_SOURCE.WEBSEARCH
      if (text) {
        const blockChanges: Partial<MessageBlock> = {
          content: text,
          status: MessageBlockStatus.STREAMING,
          citationReferences: citationRefsFor(citationBlockId, citationBlockSource)
        }
        blockManager.smartBlockUpdate(mainTextBlockId!, blockChanges, MessageBlockType.MAIN_TEXT)
      }
      // Collect thoughtSignature from providerMetadata for Gemini
      if (providerMetadata?.google?.thoughtSignature) {
        currentThoughtSignature = providerMetadata.google.thoughtSignature
      }
    },

    onTextComplete: async (finalText: string, providerMetadata?: ProviderMetadata) => {
      if (mainTextBlockId) {
        // Use thoughtSignature from providerMetadata if available, otherwise use collected one
        const thoughtSignature = providerMetadata?.google?.thoughtSignature || currentThoughtSignature
        const changes: Partial<MessageBlock> = {
          content: finalText,
          status: MessageBlockStatus.SUCCESS,
          // Store thoughtSignature in metadata for persistence
          metadata: thoughtSignature ? { thoughtSignature } : undefined
        }
        blockManager.smartBlockUpdate(mainTextBlockId, changes, MessageBlockType.MAIN_TEXT, true)
        // Clear thoughtSignature after block is complete
        currentThoughtSignature = undefined
        mainTextBlockId = null
      } else {
        logger.warn(
          `[onTextComplete] Received text.complete but last block was not MAIN_TEXT (was ${blockManager.lastBlockType}) or lastBlockId is null.`
        )
      }
    }
  }
}
