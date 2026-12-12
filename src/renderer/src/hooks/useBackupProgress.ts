import { backupProgressStore } from '@renderer/services/BackupProgressStore'
import { useSyncExternalStore } from 'react'

export const useBackupProgress = () =>
  useSyncExternalStore(backupProgressStore.subscribe, backupProgressStore.getSnapshot, backupProgressStore.getSnapshot)
