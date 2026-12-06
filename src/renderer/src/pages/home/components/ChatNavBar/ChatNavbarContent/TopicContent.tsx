import { frostedGlassRim, frostedPillSurface } from '@renderer/assets/styles/glassSurface'
import {
  BranchBreadcrumb,
  type BranchCrumbSegment
} from '@renderer/pages/home/Messages/branchSelector/BranchBreadcrumb'
import { useBranchRowActions } from '@renderer/pages/home/Messages/branchSelector/branchRowActions'
import {
  BRANCH_POPOVER_MAX_WIDTH,
  branchPopoverAlign,
  type BranchPopoverFit,
  buildBranchTreeIndex,
  planBranchPopoverFit
} from '@renderer/pages/home/Messages/branchSelector/branchTreeModel'
import { orderBranchTreeIndexByAnchorRanks } from '@renderer/pages/home/Messages/branchSelector/branchTreeOrdering'
import { BranchTreePanel } from '@renderer/pages/home/Messages/branchSelector/BranchTreePanel'
import { useBranchAnchorRanks } from '@renderer/pages/home/Messages/branchSelector/useBranchAnchorRanks'
import { useRouteViewportCommands } from '@renderer/pages/home/Messages/routeViewportContext'
import { useBranchTree } from '@renderer/pages/home/Messages/useBranchTree'
import { useAppSelector } from '@renderer/store'
import { selectActiveBranchId } from '@renderer/store/topicBranch'
import type { Assistant, Topic } from '@renderer/types'
import { Button, type GetRef, Popover, Tooltip } from 'antd'
import { GitBranch } from 'lucide-react'
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import styled from 'styled-components'

type TopicContentProps = {
  assistant: Assistant
  activeTopic: Topic
  setActiveTopic: (topic: Topic) => void
}

/**
 * Fit used before the first open planned one: the anchored left edge and the
 * full ceiling. Module-level so it stays the same object, i.e. the align config
 * derived from it does not change identity on every render.
 */
const UNMEASURED_POPOVER_FIT: BranchPopoverFit = { leftShift: 0, maxWidth: BRANCH_POPOVER_MAX_WIDTH }

/**
 * Branch-only row: the branch selector entry plus the branch path of the
 * viewed route. Rendered in the inputbar's left toolbar (not the top bar).
 *
 * - The branch entry is one icon button immediately left of the path. It
 *   is the popover's only trigger; nothing else opens the tree.
 * - The breadcrumb is pure navigation: every segment — the current route
 *   included — switches through the same `requestTopRoute` entry point
 *   (clicking the current one only closes) and never opens the panel.
 * - The popover is a vertical branch tree, so several forks stay open at once
 *   and a route never has to be walked column by column. Opening expands the
 *   current route's ancestors and puts the current row on screen.
 * - The panel's width belongs to the open session. The entry anchors the
 *   panel's left edge, so the panel only grows rightwards; the open therefore
 *   reserves the room the panel may grow into from the window's right edge,
 *   puts the left edge there through the popover's align pass, and lets the
 *   panel grow up to the budget, where names truncate instead. That pass is
 *   the placement's own input, so its horizontal self-correction is turned off
 *   with it: neither a wide panel nor a wide row may flip or shift the panel
 *   off that edge — a narrow window moves the reserved left edge instead, so
 *   the panel still ends inside the margin.
 * - Row management belongs to the rows themselves: rename edits in place and
 *   delete confirms through a small popconfirm, both DB-first with the catalog
 *   refreshed after the write. The selector stays open across them.
 * - The state lives here because this row is the natural place the path is
 *   rendered from — no global store is involved.
 *
 * The top-bar model selector and edit/settings tools used to share this row;
 * they moved to the inputbar @ selector and the chat floating tool group.
 */
