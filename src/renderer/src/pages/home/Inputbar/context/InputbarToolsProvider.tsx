import attachmentPreparation from '@renderer/services/AttachmentPreparation'
import { useAppSelector } from '@renderer/store'
import { selectDisableImageCompression } from '@renderer/store/settings'
import type { FileMetadata, KnowledgeBase } from '@renderer/types'
import React, { createContext, use, useCallback, useEffect, useMemo, useRef, useState } from 'react'

/**
 * Read-only state interface for Inputbar tools.
 * Components subscribing to this state will re-render on changes.
 */
export interface InputbarToolsState {
  /** Attached files */
  files: FileMetadata[]
  /** Selected knowledge base items */
  selectedKnowledgeBases: KnowledgeBase[]

  /** Whether image files can be added (derived state) */
  couldAddImageFile: boolean
  /** Supported file extensions (derived state) */
  extensions: string[]
}

/**
 * Dispatch interface containing all action functions.
 * These functions have stable references and won't cause re-renders.
 */
export interface InputbarToolsDispatch {
  // State setters (React guarantees stable references for the raw setters).
  setFiles: React.Dispatch<React.SetStateAction<FileMetadata[]>>
  setSelectedKnowledgeBases: React.Dispatch<React.SetStateAction<KnowledgeBase[]>>
  // Monotonic files-draft revision, bumped synchronously in wrapped setFiles
  // below (functional-updater compatible). ABA-safe, mirrors the text draft.
  getFilesRevision: () => number
  // Parent component actions (stable references).
  resizeTextArea: () => void
  addNewTopic: () => void
  // Text manipulation (avoids putting text state in Context)
  onTextChange: (updater: string | ((prev: string) => string)) => void
}

const InputbarToolsStateContext = createContext<InputbarToolsState | undefined>(undefined)
const InputbarToolsDispatchContext = createContext<InputbarToolsDispatch | undefined>(undefined)

/**
 * Get Inputbar Tools state (read-only).
 * Components using this hook will re-render when state changes.
 */
export const useInputbarToolsState = (): InputbarToolsState => {
  const context = use(InputbarToolsStateContext)
  if (!context) {
    throw new Error('useInputbarToolsState must be used within InputbarToolsProvider')
  }
  return context
}

/**
 * Get Inputbar Tools dispatch functions (stable references).
 * Components using this hook won't re-render when state changes.
 */
export const useInputbarToolsDispatch = (): InputbarToolsDispatch => {
  const context = use(InputbarToolsDispatchContext)
  if (!context) {
    throw new Error('useInputbarToolsDispatch must be used within InputbarToolsProvider')
  }
  return context
}

/**
 * Combined type containing both state and dispatch.
 * Used for type inference in tool buttons.
 */
export type InputbarToolsContextValue = InputbarToolsState & InputbarToolsDispatch

/**
 * Get both state and dispatch (convenience hook).
 * Components using this hook will re-render when state changes.
 */
export const useInputbarTools = (): InputbarToolsContextValue => {
  const state = useInputbarToolsState()
  const dispatch = useInputbarToolsDispatch()
  return { ...state, ...dispatch }
}

interface InputbarToolsProviderProps {
  children: React.ReactNode
  initialState?: Partial<{
    files: FileMetadata[]
    selectedKnowledgeBases: KnowledgeBase[]
    couldAddImageFile: boolean
    extensions: string[]
  }>
  actions: {
    resizeTextArea: () => void
    addNewTopic: () => void
    onTextChange: (updater: string | ((prev: string) => string)) => void
  }
}

