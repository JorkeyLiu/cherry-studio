import { IpcChannel } from '@shared/IpcChannel'

export type BackupProgressSource = 'popup' | 'local'

export type BackupProgressStage = 'preparing' | 'copying_database' | 'copying_files' | 'compressing' | 'completed'

export interface BackupProgressData {
  stage: BackupProgressStage
  progress: number
  total: number
}

export interface BackupProgressSnapshot {
  /** A manual backup is currently running, wherever its modal is. */
  running: boolean
  /** Which manual backup entry point owns the run; kept after the run ends so a view can attribute its outcome. */
  source: BackupProgressSource | null
  /** Latest progress payload from the main process. */
  data: BackupProgressData | null
  /** Last failure message, cleared when a new run starts. */
  error: string | null
}

const initialSnapshot: BackupProgressSnapshot = {
  running: false,
  source: null,
  data: null,
  error: null
}

let snapshot = initialSnapshot
const listeners = new Set<() => void>()
let removeProgressListener: (() => void) | null = null

const emit = () => {
  for (const listener of listeners) listener()
}

const setSnapshot = (next: BackupProgressSnapshot) => {
  snapshot = next
  emit()
}

const detachProgressListener = () => {
  removeProgressListener?.()
  removeProgressListener = null
}

/**
 * Process-wide progress for manual backups.
 *
 * The progress modal is only a view: dismissing it must never end the backup,
 * so the run's state lives here instead of in modal-local state. Both the
 * modal and the settings status row subscribe to this store, which is what
 * makes a dismissed run reopenable and prevents a second run from starting.
 */
export const backupProgressStore = {
  getSnapshot: (): BackupProgressSnapshot => snapshot,

  subscribe: (listener: () => void): (() => void) => {
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  },

  /**
   * Claim the single manual-backup slot. Returns false when a backup is
   * already running, so a dismissed-then-reopened modal cannot start twice.
   */
  start: (source: BackupProgressSource): boolean => {
    if (snapshot.running) return false

    detachProgressListener()
    setSnapshot({ running: true, source, data: null, error: null })

    const ipcRenderer = typeof window !== 'undefined' && 'electron' in window ? window.electron.ipcRenderer : undefined
    removeProgressListener =
      ipcRenderer?.on(IpcChannel.BackupProgress, (_event, data: BackupProgressData) => {
        if (!snapshot.running) return
        setSnapshot({ ...snapshot, data })
      }) ?? null

    return true
  },

  update: (data: BackupProgressData) => {
    if (!snapshot.running) return
    setSnapshot({ ...snapshot, data })
  },

  finish: (error: string | null = null) => {
    detachProgressListener()

    if (!snapshot.running) {
      if (error) setSnapshot({ ...snapshot, error })
      return
    }

    const data = error
      ? snapshot.data
      : snapshot.data
        ? { ...snapshot.data, stage: 'completed' as const, progress: 100 }
        : null

    // Keep `source` so the owning view can attribute this run's outcome.
    setSnapshot({ running: false, source: snapshot.source, data, error })
  },

  reset: () => {
    detachProgressListener()
    setSnapshot(initialSnapshot)
  }
}