const TopicContent = ({ activeTopic }: TopicContentProps) => {
  const { t } = useTranslation()
  // Commands-only: this row only needs the stable `requestTopRoute` command.
  // It never renders phase/version/connection, so version broadcasts must not
  // re-render it. Messages keeps observing phase/connection for its own lane.
  const viewportCommands = useRouteViewportCommands()
  const activeBranchId = useAppSelector((state) => selectActiveBranchId(state, activeTopic.id))
  const branchTree = useBranchTree(activeTopic.id, activeBranchId)
  const [open, setOpen] = useState(false)
  /** Bumped per open so the tree always starts from the current route's ancestors. */
  const [openCount, setOpenCount] = useState(0)
  /**
   * The popover's settled visibility, reported by antd once the panel is
   * really on screen. The tree only measures from a laid-out panel, so this is
   * its "you may measure now" signal — never the mere mount of the content.
   */
  const [treeVisible, setTreeVisible] = useState(false)
  // Row management (copy/rename/delete) is the shared selector handling: the
  // same DB-first commit/refresh/toast semantics as the fork-divider trees.
  // Only this entry's trigger, full-catalog scope and kept-open reaction stay
  // local. Branch names resolve from the live catalog for the rename history.
  const branches = branchTree.branches
  const anchorRanks = useBranchAnchorRanks(activeTopic.id, branches, open)
  const resolveBeforeName = useCallback(
    (branchId: string): string | null => branches.find((branch) => branch.id === branchId)?.name ?? null,
    [branches]
  )
  const rowActions = useBranchRowActions({ topicId: activeTopic.id, activeBranchId, resolveBeforeName })
  /**
   * Whether a row's delete confirmation is open. It is a ref, not state: it
   * guards only the press that dismisses that confirmation and renders
   * nothing.
   */
  const deleteConfirmRef = useRef(false)
  const handleDeleteConfirmChange = useCallback((isOpen: boolean): void => {
    deleteConfirmRef.current = isOpen
  }, [])
  /**
   * The one closing path of the popover. The protection a row's delete
   * confirmation asked for belongs to the open session it was raised in, so
   * closing the selector retires it: it can never outlive its selector and
   * swallow a later press.
   */
  const closeSelector = useCallback((): void => {
    deleteConfirmRef.current = false
    setTreeVisible(false)
    setOpen(false)
  }, [])
  /**
   * Open-session fit of the panel: where its left edge starts and how far it
   * may grow. Planned just before the open (so the frame the panel first
   * appears in already has its final left edge) and re-planned on window
   * resize, which may re-constrain it; never re-planned by the panel's own
   * content.
   */
  const [popoverFit, setPopoverFit] = useState<BranchPopoverFit | null>(null)
  const entryRef = useRef<HTMLButtonElement>(null)
  const groupRef = useRef<HTMLDivElement>(null)
  const pillGlassRef = useRef<HTMLDivElement>(null)
  const pillRimRef = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<GetRef<typeof Popover>>(null)

  const planFit = useCallback((): void => {
    const rect = entryRef.current?.getBoundingClientRect()
    const viewportWidth = window.innerWidth || document.documentElement.clientWidth || 0
    setPopoverFit(
      planBranchPopoverFit({
        triggerLeft: rect?.left ?? 0,
        triggerWidth: rect?.width ?? 0,
        viewportWidth
      })
    )
  }, [])

  // A resize may re-constrain the open session.
  useLayoutEffect(() => {
    if (!open) return
    window.addEventListener('resize', planFit)
    return () => window.removeEventListener('resize', planFit)
  }, [open, planFit])

  // The planned left edge is an align input, so it only reaches the popup on
  // the trigger's own align pass — and the trigger does not ask for one when a
  // changed align meets one of its built-in placements. After a re-plan the
  // pass is therefore requested explicitly, so a shrunk window pulls the panel
  // back inside the margin instead of leaving it at the old offset.
  useLayoutEffect(() => {
    if (!open) return
    popoverRef.current?.forceAlign()
  }, [open, popoverFit])

  const panelFit: BranchPopoverFit = popoverFit ?? UNMEASURED_POPOVER_FIT
  const popoverAlign = useMemo(() => branchPopoverAlign(panelFit), [panelFit])

  const path = branchTree.path
  const index = useMemo(
    () => orderBranchTreeIndexByAnchorRanks(buildBranchTreeIndex(branches), branches, anchorRanks),
    [anchorRanks, branches]
  )

  const topicName = activeTopic.name && activeTopic.name.length > 0 ? activeTopic.name : activeTopic.id
  const segments = useMemo<BranchCrumbSegment[]>(() => {
    const branchSegments = path.map((branch) => ({
      branchId: branch.id,
      label: branch.name && branch.name.length > 0 ? branch.name : branch.id
    }))
    return [{ branchId: null, label: topicName }, ...branchSegments]
  }, [path, topicName])
  const fullLabel = segments.map((segment) => segment.label).join(' / ')
  const switchRoute = (branchId: string | null): void => {
    closeSelector()
    if (branchId === activeBranchId) return
    // Single controller entry: freeze the outgoing DISPLAYED route's snapshot,
    // open the top transition session, then dispatch. The target window is
    // chosen from the NEW route's own saved anchor; a target with no snapshot
    // takes its deterministic route-local default (bottom) — never outgoing
    // geometry. The message list adopts this session (same epoch) for
    // fetch/position/reveal/commit — no second request, no second epoch.
    try {
      viewportCommands.requestTopRoute(activeTopic.id, branchId)
    } catch {
      // fail-closed: the route switch proceeds; target falls back to its default
    }
  }

  /**
   * Popconfirm delete commit: the shared handling owns the DB-first write,
   * refresh and toast. The confirmation guard reset stays local — it belongs
   * to this open session, same as the close path below.
   */
  const confirmDelete = async (branchId: string): Promise<void> => {
    try {
      await rowActions.confirmDelete(branchId)
    } finally {
      deleteConfirmRef.current = false
    }
  }

  // Escape closes the popover. A row editor takes Escape for itself and stops
  // the event, so cancelling an edit never closes the whole selector.
  useEffect(() => {
    if (!open) return
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      closeSelector()
    }
    document.addEventListener('keydown', onKeyDown)
    return () => document.removeEventListener('keydown', onKeyDown)
  }, [open, closeSelector])

  // A never-branched topic keeps the plain navbar: no path, no branch tool.
  const hasBranches = branches.length > 0

  /**
   * Keep the single unified frosted-glass backdrop and specular rim matched to
   * the combined entry + breadcrumb plate width so backdrop-filter blurs across
   * the whole pill without a vertical seam.
   */
  const syncPillWidth = useCallback((): void => {
    const entry = entryRef.current
    const plate = groupRef.current?.querySelector<HTMLElement>('[data-testid="branch-crumb-plate"]') ?? null
    if (!entry || !plate) return
    const entryRect = entry.getBoundingClientRect()
    const plateRect = plate.getBoundingClientRect()
    const measured =
      plateRect.right > entryRect.left ? plateRect.right - entryRect.left : entryRect.width + plateRect.width
    const widthPx = `${Math.max(0, measured)}px`
    if (pillGlassRef.current) pillGlassRef.current.style.width = widthPx
    if (pillRimRef.current) pillRimRef.current.style.width = widthPx
  }, [])

  useLayoutEffect(() => {
    if (!hasBranches) return
    syncPillWidth()
  }, [hasBranches, fullLabel, syncPillWidth])

  useLayoutEffect(() => {
    if (!hasBranches) return
    const entry = entryRef.current
    const plate = groupRef.current?.querySelector<HTMLElement>('[data-testid="branch-crumb-plate"]') ?? null
    if (!entry || !plate || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => syncPillWidth())
    observer.observe(entry)
    observer.observe(plate)
    return () => observer.disconnect()
  }, [hasBranches, syncPillWidth])

  const content = (
    <BranchTreePanel
      key={openCount}
      index={index}
      topicName={topicName}
      activeBranchId={activeBranchId}
      visible={treeVisible}
      deletingBranchId={rowActions.deletingBranchId}
      copyingBranchId={rowActions.copyingBranchId}
      onDeleteConfirmChange={handleDeleteConfirmChange}
      onSelectRoute={switchRoute}
      onCommitRename={rowActions.commitRename}
      onConfirmDelete={confirmDelete}
      onCopyBranch={rowActions.copyBranch}
      maxWidth={panelFit.maxWidth}
    />
  )

  // A never-branched topic renders no branch UI here.
  if (!hasBranches) return null

  // The row takes the float's whole definite width down its own chain: the
  // float is allocated by the band (see resolveTitlebarRightReserve), so the
  // path may never decide how much room the path gets.
  return (
    <div className="flex w-full min-w-0 items-center">
      {/* The branch selector trigger and breadcrumb in a unified frosted-glass pill */}
      {hasBranches ? (
        <BranchSegmentedGroup ref={groupRef} data-testid="branch-segmented-group">
          <BranchPillGlass ref={pillGlassRef} data-testid="branch-pill-glass" aria-hidden="true" />
          <Popover
            ref={popoverRef}
            content={content}
            trigger="click"
            // Anchored on the entry's left edge: content growth extends to the
            // right instead of pushing the panel away from the entry.
            placement="bottomLeft"
            arrow={false}
            // The popup's own align pass places it: it starts at the left edge
            // this open reserved, and its horizontal self-correction is off, so
            // a growing panel never flips or shifts away from that edge (the
            // anchor, and the entry's click point, never move).
            align={popoverAlign}
            styles={{ body: { padding: 0 } }}
            open={open}
            afterOpenChange={(next) => setTreeVisible(next)}
            onOpenChange={(next) => {
              if (next) {
                // Planned before the panel mounts, so the first frame it
                // appears in already carries its final left edge.
                planFit()
                setOpenCount((count) => count + 1)
                setOpen(true)
                return
              }
              // A row's delete confirmation reports itself through this flag.
              // It lives in its own popup layer, so the press that dismisses
              // it arrives here as an outside press as well: that one press
              // belongs to the confirmation and is spent on it. Closing the
              // selector through any other path retires the flag with it, so
              // it can never swallow a later press.
              if (deleteConfirmRef.current) {
                deleteConfirmRef.current = false
                return
              }
              closeSelector()
            }}
            destroyOnHidden>
            <Tooltip title={t('chat.topics.branch.tag')} mouseEnterDelay={0.8}>
              <BranchIconButton
                ref={entryRef}
                data-testid="branch-selector-entry"
                className="shrink-0"
                type="text"
                autoInsertSpace={false}
                aria-label={t('chat.topics.branch.tag')}
                aria-haspopup="dialog"
                aria-expanded={open}>
                <GitBranch size={16} />
              </BranchIconButton>
            </Tooltip>
          </Popover>

          <BranchBreadcrumb
            segments={segments}
            fullLabel={fullLabel}
            segmentTestId={(branchId) => `branch-crumb-${branchId ?? 'main'}`}
            onSelect={switchRoute}
          />
          <BranchPillRim ref={pillRimRef} aria-hidden="true" />
        </BranchSegmentedGroup>
      ) : null}
    </div>
  )
}

