import { loggerService } from '@logger'
import type { FileMetadata } from '@renderer/types'

import FileManager from './FileManager'

const logger = loggerService.withContext('AttachmentPreparation')

/**
 * Preparation state of one composer attachment.
 *
 * - `preparing` — the attachment has entered the draft and the existing upload
 *   boundary is running for it (storage copy plus, for a static PNG/JPEG/BMP
 *   source, the WebP re-encode);
 * - `ready` — the upload boundary returned the stored metadata, so a send can
 *   use it without doing that work inline;
 * - `failed` — the upload boundary rejected it. The attachment is never part of
 *   a sent message, so it keeps its source bytes and stays in the composer.
 */
export type AttachmentPreparationStatus = 'preparing' | 'ready' | 'failed'

/**
 * One attachment's preparation state, as the composer reads it.
 *
 * `status` is the state itself; `preparedSize` is the stored byte count of a
 * `ready` attachment (the upload boundary's result, after any WebP re-encode).
 * It is absent unless `ready`, so a draft preview keeps showing the source size
 * while preparing, after a failure, and when preparation never ran.
 */
export interface AttachmentPreparationState {
  status: AttachmentPreparationStatus
  preparedSize?: number
}

interface PreparationEntry {
  status: AttachmentPreparationStatus
  /**
   * Settles when the attempt finishes. Never rejects: an upload failure is
   * recorded as `failed` instead, so awaiting preparation cannot throw.
   */
  promise: Promise<void>
  /** Stored metadata of a successful attempt. Absent unless `ready`. */
  prepared?: FileMetadata
  /** Why the attempt failed. Absent unless `failed`. */
  error?: unknown
}

export interface AttachmentPreparationDeps {
  /** The existing upload boundary: copies to storage and optimizes images. */
  upload: (file: FileMetadata) => Promise<FileMetadata>
  /** Drops stored bytes that were prepared for an attachment never sent. */
  releaseStoredFile: (id: string) => Promise<void>
}

export interface PreparedAttachments {
  /** Stored metadata, in draft order, for every attachment that is ready. */
  ready: FileMetadata[]
  /** Draft attachments that could not be prepared and must not be sent. */
  failed: FileMetadata[]
}

/**
 * Composer attachment preparation.
 *
 * The send path used to run the upload boundary inline, so a static image's
 * WebP re-encode and the storage copy only started once the user pressed send.
 * Preparation moves that same work to the moment an attachment enters the
 * draft: the composer asks for it while the user is still writing, and the send
 * only collects the result.
 *
 * Preparation is on by default and opted out through the
 * `disableImageCompression` setting. When it is on nothing here starts: no
 * caller prepares, the composer keeps the source bytes, and the send runs the
 * upload boundary inline exactly as before (with `preserveOriginalBytes`, so
 * disabling compression really means no compression either).
 *
 * The invariants this type keeps:
 *
 * - **one attempt per draft attachment** — an entry is keyed by the draft
 *   attachment id, so re-rendering the composer, re-ordering the draft, or
 *   resolving the same draft again never uploads or re-encodes it a second time
 *   (`prepare` is a no-op for `preparing` and `ready`; only a `failed` attempt
 *   is retried, and only because there is nothing to reuse);
 * - **nothing unprepared is sent** — {@link takePreparedForSend} awaits every
 *   attempt for the given draft and hands back only the attachments that
 *   reached `ready`, so a send can never carry source-path metadata that the
 *   request path would not find in storage;
 * - **ownership moves with the send** — the attachments handed to a send leave
 *   the map, exactly like the inline upload committed them to the message
 *   before. {@link release} therefore never deletes bytes a send already owns,
 *   and a later resolve of that draft id (a retried send after a rejected
 *   handover) starts a fresh attempt rather than handing the same stored bytes
 *   to a second message, which would leave one stored file behind two
 *   references but only one counted owner;
 * - **removal is clean** — dropping an attachment from the draft before it is
 *   sent releases the stored file prepared for it, so cancel/remove leaves no
 *   orphaned copy behind.
 *
 * No extra concurrency limit is introduced here: every attempt goes through the
 * same upload boundary as before, whose image optimizer already bounds
 * decode/encode work with its own semaphore.
 */
export class AttachmentPreparation {
  private readonly entries = new Map<string, PreparationEntry>()
  private readonly listeners = new Set<() => void>()
  private version = 0

  constructor(private readonly deps: AttachmentPreparationDeps) {}

  /**
   * Starts preparation for draft attachments that have none yet, and retries
   * the ones whose previous attempt failed. Safe to call on every draft change:
   * an attempt already running or already ready is left untouched.
   */
  prepare(files: FileMetadata[]): void {
    for (const file of files) {
      const entry = this.entries.get(file.id)
      if (entry && entry.status !== 'failed') {
        continue
      }
      this.start(file)
    }
  }

  /** Current state of one draft attachment, or `undefined` if it has none. */
  getStatus(draftId: string): AttachmentPreparationStatus | undefined {
    return this.entries.get(draftId)?.status
  }

