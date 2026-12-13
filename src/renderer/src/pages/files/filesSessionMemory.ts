import type { SortField, SortOrder } from '@renderer/services/FileAction'
import type { FileType } from '@renderer/types'

/**
 * In-memory file-browser session state for the current renderer session.
 *
 * The files page is a task dialog: closing it unmounts the page entirely. This
 * module lets a reopen within the same app session restore the browsing
 * context (active tab, view mode, search, sort and each tab/view scroll
 * offset) without persisting anything to disk, the database or the URL.
 * Selection is deliberately not part of this state.
 */
export type FilesTabKey = FileType | 'all'
export type FilesViewMode = 'list' | 'grid'

export interface FilesSessionSnapshot {
  fileType: FilesTabKey
  viewMode: FilesViewMode
  search: string
  sortField: SortField
  sortOrder: SortOrder
}

export const DEFAULT_FILES_SESSION: FilesSessionSnapshot = {
  fileType: 'document',
  viewMode: 'list',
  search: '',
  sortField: 'created_at',
  sortOrder: 'desc'
}

let snapshot: FilesSessionSnapshot | null = null
const scrollTopByTabAndView = new Map<string, number>()

const scrollKey = (tab: FilesTabKey, viewMode: FilesViewMode): string => `${tab}|${viewMode}`

/** Last browsing context, or null when this session never opened the page. */
export const getFilesSessionSnapshot = (): FilesSessionSnapshot | null => snapshot

export const rememberFilesSession = (next: FilesSessionSnapshot): void => {
  snapshot = next
}

/**
 * Stores the latest observed offset of one tab in one view mode;
 * non-finite values are ignored. List and grid keep separate offsets even for
 * the same tab.
 */
export const rememberFilesTabScroll = (tab: FilesTabKey, viewMode: FilesViewMode, scrollTop: number): void => {
  if (!Number.isFinite(scrollTop)) return
  scrollTopByTabAndView.set(scrollKey(tab, viewMode), Math.max(0, scrollTop))
}

export const getFilesTabScroll = (tab: FilesTabKey, viewMode: FilesViewMode): number =>
  scrollTopByTabAndView.get(scrollKey(tab, viewMode)) ?? 0

/** Test isolation hook: clears the single owner's in-memory state. */
export const resetFilesSessionMemory = (): void => {
  snapshot = null
  scrollTopByTabAndView.clear()
}
