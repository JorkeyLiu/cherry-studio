/**
 * Main-owned native-config projection hook: no fabricated value before the
 * first confirmed `get()`, writes are serialized and only replace state with
 * the confirmed snapshot Main returns, a rejected write leaves the confirmed
 * snapshot untouched, and stale/unmounted async results never overwrite.
 */
import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useNativeConfig } from '../useNativeConfig'

const SNAPSHOT = { tray: true, trayOnClose: false, launchToTray: true, disableHardwareAcceleration: false }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const getMock = vi.fn()
const updateMock = vi.fn()

beforeEach(() => {
  getMock.mockReset()
  updateMock.mockReset()
  ;(window as any).api = { nativeConfig: { get: getMock, update: updateMock } }
})

afterEach(() => {
  vi.clearAllMocks()
})

describe('useNativeConfig', () => {
  it('presents no value (nullconfig/loading) until get succeeds, then the confirmed snapshot', async () => {
    const pending = deferred<typeof SNAPSHOT>()
    getMock.mockReturnValue(pending.promise)

    const { result } = renderHook(() => useNativeConfig())

    expect(result.current.config).toBeNull()
    expect(result.current.status).toBe('loading')

    await act(async () => {
      pending.resolve(SNAPSHOT)
    })

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.config).toEqual(SNAPSHOT)
    expect(getMock).toHaveBeenCalledTimes(1)
  })

  it('read rejection lands in error with no fabricated config, and retry recovers', async () => {
    getMock.mockRejectedValueOnce(new Error('read failed')).mockResolvedValueOnce(SNAPSHOT)

    const { result } = renderHook(() => useNativeConfig())

    await waitFor(() => expect(result.current.status).toBe('error'))
    expect(result.current.config).toBeNull()

    await act(async () => {
      result.current.retry()
    })

    await waitFor(() => expect(result.current.status).toBe('ready'))
    expect(result.current.config).toEqual(SNAPSHOT)
    expect(getMock).toHaveBeenCalledTimes(2)
  })

  it('refuses writes before any confirmed snapshot', async () => {
    getMock.mockRejectedValue(new Error('read failed'))

    const { result } = renderHook(() => useNativeConfig())
    await waitFor(() => expect(result.current.status).toBe('error'))

    let outcome: unknown
    await act(async () => {
      outcome = await result.current.update('tray', true)
    })

    expect(outcome).toBeNull()
    expect(updateMock).not.toHaveBeenCalled()
  })

  it('applies only the returned snapshot, serializing concurrent writes', async () => {
    getMock.mockResolvedValue(SNAPSHOT)
    const pendingWrite = deferred<typeof SNAPSHOT>()
    updateMock.mockReturnValue(pendingWrite.promise)

    const { result } = renderHook(() => useNativeConfig())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    let first: unknown
    let second: unknown
    await act(async () => {
      const p1 = result.current.update('trayOnClose', true)
      second = await result.current.update('tray', false)
      pendingWrite.resolve({ ...SNAPSHOT, trayOnClose: true })
      first = await p1
    })

    expect(second).toBeNull()
    expect(first).toEqual({ ...SNAPSHOT, trayOnClose: true })
    expect(updateMock).toHaveBeenCalledTimes(1)
    expect(updateMock).toHaveBeenCalledWith({ key: 'trayOnClose', value: true })
    expect(result.current.config).toEqual({ ...SNAPSHOT, trayOnClose: true })
    expect(result.current.isPending).toBe(false)
  })

  it('write rejection propagates and leaves the confirmed snapshot untouched', async () => {
    getMock.mockResolvedValue(SNAPSHOT)
    updateMock.mockRejectedValue(new Error('write refused'))

    const { result } = renderHook(() => useNativeConfig())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    await act(async () => {
      await expect(result.current.update('tray', false)).rejects.toThrow('write refused')
    })

    expect(result.current.config).toEqual(SNAPSHOT)
    expect(result.current.status).toBe('ready')
    expect(result.current.isPending).toBe(false)
  })

  it('a stale read resolution never overwrites a newer confirmed snapshot', async () => {
    const firstRead = deferred<typeof SNAPSHOT>()
    const secondRead = deferred<typeof SNAPSHOT>()
    const newer = { ...SNAPSHOT, tray: false, launchToTray: false }
    getMock.mockReturnValueOnce(firstRead.promise).mockReturnValueOnce(secondRead.promise)

    const { result } = renderHook(() => useNativeConfig())

    await act(async () => {
      result.current.retry()
    })
    await act(async () => {
      secondRead.resolve(newer)
    })
    await waitFor(() => expect(result.current.config).toEqual(newer))

    await act(async () => {
      firstRead.resolve(SNAPSHOT)
    })

    expect(result.current.config).toEqual(newer)
  })

  it('late results after unmount are dropped without throwing', async () => {
    getMock.mockResolvedValue(SNAPSHOT)
    const pendingWrite = deferred<typeof SNAPSHOT>()
    updateMock.mockReturnValue(pendingWrite.promise)

    const { result, unmount } = renderHook(() => useNativeConfig())
    await waitFor(() => expect(result.current.status).toBe('ready'))

    let writePromise!: Promise<unknown>
    await act(async () => {
      writePromise = result.current.update('tray', false)
    })
    unmount()

    await act(async () => {
      pendingWrite.resolve({ ...SNAPSHOT, tray: false })
      await writePromise
    })

    expect(updateMock).toHaveBeenCalledTimes(1)
  })
})