/**
 * Container uniting the branch button and the breadcrumb into a single segmented pill.
 *
 * Width comes from the row above (`w-full` + `flex: 1 1 0` + `min-width: 0`), so
 * the breadcrumb's own rendered path cannot resize the box it is measured in.
 * It declares no app-region: it spans the whole left area now, and a wide
 * no-drag box would cut that area out of the window's drag region. The
 * interactive leaves (the entry button and the crumb plate) carry their own
 * no-drag instead, and the hit-transparent float above means blank pixels
 * still reach the drag root.
 */
const BranchSegmentedGroup = styled.div`
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
  flex: 1 1 0;
  max-width: 100%;
`

/**
 * Single continuous frosted-glass capsule backing both the branch button and
 * the breadcrumb plate so `backdrop-filter` samples and blurs across the whole
 * pill without an optical seam at the divider.
 */
const BranchPillGlass = styled.div`
  position: absolute;
  left: 0;
  top: 0;
  height: 26px;
  border-radius: 9999px;
  overflow: clip;
  pointer-events: none;
  z-index: 0;
  ${frostedPillSurface}
`

/**
 * Continuous 1px directional specular glass rim overlaid across the unified pill
 * perimeter, matching `TitlebarChipRight` without splitting at the divider.
 */
const BranchPillRim = styled.div`
  position: absolute;
  left: 0;
  top: 0;
  height: 26px;
  border-radius: 9999px;
  pointer-events: none;
  z-index: 2;
  ${frostedGlassRim}
`