export const InputbarToolsProvider: React.FC<InputbarToolsProviderProps> = ({ children, initialState, actions }) => {
  // Core state
  // Core state
  const [files, setFilesRaw] = useState<FileMetadata[]>(initialState?.files || [])
  // Synchronous files-draft revision. Bumped on every setFiles call below,
  // independent of render timing; preserved across functional updates.
  const filesRevisionRef = useRef(0)
  const setFiles = useCallback<React.Dispatch<React.SetStateAction<FileMetadata[]>>>((action) => {
    filesRevisionRef.current += 1
    setFilesRaw(action)
  }, [])
  const getFilesRevision = useCallback(() => filesRevisionRef.current, [])

  // Attachment preparation (see AttachmentPreparation) is on by default and
  // opted out by the disable-image-compression setting: while compression is
  // disabled the composer must behave exactly as before, so nothing is
  // uploaded, compressed or scheduled when a file is attached — the send path
  // does the upload itself. Otherwise the draft owns the attachments, so it is
  // also what starts preparation for an attached file and releases a removed
  // one. Doing the diff here keeps every ingress (file dialog, drag-drop,
  // paste) on one path, and the effect means no caller has to know preparation
  // exists.
  const disableImageCompression = useAppSelector(selectDisableImageCompression)
  const preparationEnabled = !disableImageCompression
  const attachedFileIdsRef = useRef<ReadonlySet<string>>(new Set())
  useEffect(() => {
    const currentIds = new Set(files.map((file) => file.id))
    const previousIds = attachedFileIdsRef.current
    attachedFileIdsRef.current = currentIds

    if (preparationEnabled && files.length > 0) {
      // Idempotent by design: an attachment that is already preparing or ready
      // is left untouched, so this one call also covers turning compression back
      // on with a draft that already holds attachments.
      attachmentPreparation.prepare(files)
    }

    const removed = [...previousIds].filter((id) => !currentIds.has(id))
    if (removed.length > 0) {
      void attachmentPreparation.release(removed)
    }
  }, [files, preparationEnabled])

  // Turning compression off (the opt-out switch on) drops what this draft had
  // prepared: from then on the send uploads the original bytes itself, so
  // those prepared copies are unused. The release goes through the same
  // count-aware stored-file delete as an explicit removal, so bytes another
  // message — or a deduplicated attachment — still references are kept.
  useEffect(() => {
    if (!preparationEnabled) {
      void attachmentPreparation.releaseAll()
    }
  }, [preparationEnabled])

  // A composer that goes away takes its draft with it, so the bytes prepared
  // for attachments nobody sent are released instead of being left behind.
  useEffect(() => {
    return () => {
      void attachmentPreparation.releaseAll()
    }
  }, [])
  const [selectedKnowledgeBases, setSelectedKnowledgeBases] = useState<KnowledgeBase[]>(
    initialState?.selectedKnowledgeBases || []
  )

  // Derived state (internal management)
  const [couldAddImageFile, setCouldAddImageFile] = useState(initialState?.couldAddImageFile || false)
  const [extensions, setExtensions] = useState<string[]>(initialState?.extensions || [])

  // Stabilize parent actions (prevent dispatch context updates from parent action reference changes)
  const actionsRef = useRef(actions)
  useEffect(() => {
    actionsRef.current = actions
  }, [actions])

  const stableActions = useMemo(
    () => ({
      resizeTextArea: () => actionsRef.current.resizeTextArea(),
      addNewTopic: () => actionsRef.current.addNewTopic(),
      onTextChange: (updater: string | ((prev: string) => string)) => actionsRef.current.onTextChange(updater)
    }),
    []
  )

  // State Context Value (updates when state changes)
  const stateValue = useMemo<InputbarToolsState>(
    () => ({
      files,
      selectedKnowledgeBases,
      couldAddImageFile,
      extensions
    }),
    [files, selectedKnowledgeBases, couldAddImageFile, extensions]
  )

  // Dispatch Context Value (stable references)
  const dispatchValue = useMemo<InputbarToolsDispatch>(
    () => ({
      // State setters (wrapped setFiles keeps the native Dispatch shape).
      setFiles,
      setSelectedKnowledgeBases,
      getFilesRevision,
      // Stable actions
      ...stableActions
    }),
    [stableActions, setFiles, getFilesRevision]
  )

  // Internal Dispatch (contains setCouldAddImageFile and setExtensions)
  const internalDispatchValue = useMemo(
    () => ({
      setCouldAddImageFile,
      setExtensions
    }),
    []
  )

  return (
    <InputbarToolsStateContext value={stateValue}>
      <InputbarToolsDispatchContext value={dispatchValue}>
        <InputbarToolsInternalDispatchContext value={internalDispatchValue}>
          {children}
        </InputbarToolsInternalDispatchContext>
      </InputbarToolsDispatchContext>
    </InputbarToolsStateContext>
  )
}

/**
 * Internal dispatch interface for Inputbar component only.
 * Used to set derived state (couldAddImageFile, extensions).
 */
interface InputbarToolsInternalDispatch {
  setCouldAddImageFile: React.Dispatch<React.SetStateAction<boolean>>
  setExtensions: React.Dispatch<React.SetStateAction<string[]>>
}

const InputbarToolsInternalDispatchContext = createContext<InputbarToolsInternalDispatch | undefined>(undefined)

/**
 * Internal hook for Inputbar component only.
 * Used to set derived state (couldAddImageFile, extensions).
 */
export const useInputbarToolsInternalDispatch = (): InputbarToolsInternalDispatch => {
  const context = use(InputbarToolsInternalDispatchContext)
  if (!context) {
    throw new Error('useInputbarToolsInternalDispatch must be used within InputbarToolsProvider')
  }
  return context
}
