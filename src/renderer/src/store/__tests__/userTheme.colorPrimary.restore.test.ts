/**
 * Retired `userTheme.colorPrimary` — coverage through the restore entry point.
 *
 * An old profile or an old backup reaches the renderer the same way: the
 * main-process backup restore copies the backed-up `Local Storage` back into
 * userData, and the next boot rehydrates redux-persist's `persist:cherry-studio`
 * entry through the real store and migration chain. These tests seed exactly
 * that persisted payload and boot the real store module, so the assertions
 * cover restore -> rehydrate -> migrate rather than a hand-built migration call.
 *
 * Only the SQLite topic-ownership module is mocked so no real IPC bridge is
 * touched; the store, its reducers, redux-persist and the migrations are real.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockEnsureOrdinaryTopicOwnership } = vi.hoisted(() => ({
  mockEnsureOrdinaryTopicOwnership: vi.fn()
}))

vi.mock('../../services/db/topicTrashLifecycle', () => ({
  ensureOrdinaryTopicOwnership: (...args: unknown[]) => mockEnsureOrdinaryTopicOwnership(...args)
}))

const PERSIST_KEY = 'persist:cherry-studio'

/**
 * One stable localStorage identity for the whole file, installed once at module
 * evaluation. redux-persist binds `self.localStorage` when its storage module
 * first evaluates, and a module instance may be reused across `vi.resetModules()`
 * boots — so the mock object must stay stable while its backing Map is reset
 * per test. That keeps every boot reading exactly the payload a restore wrote.
 */
const localStorageBacking = new Map<string, string>()
const localStorageMock = {
  getItem: (key: string): string | null =>
    localStorageBacking.has(key) ? (localStorageBacking.get(key) as string) : null,
  setItem: (key: string, value: string): void => {
    localStorageBacking.set(key, String(value))
  },
  removeItem: (key: string): void => {
    localStorageBacking.delete(key)
  },
  clear: (): void => {
    localStorageBacking.clear()
  },
  key: (index: number): string | null => [...localStorageBacking.keys()][index] ?? null,
  get length(): number {
    return localStorageBacking.size
  }
}
vi.stubGlobal('localStorage', localStorageMock)
try {
  Object.defineProperty(window, 'localStorage', { value: localStorageMock, configurable: true, writable: true })
} catch {}

/** Builds the on-disk `persist:cherry-studio` shape redux-persist writes. */
function persistedEnvelope(version: number, settings: Record<string, unknown>): string {
  return JSON.stringify({
    settings: JSON.stringify(settings),
    _persist: JSON.stringify({ version, rehydrated: true })
  })
}

/** The settings slice as persisted before the accent theme was retired. */
function preRetirementSettings(): Record<string, unknown> {
  return {
    userTheme: { colorPrimary: '#00b96b', userFontFamily: 'Inter', userCodeFontFamily: 'JetBrains Mono' },
    fontSize: 15,
    theme: 'dark',
    language: 'zh-CN',
    customCss: 'body { color: red }'
  }
}

function persistedSettings(raw: string): Record<string, any> {
  const envelope = JSON.parse(raw) as { settings?: string }
  if (!envelope.settings) throw new Error('no persisted settings slice')
  return JSON.parse(envelope.settings) as Record<string, any>
}

function persistedVersion(raw: string): number {
  const envelope = JSON.parse(raw) as { _persist?: string }
  return (JSON.parse(envelope._persist ?? '{}') as { version?: number }).version as number
}

function requirePersistedRaw(): string {
  const raw = localStorage.getItem(PERSIST_KEY)
  if (!raw) throw new Error('no persisted payload')
  return raw
}

