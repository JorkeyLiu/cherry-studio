import attachmentPreparation, { type AttachmentPreparationStatus } from '@renderer/services/AttachmentPreparation'
import { useMemo, useSyncExternalStore } from 'react'

/**
 * Preparation state of the composer's draft attachments, keyed by draft
 * attachment id.
 *
 * The store lives outside React because preparation outlives a single render
 * (and must not be restarted by one); this hook only turns its notification
 * counter into a re-render and hands back an immutable snapshot.
 */
export function useAttachmentPreparationStatuses(): Map<string, AttachmentPreparationStatus> {
  const version = useSyncExternalStore(
    attachmentPreparation.subscribe,
    attachmentPreparation.getVersion,
    attachmentPreparation.getVersion
  )
  // The version counter is the dependency on purpose: it is the store's change
  // signal, while getStatuses() re-reads the module snapshot it invalidates.
  // eslint-disable-next-line react-hooks/exhaustive-deps -- version re-reads the store snapshot after a notification
  return useMemo(() => attachmentPreparation.getStatuses(), [version])
}
