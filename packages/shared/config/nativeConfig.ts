/**
 * Native (device-local) configuration wire types (Main <-> renderer).
 *
 * These four keys are owned by the Main process device config store.
 * The renderer only ever sees a full Main snapshot (`NativeConfig`) and
 * requests single-key changes (`NativeConfigUpdate`); Main validates each
 * change, applies the linked tray rules, persists the result, and returns
 * the confirmed persisted snapshot. Main-stored values always win over any
 * legacy renderer-side state.
 *
 * JSON-only types. No Electron, Node, or renderer imports.
 */

/** Full device-local native configuration snapshot, exactly as persisted in Main. */
export interface NativeConfig {
  tray: boolean
  trayOnClose: boolean
  launchToTray: boolean
  disableHardwareAcceleration: boolean
}

/** A single native configuration key. */
export type NativeConfigKey = keyof NativeConfig

/** All native configuration keys, in snapshot order. */
export const nativeConfigKeys: readonly NativeConfigKey[] = [
  'tray',
  'trayOnClose',
  'launchToTray',
  'disableHardwareAcceleration'
]

/** A single-key native configuration change request (renderer -> Main). */
export interface NativeConfigUpdate {
  key: NativeConfigKey
  value: boolean
}
