import { useSyncExternalStore } from 'react'

/**
 * Keyboard-modality signal for the per-row support lifetime.
 *
 * The message toolbar is mounted lazily (hover / focus / pointer intent), but
 * keyboard Tab must keep reaching every action exactly as before. When the user
 * starts tabbing, every mounted row mounts its toolbar so the DOM tab order is
 * identical to the eager layout. A pointer press clears the signal again so
 * later rows stay lazy; rows that already mounted keep their toolbar (the latch
 * is per row, this signal only gates new mounts).
 *
 * This is UI modality state, not chat authority: it is a process-local,
 * non-persisted hint with a single document-level listener shared by all rows.
 */
let keyboardActive = false
const subscribers = new Set<() => void>()
let listening = false

function notify(): void {
  for (const subscriber of subscribers) subscriber()
}

function onKeyDown(event: KeyboardEvent): void {
  // Only Tab exercises the tab order this signal protects.
  if (event.key !== 'Tab' || keyboardActive) return
  keyboardActive = true
  notify()
}

function onPointerDown(): void {
  if (!keyboardActive) return
  keyboardActive = false
  notify()
}

function startListening(): void {
  if (listening || typeof document === 'undefined') return
  listening = true
  document.addEventListener('keydown', onKeyDown, true)
  document.addEventListener('pointerdown', onPointerDown, true)
}

function stopListening(): void {
  if (!listening || subscribers.size > 0 || typeof document === 'undefined') return
  listening = false
  document.removeEventListener('keydown', onKeyDown, true)
  document.removeEventListener('pointerdown', onPointerDown, true)
}

function subscribe(callback: () => void): () => void {
  subscribers.add(callback)
  startListening()
  return () => {
    subscribers.delete(callback)
    stopListening()
  }
}

function getSnapshot(): boolean {
  return keyboardActive
}

export function useMessageSupportKeyboardModality(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
