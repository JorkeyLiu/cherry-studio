import type {
  EditSelectionBoundaryPageRequest,
  EditSelectionWindowRead,
  PendingPreparedEditSelection
} from '@renderer/types/editMode'
import { createContext, use, useCallback, useEffect, useLayoutEffect, useMemo, useState } from 'react'

import { useCreateEditMode } from '../hooks/useEditMode'
import { useAppDispatch, useAppSelector } from '../store'
import { clearSelection, toggleEditMode as toggleEditModeAction } from '../store/editMode'

type EditModeContextType = ReturnType<typeof useCreateEditMode>

const EditModeContext = createContext<EditModeContextType | null>(null)

interface EditModeProviderProps {
  children: React.ReactNode
  topicId: string
  scrollToGroup?: (askId: string) => void
  visibleGroupIds?: Set<string>
  /**
   * Selection-boundary page request owned by the chat viewport: the selection
   * names the browse direction its edge needs, the viewport decides whether one
   * bounded page may start (and settles once that attempt resolved).
   */
  requestBoundaryPage?: EditSelectionBoundaryPageRequest
  /**
   * One bounded Main `around`-window read owned by the chat viewport
   * (FIFO-serialized with ordinary window reads). Selection preparation is
   * caller-local: results are never published as resident, so a selection
   * retained after navigation eviction is re-prepared from these reads.
   */
  readAroundWindow?: EditSelectionWindowRead
}

type EditModeHeavyBridgeProps = Omit<EditModeProviderProps, 'children'> & {
  onValue: (v: EditModeContextType | null) => void
}

function EditModeHeavyBridge({
  topicId,
  scrollToGroup,
  visibleGroupIds,
  requestBoundaryPage,
  readAroundWindow,
  onValue
}: EditModeHeavyBridgeProps) {
  const heavyValue = useCreateEditMode(topicId, scrollToGroup, visibleGroupIds, requestBoundaryPage, readAroundWindow)
  useLayoutEffect(() => {
    onValue(heavyValue)
  }, [heavyValue, onValue])
  useEffect(() => {
    return () => onValue(null)
  }, [onValue])
  return null
}

export function EditModeProvider({
  children,
  topicId,
  scrollToGroup,
  visibleGroupIds,
  requestBoundaryPage,
  readAroundWindow
}: EditModeProviderProps) {
  const isEnabled = useAppSelector((state) => state.editMode.enabled)
  const dispatch = useAppDispatch()
  const toggleEditMode = useCallback((enabled: boolean) => dispatch(toggleEditModeAction(enabled)), [dispatch])

  // S3.5: Clear selection on topic change even while disabled. Heavy hook also clears via its own effect — idempotent.
  useEffect(() => {
    dispatch(clearSelection())
  }, [dispatch, topicId])

  const handleClearSelection = useCallback(() => dispatch(clearSelection()), [dispatch])

  const lightValue = useMemo<EditModeContextType>(
    () => ({
      isEnabled: false,
      selectedGroupIds: [],
      selectedGroups: [],
      groups: [],
      hasClipboard: false,
      canUndo: false,
      canRedo: false,
      isProcessing: false,
      isSelectionMutable: false,
      // Disabled/light: an explicit pending empty proof (never ready), so
      // consumers fail closed exactly as with no prepared result.
      preparedSelection: {
        status: 'pending',
        topicId,
        branchId: null,
        selectedGroupIds: [],
        provenance: null,
        freshness: {
          routeGeneration: 0,
          residentLoadedIds: null,
          residentEntityRefs: {},
          residentBlockRefs: {},
          residentMutableIds: null,
          residentMutableRoute: null,
          residentMutableRouteKnown: false
        }
      } satisfies PendingPreparedEditSelection,
      toggleEditMode,
      handleGroupClick: () => {},
      handleBlockSelect: () => {},
      handleSelectVisibleGroups: () => {},
      handleCopy: () => {},
      handleCut: () => {},
      handleCopyWithChildren: () => {},
      handleCutWithChildren: () => {},
      handlePaste: async () => {},
      handleDelete: async () => {},
      handleDeleteWithChildren: () => {},
      handleMoveFocus: () => {},
      handleExtendSelection: () => {},
      handleClearSelection,
      handleUndo: async () => {},
      handleRedo: async () => {},
      clearSelection: handleClearSelection
    }),
    [toggleEditMode, handleClearSelection, topicId]
  )

  const [heavyValue, setHeavyValue] = useState<EditModeContextType | null>(null)
  const handleHeavyValue = useCallback((v: EditModeContextType | null) => {
    setHeavyValue(v)
  }, [])

  const value = useMemo(() => {
    if (!isEnabled) return lightValue
    if (heavyValue) return heavyValue
    // Transitional one-frame while heavy bridge mounts: preserve isEnabled true with light fields
    return { ...lightValue, isEnabled: true } as EditModeContextType
  }, [isEnabled, heavyValue, lightValue])

  return (
    <EditModeContext value={value}>
      {isEnabled && (
        <EditModeHeavyBridge
          topicId={topicId}
          scrollToGroup={scrollToGroup}
          visibleGroupIds={visibleGroupIds}
          requestBoundaryPage={requestBoundaryPage}
          readAroundWindow={readAroundWindow}
          onValue={handleHeavyValue}
        />
      )}
      {children}
      {isEnabled ? (
        <span data-testid="edit-heavy-active" style={{ display: 'none' }} />
      ) : (
        <span data-testid="edit-heavy-inactive" style={{ display: 'none' }} />
      )}
    </EditModeContext>
  )
}

/**
 * Strict hook — throws if no EditModeProvider is present.
 * Use in components that are always rendered inside the main chat view.
 */
export function useEditMode() {
  const context = use(EditModeContext)
  if (!context) {
    throw new Error('useEditMode must be used within an EditModeProvider')
  }
  return context
}

/**
 * Optional hook — returns null when no EditModeProvider is present.
 * Use in components that may render outside the main chat view
 * (e.g. history previews, search results).
 */
export function useOptionalEditMode() {
  return use(EditModeContext)
}
