/**
 * Main-owned native config through the real restore entry point.
 *
 * A restored backup (or a same-/future-version payload) that still carries
 * the four legacy renderer copies in `settings` must never resurrect them:
 * the versioned migration (235) handles the normal upgrade, and the settings
 * persist transform sanitizes payloads that bypass migration. Remaining
 * settings (including `launchOnBoot`) are preserved either way, and the
 * legacy values are never sent to Main — this suite only asserts the
 * renderer side of the restore.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockEnsureOrdinaryTopicOwnership } = vi.hoisted(() => ({
  mockEnsureOrdinaryTopicOwnership: vi.fn()
}))

vi.mock('../../services/db/topicTrashLifecycle', () => ({
  ensureOrdinaryTopicOwnership: (...args: unknown[]) => mockEnsureOrdinaryTopicOwnership(...args)
}))

const PERSIST_KEY = 'persist:cherry-studio'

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

function persistedEnvelope(version: number, settings: Record<string, unknown>): string {
  return JSON.stringify({
    settings: JSON.stringify(settings),
    _persist: JSON.stringify({ version, rehydrated: true })
  })
}

function legacySettings(): Record<string, unknown> {
  return {
    tray: true,
    trayOnClose: true,
    launchToTray: true,
    disableHardwareAcceleration: true,
    launchOnBoot: true,
    fontSize: 15,
    theme: 'dark',
    language: 'zh-CN',
    customCss: 'body { color: red }'
  }
}

const LEGACY_KEYS = ['tray', 'trayOnClose', 'launchToTray', 'disableHardwareAcceleration'] as const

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

describe('legacy native-config copies through a real persisted restore', () => {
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

  function expectLegacyKeysAbsent(settings: Record<string, unknown>) {
    for (const key of LEGACY_KEYS) {
      expect(key in settings).toBe(false)
    }
  }

  it('pre-235 restore: migration 235 drops the four copies and preserves the rest', async () => {
    localStorage.setItem(PERSIST_KEY, persistedEnvelope(234, legacySettings()))

    const { store, persistor } = await bootRealStore()
    await persistor.flush()

    const settings = store.getState().settings as unknown as Record<string, unknown>
    expectLegacyKeysAbsent(settings)
    expect(settings.launchOnBoot).toBe(true)
    expect(settings.fontSize).toBe(15)
    expect(settings.theme).toBe('dark')
    expect(settings.language).toBe('zh-CN')
    expect(settings.customCss).toBe('body { color: red }')

    const written = persistedSettings(requirePersistedRaw())
    expectLegacyKeysAbsent(written)
    expect(written.launchOnBoot).toBe(true)
    expect(persistedVersion(requirePersistedRaw())).toBe(235)
  })

  it('same-version (235) payload carrying legacy keys is sanitized by the persist transform', async () => {
    localStorage.setItem(PERSIST_KEY, persistedEnvelope(235, legacySettings()))

    const { store, persistor } = await bootRealStore()
    await persistor.flush()

    const settings = store.getState().settings as unknown as Record<string, unknown>
    expectLegacyKeysAbsent(settings)
    expect(settings.launchOnBoot).toBe(true)
    expect(settings.fontSize).toBe(15)

    expectLegacyKeysAbsent(persistedSettings(requirePersistedRaw()))
    expect(persistedVersion(requirePersistedRaw())).toBe(235)
  })

  it('future-version (236) payload carrying legacy keys is sanitized without a migration', async () => {
    localStorage.setItem(PERSIST_KEY, persistedEnvelope(236, legacySettings()))

    const { store, persistor } = await bootRealStore()
    await persistor.flush()

    const settings = store.getState().settings as unknown as Record<string, unknown>
    expectLegacyKeysAbsent(settings)
    expect(settings.launchOnBoot).toBe(true)
    expect(settings.theme).toBe('dark')
    expectLegacyKeysAbsent(persistedSettings(requirePersistedRaw()))
  })

  it('restore without the legacy keys fabricates nothing and preserves other settings', async () => {
    localStorage.setItem(PERSIST_KEY, persistedEnvelope(234, { fontSize: 13, theme: 'light', launchOnBoot: false }))

    const { store, persistor } = await bootRealStore()
    await persistor.flush()

    const settings = store.getState().settings as unknown as Record<string, unknown>
    expectLegacyKeysAbsent(settings)
    expect(settings.fontSize).toBe(13)
    expect(settings.theme).toBe('light')
    expect(settings.launchOnBoot).toBe(false)
    expect(persistedVersion(requirePersistedRaw())).toBe(235)
  })
})
