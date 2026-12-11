/**
 * Startup restore lifecycle: a staged restore that cannot be prepared is
 * rejected without touching live data.
 *
 * The decided lifecycle — a failure BEFORE the live Data directory is swapped
 * must (a) keep the current live data and keep running on it, (b) discard the
 * app-generated staging (`*.restore` directories and the restore extraction
 * workspaces under the app temp root) so no hidden staged state survives, (c)
 * never modify the user's original backup file, and (d) be retryable by
 * restoring the same backup again (which re-extracts). The user-visible failure
 * is presented after the main window exists.
 *
 * These tests drive the real `BackupManager.handleStartupRestore()` against a
 * real filesystem and real SQLite files.
 */

import * as realFs from 'node:fs'
import * as realOs from 'node:os'
import * as realPath from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.unmock('node:fs')
vi.unmock('node:os')
vi.unmock('node:path')
vi.unmock('node:crypto')

const { mockGetPath, mockShowMessageBox } = vi.hoisted(() => ({
  mockGetPath: vi.fn<(key: string) => string>(() => '/tmp/unset'),
  mockShowMessageBox: vi.fn().mockResolvedValue({ response: 0 })
}))

vi.mock('electron', () => {
  const mock = {
    app: {
      getPath: mockGetPath,
      getVersion: vi.fn(() => '1.0.0'),
      getLocale: vi.fn(() => 'en-US'),
      relaunch: vi.fn(),
      exit: vi.fn()
    },
    dialog: {
      showMessageBox: mockShowMessageBox
    }
  }
  return { __esModule: true, ...mock, default: mock }
})

vi.mock('@main/config', () => ({
  DATA_PATH: '/mock/data'
}))

vi.mock('../index', () => ({
  chatDbService: {
    isInitialised: vi.fn(() => false),
    getBackup: vi.fn()
  }
}))

vi.mock('../../WindowService', () => ({
  windowService: {
    getMainWindow: vi.fn(() => null)
  }
}))

vi.mock('../../WebDav', () => ({ default: vi.fn() }))
vi.mock('../../S3Storage', () => ({ default: vi.fn() }))

import { appIdentity } from '@shared/config/identity'
import Database from 'better-sqlite3'

import { BackupManager } from '../../BackupManager'
import {
  applyMigrationsBefore,
  openGenerationDb,
  purgeFtsPostings,
  seedProjectionRows,
  wrapGenerationDb
} from './migrationGenerationFixtures'

/** Stop key that never matches, i.e. "apply every registered migration". */
const APPLY_ALL_STOP_KEY = '__no_such_migration__'

/** Build a fully migrated chat database at `dbPath`, optionally with drift. */
function buildChatDb(
  dbPath: string,
  options: { topicId: string; corrupt?: (sqlite: Database.Database) => void }
): void {
  realFs.mkdirSync(realPath.dirname(dbPath), { recursive: true })
  const sqlite = openGenerationDb(dbPath)
  try {
    applyMigrationsBefore(wrapGenerationDb(sqlite), sqlite, APPLY_ALL_STOP_KEY)
    seedProjectionRows(sqlite, options.topicId)
    options.corrupt?.(sqlite)
    sqlite.pragma('wal_checkpoint(TRUNCATE)')
  } finally {
    sqlite.close()
  }
}

/** Topic ids in a chat database, read strictly readonly. */
function readTopicIds(dbPath: string): string[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true })
  try {
    const rows = db.prepare(`SELECT id FROM topics ORDER BY id`).all() as Array<{ id: string }>
    return rows.map((row) => row.id)
  } finally {
    db.close()
  }
}