/**
 * The branch tool: left interactive segment inside the unified frosted-glass
 * branch pill (26px tall, full left pill radius, transparent by default so the
 * shared glass backdrop shines through continuously). While the panel is open it
 * steps up to the elevated neutral glass surface and high-contrast glyph.
 */
const BranchIconButton = styled(Button)`
  &&&& {
    position: relative;
    z-index: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    height: 26px;
    padding: 0 7px 0 9px;
    // Interactive entry inside the hit-transparent branch float: restore the
    // hits the float gives up and keep the click out of the window drag.
    pointer-events: auto;
    -webkit-app-region: no-drag;
    border: none;
    border-radius: 9999px 0 0 9999px;
    background: transparent;
    box-shadow: none;
    color: var(--color-icon);
    transition:
      background 0.18s cubic-bezier(0.22, 1, 0.36, 1),
      color 0.18s cubic-bezier(0.22, 1, 0.36, 1);

    &:not(:disabled):not(.ant-btn-disabled):not([aria-expanded='true']):hover,
    &:not(:disabled):not(.ant-btn-disabled):not([aria-expanded='true']):active {
      background: var(--color-list-item);
      color: var(--color-text-1);
    }

    &[aria-expanded='true'],
    &[aria-expanded='true']:hover {
      background: var(--glass-bg-pill-active);
      color: var(--color-text-1);

      /* The glyph carries its own colour in the app's icon layer (the same
         override the edit-mode toggle relies on). */
      .lucide {
        color: var(--color-text-1);
      }
    }
  }
`

export default TopicContent
