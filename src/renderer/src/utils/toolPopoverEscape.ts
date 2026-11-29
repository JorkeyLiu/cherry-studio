/**
 * Event-level Escape ownership contract for the Inputbar/ edit-mode layers.
 *
 * Priority (highest first): open Inputbar ToolPopover > expanded Inputbar
 * Island > edit-mode Escape (useClipboardKeyboard). Single Escape performs
 * exactly one layer's action.
 *
 * Mechanism: window capture-phase reservation. The ToolPopover capture
 * listener marks a non-composing Escape it dismisses on; the expanded
 * Island capture listener reserves a non-composing Escape it will collapse
 * on. Capture always runs before any window bubble listener, so the markers
 * are visible to both bubble handlers independent of listener registration
 * order (never rely on `defaultPrevented`: capture/bubble ordering can flip
 * it and it is not an event-consumption protocol).
 *
 * Bubble rules:
 * - Island collapses only when no popover owns the event. It does not need
 *   to read its own reservation to proceed; the reservation exists so the
 *   clipboard layer can yield.
 * - The edit-mode layer skips when either higher-priority marker is present.
 * - A popover-owned event still lets the island reservation yield: the
 *   island checks the popover marker at bubble time, when both capture
 *   markers are already set, so popover-vs-island capture order is
 *   irrelevant.
 *
 * Markers are Escape-only, per-event (a fresh keydown carries no marker),
 * and never a global state lock. Capture listeners never preventDefault or
 * stop propagation, so target handlers are unaffected.
 *
 * Dependency-free by design: this module imports no React, store, i18n, or
 * edit-mode context so lightweight consumers never pull the hook graph.
 */
export const TOOL_POPOVER_ESCAPE_CONSUMED = '__cherryToolPopoverEscapeConsumed'
export const INPUTBAR_ISLAND_ESCAPE_RESERVED = '__cherryInputbarIslandEscapeReserved'

export type MarkedKeyboardEvent = KeyboardEvent & {
  [TOOL_POPOVER_ESCAPE_CONSUMED]?: boolean
  [INPUTBAR_ISLAND_ESCAPE_RESERVED]?: boolean
}
