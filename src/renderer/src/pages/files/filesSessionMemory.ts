import type { SortField, SortOrder } from '@renderer/services/FileAction'
import type { FileType } from '@renderer/types'

/**
 * In-memory file-browser session state for the current renderer session.
 *
 * The files page is a task dialog: closing it unmounts the page entirely. This
 * module lets a reopen within the same app session restore the browsing
 * context (active tab, search, sort and each tab's scroll offset) without
 * persisting anything to disk, the database or the URL. Selection is
 * deliberately not part of this state.
 */
export type FilesTabKey = FileType | 'all'

export interface FilesSessionSnapshot {
  fileType: FilesTabKey
  search: string
  sortField: SortField
  sortOrder: SortOrder
}

export const DEFAULT_FILES_SESSION: FilesSessionSnapshot = {
  fileType: 'document',
  search: '',
  sortField: 'created_at',
  sortOrder: 'desc'
}

let snapshot: FilesSessionSnapshot | null = null
const scrollTopByTab = new Map<FilesTabKey, number>()

/** Last browsing context, or null when this session never opened the page. */
export const getFilesSessionSnapshot = (): FilesSessionSnapshot | null => snapshot

export const rememberFilesSession = (next: FilesSessionSnapshot): void => {
  snapshot = next
}

/** Stores the latest observed offset of one tab; non-finite values are ignored. */
export const rememberFilesTabScroll = (tab: FilesTabKey, scrollTop: number): void => {
  if (!Number.isFinite(scrollTop)) return
  scrollTopByTab.set(tab, Math.max(0, scrollTop))
}

export const getFilesTabScroll = (tab: FilesTabKey): number => scrollTopByTab.get(tab) ?? 0

/** Test isolation hook: clears the single owner's in-memory state. */
export const resetFilesSessionMemory = (): void => {
  snapshot = null
  scrollTopByTab.clear()
}