describe('startup restore rejection lifecycle', () => {
  let root: string
  let userDataPath: string
  let tempRoot: string
  let dataDir: string
  let dataRestoreDir: string
  let sourceArchivePath: string
  let sourceArchiveBytes: Buffer

  const tempBase = (): string => realPath.join(tempRoot, appIdentity.tempDirName)

  beforeEach(() => {
    // Canonicalize once: the temp base is built from the realpath of the OS
    // temp directory, so every path asserted here is already canonical.
    root = realFs.realpathSync(realFs.mkdtempSync(realPath.join(realOs.tmpdir(), 'startup-restore-')))
    userDataPath = realPath.join(root, 'userData')
    tempRoot = realPath.join(root, 'temp')
    realFs.mkdirSync(userDataPath, { recursive: true })
    realFs.mkdirSync(tempRoot, { recursive: true })
    dataDir = realPath.join(userDataPath, 'Data')
    dataRestoreDir = realPath.join(userDataPath, 'Data.restore')

    mockGetPath.mockImplementation((key: string): string => {
      if (key === 'userData') return userDataPath
      if (key === 'temp') return tempRoot
      return '/mock'
    })
    vi.clearAllMocks()
    mockShowMessageBox.mockResolvedValue({ response: 0 })

    // Live data the rejection must preserve.
    buildChatDb(realPath.join(dataDir, 'chat.db'), { topicId: 'live-topic' })

    // The user's original backup file: the restore pipeline only reads it.
    const backupsDir = realPath.join(root, 'backups')
    realFs.mkdirSync(backupsDir, { recursive: true })
    sourceArchivePath = realPath.join(backupsDir, 'backup.zip')
    realFs.writeFileSync(sourceArchivePath, Buffer.from('PK\u0003\u0004original user backup payload'))
    sourceArchiveBytes = realFs.readFileSync(sourceArchivePath)
  })

  afterEach(() => {
    realFs.rmSync(root, { recursive: true, force: true })
  })

  it('keeps live data, discards generated staging and leaves the source backup untouched', async () => {
    // Staged candidate with index drift: it migrates fine but the rank-1 check
    // on the writable staged copy fails, so it can never become the live DB.
    buildChatDb(realPath.join(dataRestoreDir, 'chat.db'), {
      topicId: 'staged-topic',
      corrupt: purgeFtsPostings
    })

    // Other staged directories an interrupted restore leaves behind.
    const indexedDBRestore = realPath.join(userDataPath, 'IndexedDB.restore')
    const localStorageRestore = realPath.join(userDataPath, 'Local Storage.restore')
    realFs.mkdirSync(indexedDBRestore, { recursive: true })
    realFs.writeFileSync(realPath.join(indexedDBRestore, 'idb-file'), 'idb data')
    realFs.mkdirSync(localStorageRestore, { recursive: true })
    realFs.writeFileSync(realPath.join(localStorageRestore, 'ls-file'), 'ls data')

    // App-generated extraction workspace from the restore that staged this copy.
    const extractionDir = realPath.join(tempBase(), 'restore', 'extraction-abandoned')
    realFs.mkdirSync(extractionDir, { recursive: true })
    realFs.writeFileSync(realPath.join(extractionDir, 'chat.db'), 'partial extraction')
    const oldTime = new Date(Date.now() - 60_000)
    realFs.utimesSync(extractionDir, oldTime, oldTime)

    const outcome = await BackupManager.handleStartupRestore()

    expect(outcome).toEqual({ status: 'rejected', reason: 'chat-db-index-drift' })

    // (a) Live data is intact and still the only database the app will open.
    expect(readTopicIds(realPath.join(dataDir, 'chat.db'))).toEqual(['live-topic'])

    // (b) Every app-generated staging artifact is gone — no hidden staged dirs.
    expect(realFs.existsSync(dataRestoreDir)).toBe(false)
    expect(realFs.existsSync(indexedDBRestore)).toBe(false)
    expect(realFs.existsSync(localStorageRestore)).toBe(false)
    expect(realFs.existsSync(extractionDir)).toBe(false)
    const remainingExtractions = realFs.existsSync(realPath.join(tempBase(), 'restore'))
      ? realFs.readdirSync(realPath.join(tempBase(), 'restore')).filter((name) => name.startsWith('extraction-'))
      : []
    expect(remainingExtractions).toEqual([])

    // No restore marker was created anywhere: the swap never happened.
    expect(realFs.existsSync(realPath.join(dataDir, 'chat.db.restore'))).toBe(false)
    expect(realFs.existsSync(realPath.join(dataRestoreDir, 'chat.db.restore'))).toBe(false)

    // (c) The user's original backup is byte-identical; retry re-reads it.
    expect(realFs.readFileSync(sourceArchivePath).equals(sourceArchiveBytes)).toBe(true)
  })

  it('rejects when the staging directory has no chat.db and keeps live data', async () => {
    realFs.mkdirSync(dataRestoreDir, { recursive: true })
    realFs.writeFileSync(realPath.join(dataRestoreDir, 'notes.txt'), 'partial restore')

    const outcome = await BackupManager.handleStartupRestore()

    expect(outcome).toEqual({ status: 'rejected', reason: 'chat-db-missing' })
    expect(readTopicIds(realPath.join(dataDir, 'chat.db'))).toEqual(['live-topic'])
    expect(realFs.existsSync(dataRestoreDir)).toBe(false)
    expect(realFs.readFileSync(sourceArchivePath).equals(sourceArchiveBytes)).toBe(true)
  })

  it('applies the data-reset intent of an intentionally empty staging directory', async () => {
    // `resetData()` stages an EMPTY Data.restore. That is the reset intent, not
    // a chat-db backup, so it must be applied instead of rejected as a staging
    // directory that happens to have no chat.db.
    realFs.mkdirSync(dataRestoreDir, { recursive: true })

    const outcome = await BackupManager.handleStartupRestore()

    expect(outcome).toEqual({ status: 'applied' })

    // The swap installed an empty Data directory: the previous live database is
    // gone (that IS the reset) and no restore marker leaked into the result.
    expect(realFs.existsSync(dataDir)).toBe(true)
    expect(realFs.readdirSync(dataDir)).toEqual([])
    expect(realFs.existsSync(dataRestoreDir)).toBe(false)

    // The reset never touches the user's backup source.
    expect(realFs.readFileSync(sourceArchivePath).equals(sourceArchiveBytes)).toBe(true)
  })

  it('rejects when the restore marker cannot be created and keeps live data', async () => {
    buildChatDb(realPath.join(dataRestoreDir, 'chat.db'), { topicId: 'staged-topic' })
    // A directory at the marker path makes the marker write fail after the
    // candidate was already prepared — still before any destructive step.
    realFs.mkdirSync(realPath.join(dataRestoreDir, 'chat.db.restore'), { recursive: true })

    const outcome = await BackupManager.handleStartupRestore()

    expect(outcome).toEqual({ status: 'rejected', reason: 'restore-marker-failed' })
    expect(readTopicIds(realPath.join(dataDir, 'chat.db'))).toEqual(['live-topic'])
    expect(realFs.existsSync(dataRestoreDir)).toBe(false)
    expect(realFs.existsSync(realPath.join(dataDir, 'chat.db.restore'))).toBe(false)
    expect(realFs.readFileSync(sourceArchivePath).equals(sourceArchiveBytes)).toBe(true)
  })

  it('applies a prepared staging and reports success', async () => {
    buildChatDb(realPath.join(dataRestoreDir, 'chat.db'), { topicId: 'restored-topic' })

    const outcome = await BackupManager.handleStartupRestore()

    expect(outcome).toEqual({ status: 'applied' })
    expect(realFs.existsSync(dataRestoreDir)).toBe(false)
    expect(realFs.existsSync(realPath.join(dataDir, 'chat.db.restore'))).toBe(true)
    expect(readTopicIds(realPath.join(dataDir, 'chat.db'))).toEqual(['restored-topic'])
  })

  it('reports no staging when nothing is pending', async () => {
    const outcome = await BackupManager.handleStartupRestore()

    expect(outcome).toEqual({ status: 'none' })
    expect(readTopicIds(realPath.join(dataDir, 'chat.db'))).toEqual(['live-topic'])
  })

  it('presents a bounded, translated restore-rejection message', async () => {
    BackupManager.presentRestoreRejection('chat-db-migration-failed')

    await vi.waitFor(() => expect(mockShowMessageBox).toHaveBeenCalledTimes(1))
    const options = mockShowMessageBox.mock.calls[0][0] as {
      type: string
      title: string
      message: string
      detail: string
      buttons: string[]
      noLink: boolean
    }

    expect(options.type).toBe('warning')
    expect(options.noLink).toBe(true)
    expect(options.buttons.length).toBe(1)
    // Resolved translations, not raw key paths.
    expect(options.title.length).toBeGreaterThan(0)
    expect(options.title).not.toBe('restore.rejected.title')
    expect(options.message.length).toBeGreaterThan(0)
    expect(options.message).not.toBe('restore.rejected.message')
    expect(options.detail.length).toBeGreaterThan(0)
    expect(options.detail).not.toBe('restore.rejected.reason.chat-db-migration-failed')
  })

  it('presents a distinct message for index drift rather than migration failure', async () => {
    BackupManager.presentRestoreRejection('chat-db-migration-failed')
    await vi.waitFor(() => expect(mockShowMessageBox).toHaveBeenCalledTimes(1))
    const migrationDetail = (mockShowMessageBox.mock.calls[0][0] as { detail: string }).detail

    BackupManager.presentRestoreRejection('chat-db-index-drift')
    await vi.waitFor(() => expect(mockShowMessageBox).toHaveBeenCalledTimes(2))
    const driftDetail = (mockShowMessageBox.mock.calls[1][0] as { detail: string }).detail

    // Resolved translation, bounded, and not the "could not be upgraded" wording.
    expect(driftDetail.length).toBeGreaterThan(0)
    expect(driftDetail).not.toBe('restore.rejected.reason.chat-db-index-drift')
    expect(driftDetail).not.toBe(migrationDetail)
  })
})
