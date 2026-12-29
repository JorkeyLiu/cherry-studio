import type { NativeConfig, NativeConfigKey } from '@shared/config/nativeConfig'
import { useCallback, useEffect, useRef, useState } from 'react'

export type NativeConfigStatus = 'loading' | 'ready' | 'error'

/**
 * Narrow, settings-page-local projection of the Main-owned native config.
 *
 * No value is presented until Main's `get()` succeeds: `config` stays `null`
 * (controls render their loading/disabled presentation) instead of a
 * fabricated unchecked/default state. Writes are serialized, are only issued
 * from a confirmed snapshot, and the UI state is replaced solely by the
 * confirmed snapshot Main returns — child linkages (enable child -> tray,
 * disable tray -> children off) are Main's, never recomputed here.
 *
 * A monotonically increasing request sequence (advanced by every read and
 * write, and on unmount) fences stale async results: a late resolution from
 * an earlier read/write can never overwrite a newer confirmed snapshot.
 */
export function useNativeConfig() {
  const [config, setConfig] = useState<NativeConfig | null>(null)
  const [status, setStatus] = useState<NativeConfigStatus>('loading')
  const [isPending, setIsPending] = useState(false)

  const mountedRef = useRef(false)
  const configRef = useRef<NativeConfig | null>(null)
  const pendingRef = useRef(false)
  const requestSeqRef = useRef(0)

  const load = useCallback(async (): Promise<NativeConfig | null> => {
    const seq = ++requestSeqRef.current
    setStatus('loading')
    try {
      const snapshot = await window.api.nativeConfig.get()
      if (!mountedRef.current || seq !== requestSeqRef.current) return null
      configRef.current = snapshot
      setConfig(snapshot)
      setStatus('ready')
      return snapshot
    } catch {
      if (!mountedRef.current || seq !== requestSeqRef.current) return null
      configRef.current = null
      setConfig(null)
      setStatus('error')
      return null
    }
  }, [])

  useEffect(() => {
    const requestSeq = requestSeqRef
    mountedRef.current = true
    void load()
    return () => {
      mountedRef.current = false
      requestSeq.current++
    }
  }, [load])

  const retry = useCallback(() => {
    void load()
  }, [load])

  /**
   * Serialize one Main-owned write. Resolves the confirmed snapshot when it
   * was applied, `null` when refused (no confirmed snapshot yet, a write is
   * already pending, or the result is stale/unmounted), and rejects with the
   * Main error when the write itself fails — the confirmed snapshot is left
   * untouched in that case.
   */
  const update = useCallback(async (key: NativeConfigKey, value: boolean): Promise<NativeConfig | null> => {
    if (pendingRef.current || !mountedRef.current || !configRef.current) return null
    pendingRef.current = true
    setIsPending(true)
    const seq = ++requestSeqRef.current
    try {
      const snapshot = await window.api.nativeConfig.update({ key, value })
      if (!mountedRef.current || seq !== requestSeqRef.current) return null
      configRef.current = snapshot
      setConfig(snapshot)
      setStatus('ready')
      return snapshot
    } finally {
      // On rejection the confirmed snapshot (and its ready status) stay
      // untouched and the Main error propagates to the caller, which
      // surfaces it through the existing toast pattern.
      pendingRef.current = false
      if (mountedRef.current) setIsPending(false)
    }
  }, [])

  return { config, status, isPending, retry, update }
}