describe('retired userTheme.colorPrimary through a real persisted restore', () => {
  let createdPersistors: Array<{ pause: () => void }> = []

  beforeEach(() => {
    vi.resetModules()
    localStorageBacking.clear()
    mockEnsureOrdinaryTopicOwnership.mockReset()
    mockEnsureOrdinaryTopicOwnership.mockResolvedValue(undefined)
    ;(window.api as { getAppInfo?: unknown }).getAppInfo = vi.fn().mockResolvedValue({ notesPath: '/mock/notes' })
  })

  afterEach(() => {
    for (const persistor of createdPersistors) {
      try {
        persistor.pause()
      } catch {}
    }
    createdPersistors = []
    localStorage.clear()
  })

  async function bootRealStore() {
    const storeModule = await import('../index')
    createdPersistors.push(storeModule.persistor)
    await vi.waitFor(() => expect(storeModule.persistor.getState().bootstrapped).toBe(true))
    return { store: storeModule.default, persistor: storeModule.persistor }
  }

  it('restored pre-retirement backup: drops the retired color, keeps fonts and other settings', async () => {
    localStorage.setItem(PERSIST_KEY, persistedEnvelope(233, preRetirementSettings()))

    const { store, persistor } = await bootRealStore()
    await persistor.flush()

    const settings = store.getState().settings
    expect(settings.userTheme).toEqual({ userFontFamily: 'Inter', userCodeFontFamily: 'JetBrains Mono' })
    expect('colorPrimary' in (settings.userTheme as object)).toBe(false)
    expect(settings.fontSize).toBe(15)
    expect(settings.theme).toBe('dark')
    expect(settings.language).toBe('zh-CN')
    expect(settings.customCss).toBe('body { color: red }')

    // The retired field is cleared from persisted storage, not just hidden in memory.
    const written = persistedSettings(requirePersistedRaw())
    expect('colorPrimary' in (written.userTheme as object)).toBe(false)
    expect(written.userTheme).toEqual({ userFontFamily: 'Inter', userCodeFontFamily: 'JetBrains Mono' })
    expect(written.fontSize).toBe(15)
    expect(written.theme).toBe('dark')
    expect(persistedVersion(requirePersistedRaw())).toBe(234)
    expect(mockEnsureOrdinaryTopicOwnership).not.toHaveBeenCalled()
  })

  it('restored older backup without any userTheme loads without failure and fabricates nothing', async () => {
    localStorage.setItem(PERSIST_KEY, persistedEnvelope(232, { fontSize: 13, theme: 'light' }))

    const { store, persistor } = await bootRealStore()
    await persistor.flush()

    expect(store.getState().settings.fontSize).toBe(13)
    expect(store.getState().settings.theme).toBe('light')
    const written = persistedSettings(requirePersistedRaw())
    expect(written.userTheme ?? {}).not.toHaveProperty('colorPrimary')
    expect(persistedVersion(requirePersistedRaw())).toBe(234)
  })

  it('repeated restore of the same pre-retirement payload clears the field every boot', async () => {
    localStorage.setItem(PERSIST_KEY, persistedEnvelope(233, preRetirementSettings()))

    const first = await bootRealStore()
    await first.persistor.flush()
    expect('colorPrimary' in (first.store.getState().settings.userTheme as object)).toBe(false)
    first.persistor.pause()

    // Relaunch over the payload the first boot wrote (same-version, post-retirement shape).
    const writtenRaw = requirePersistedRaw()
    vi.resetModules()
    const second = await bootRealStore()
    await second.persistor.flush()
    expect(second.store.getState().settings.userTheme).toEqual({
      userFontFamily: 'Inter',
      userCodeFontFamily: 'JetBrains Mono'
    })
    expect(second.store.getState().settings.fontSize).toBe(15)
    expect('colorPrimary' in (persistedSettings(writtenRaw).userTheme as object)).toBe(false)

    // Restoring the very same old backup again clears it again (idempotent).
    localStorage.setItem(PERSIST_KEY, persistedEnvelope(233, preRetirementSettings()))
    vi.resetModules()
    const third = await bootRealStore()
    await third.persistor.flush()
    expect(third.store.getState().settings.userTheme).toEqual({
      userFontFamily: 'Inter',
      userCodeFontFamily: 'JetBrains Mono'
    })
    expect('colorPrimary' in (persistedSettings(requirePersistedRaw()).userTheme as object)).toBe(false)
  })
})