  /**
   * Snapshot of every draft attachment that has a preparation state, as the
   * composer reads it: the status plus, for a ready attachment, the stored byte
   * count the send will use. The returned map is a copy, so it is safe to
   * compare by identity between notifications.
   */
  getStatuses(): Map<string, AttachmentPreparationState> {
    const statuses = new Map<string, AttachmentPreparationState>()
    for (const [draftId, entry] of this.entries) {
      statuses.set(
        draftId,
        entry.status === 'ready' && entry.prepared
          ? { status: entry.status, preparedSize: entry.prepared.size }
          : { status: entry.status }
      )
    }
    return statuses
  }

  /**
   * Monotonic notification counter. A store subscriber can use it as an
   * immutable snapshot: it changes exactly when some entry does.
   */
  getVersion = (): number => this.version

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /**
   * Resolves the send set.
   *
   * Every attachment's attempt is awaited (a failing one is retried once, as a
   * failed attempt has nothing to reuse), then the ready attachments are handed
   * over: they leave the map, so the send owns their stored bytes from here on
   * and a later draft removal cannot delete them. Failed attachments stay in the
   * map and in the draft — the caller sends the rest and keeps them visible.
   */
  async takePreparedForSend(files: FileMetadata[]): Promise<PreparedAttachments> {
    if (files.length === 0) {
      return { ready: [], failed: [] }
    }

    this.prepare(files)
    await Promise.all(files.map((file) => this.entries.get(file.id)?.promise ?? Promise.resolve()))

    const ready: FileMetadata[] = []
    const failed: FileMetadata[] = []
    let handedOver = false

    for (const file of files) {
      const entry = this.entries.get(file.id)
      if (entry?.status === 'ready' && entry.prepared) {
        ready.push(entry.prepared)
        this.entries.delete(file.id)
        handedOver = true
      } else {
        failed.push(file)
      }
    }

    if (handedOver) {
      this.emit()
    }

    return { ready, failed }
  }

  /**
   * Forgets a draft attachment and drops the stored file prepared for it.
   *
   * Used when the attachment is removed from the draft, and for the whole draft
   * when the composer goes away: those bytes were never handed to a send, so
   * nothing else references them.
   */
  async release(draftIds: string | string[]): Promise<void> {
    const ids = typeof draftIds === 'string' ? [draftIds] : draftIds
    const prepared: FileMetadata[] = []
    for (const draftId of ids) {
      const entry = this.entries.get(draftId)
      if (!entry) {
        continue
      }
      // Removing the entry first is what makes an in-flight attempt recognise
      // that its result is unwanted (see `start`).
      this.entries.delete(draftId)
      if (entry.status === 'ready' && entry.prepared) {
        prepared.push(entry.prepared)
      }
    }

    if (prepared.length > 0) {
      this.emit()
      await Promise.all(prepared.map((file) => this.releaseQuietly(file.id)))
    }
  }

  /** Releases every prepared-but-unsent attachment of this composer. */
  async releaseAll(): Promise<void> {
    await this.release([...this.entries.keys()])
  }

  private start(file: FileMetadata): void {
    const entry: PreparationEntry = { status: 'preparing', promise: Promise.resolve() }
    this.entries.set(file.id, entry)
    this.emit()

    entry.promise = (async () => {
      let prepared: FileMetadata
      try {
        prepared = await this.deps.upload(file)
      } catch (error) {
        // A released attachment is already gone from the map: its failure is
        // the caller's removal, not a state the composer shows.
        if (this.entries.get(file.id) === entry) {
          entry.status = 'failed'
          entry.error = error
          this.emit()
        }
        logger.warn(`Attachment preparation failed: ${file.origin_name}`, error as Error)
        return
      }

      if (this.entries.get(file.id) !== entry) {
        // Removed while the upload was running: the prepared bytes belong to
        // no draft entry, so they are dropped here instead of being leaked.
        // Skipped when another entry already resolved onto the same stored
        // file, which means the bytes are in use again.
        const stillReferenced = [...this.entries.values()].some((other) => other.prepared?.id === prepared.id)
        if (!stillReferenced) {
          await this.releaseQuietly(prepared.id)
        }
        return
      }

      entry.prepared = prepared
      entry.status = 'ready'
      this.emit()
    })()
  }

  private async releaseQuietly(id: string): Promise<void> {
    try {
      await this.deps.releaseStoredFile(id)
    } catch (error) {
      // Best-effort: storage cleanup must never break draft handling.
      logger.warn(`Failed to release prepared attachment ${id}`, error as Error)
    }
  }

  private emit(): void {
    this.version += 1
    for (const listener of [...this.listeners]) {
      listener()
    }
  }
}

/**
 * Composer-scoped instance. The composer is the only owner of draft
 * attachments, and every renderer window has its own module instance.
 */
const attachmentPreparation = new AttachmentPreparation({
  upload: (file) => FileManager.uploadFile(file),
  releaseStoredFile: (id) => FileManager.deleteFile(id)
})

export default attachmentPreparation
