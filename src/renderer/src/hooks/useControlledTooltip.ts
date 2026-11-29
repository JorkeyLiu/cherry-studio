import { useCallback, useEffect, useState } from 'react'

/**
 * Fully-controlled hover Tooltip state for a trigger that also opens a
 * popover. The returned `tooltipOpen` is always a boolean and must be used
 * as `open={popoverOpen ? false : tooltipOpen}` — never `undefined`.
 * The returned `tooltipKey` must be used as the Tooltip `key` so the
 * Tooltip remounts on every popover toggle.
 *
 * Two mechanisms it defeats, both observed in production:
 *
 * 1. Stale rc inner state: antd Tooltip keeps its last hover in
 * `useMergedState` even while controlled `open` is `false`. Returning the
 * prop to `undefined` on popover close lets the first frame read the stale
 * `true` (a layout effect clears it one frame later), so the tooltip
 * flashes visible during the popover's leave animation. Keeping `open`
 * always boolean and dropping hover opens while the popover is open leaves
 * no stale `true` behind.
 *
 * 2. Delay-timer race: the click that opens the popover also produces the
 * trigger's mouseenter, which arms antd's `mouseEnterDelay` timer
 * (100ms by default, 800ms on the navbar entry). When Escape follows
 * within that window (fast pointer or scripted flows), the timer fires
 * *after* the popover already closed, is accepted as a fresh hover, and
 * the tooltip appears — and stays — under the stationary cursor.
 * Remounting the Tooltip on the open toggle destroys the pending timer
 * with the old rc-trigger instance (it clears its delay timer on
 * unmount), so no pre-open hover can surface post-close. The close
 * toggle remounts symmetrically, so no stale inner state survives
 * either; legitimate post-close hovers re-arm fresh timers as usual.
 *
 * Invariants:
 * - tooltip is visible only when `!popoverOpen && tooltipOpen`;
 * - `tooltipOpen` becomes `true` only via `handleTooltipOpenChange(true)`
 *   while the popover is closed (a genuine hover/focus);
 * - opening the popover forces `tooltipOpen` back to `false`, and opens
 *   arriving while open are ignored, so closing never auto-shows it — the
 *   next real hover/focus re-opens through `onOpenChange` as usual;
 * - `tooltipKey` flips on every popover toggle, so each open/close
 *   window gets a fresh rc Tooltip instance with no pending timers.
 */
export function useControlledTooltip(popoverOpen: boolean): {
  tooltipOpen: boolean
  handleTooltipOpenChange: (next: boolean) => void
  tooltipKey: string
} {
  const [tooltipOpen, setTooltipOpen] = useState(false)

  // A hover that opened the tooltip before the popover opened must not stay
  // queued: force it off for the whole popover-open window.
  useEffect(() => {
    if (popoverOpen) {
      setTooltipOpen(false)
    }
  }, [popoverOpen])

  // Tooltip `onOpenChange`. Opens arriving while the popover is open are
  // dropped (the effect above already forced `false`); when closed, updates
  // flow normally. Closes always apply so focus/blur and mouse-leave keep
  // working — the keyboard focus path is never blocked.
  const handleTooltipOpenChange = useCallback(
    (next: boolean) => {
      if (popoverOpen && next) return
      setTooltipOpen(next)
    },
    [popoverOpen]
  )

  // Remount discipline: a new key per popover window destroys the previous
  // rc Tooltip instance (pending hover-delay timers die with it) on every
  // toggle. `String(open)` alternates on each toggle, which is exactly
  // the remount cadence required — no counters, no timeouts.
  const tooltipKey = popoverOpen ? 'popover-open' : 'popover-closed'

  return { tooltipOpen, handleTooltipOpenChange, tooltipKey }
}
