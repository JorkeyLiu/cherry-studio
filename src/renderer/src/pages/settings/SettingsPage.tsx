import Scrollbar from '@renderer/components/Scrollbar'
import { ChevronDown, Cloud, Command, HardDrive, Info, Package, Server, Settings2 } from 'lucide-react'
import type { FC } from 'react'
import { Activity, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Location } from 'react-router-dom'
import { Link, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import styled, { css } from 'styled-components'

import AboutSettings from './AboutSettings'
import { activeDataSectionKeyFor, DATA_SECTION_LINKS } from './DataSettings/dataSectionLinks'
import DataSettings from './DataSettings/DataSettings'
import GeneralSettings from './GeneralSettings'
import ModelSettings from './ModelSettings/ModelSettings'
import { ProviderList } from './ProviderSettings'
import {
  getLastSettingsCategoryRoute,
  getSettingsCategoryScroll,
  getSettingsEntryIntent,
  rememberSettingsCategoryRoute,
  rememberSettingsCategoryScroll,
  toSettingsCategoryRoute
} from './settingsSessionMemory'
import ShortcutSettings from './ShortcutSettings'
import { ApiServerSettings } from './ToolSettings/ApiServerSettings'

const DEFAULT_SETTINGS_ROUTE = '/settings/provider'
const MAX_RESTORE_FRAMES = 30

const hasExplicitSettingsEntry = (entry: { pathname: string; search?: string; state?: unknown }): boolean =>
  entry.pathname !== DEFAULT_SETTINGS_ROUTE || Boolean(entry.search) || Boolean(getSettingsEntryIntent(entry.state))

// An explicit entry that still targets the provider must not clobber the last
// category; an explicit category entry is itself the category to remember.
const isExplicitProviderEntry = (entry: { pathname: string; search?: string; state?: unknown }): boolean =>
  toSettingsCategoryRoute(entry.pathname) === DEFAULT_SETTINGS_ROUTE && hasExplicitSettingsEntry(entry)

/**
 * One resident panel per category. React keeps each visited panel mounted: an
 * inactive panel sits in a hidden Activity (effects stop, state and DOM stay).
 * That preserves in-page state such as the connection switcher's selection and
 * search text when navigating between categories and when the whole dialog is
 * hidden by the host.
 */
type RailGroup = 'model' | 'data'

const SETTINGS_PANELS = [
  { root: DEFAULT_SETTINGS_ROUTE, path: 'provider', element: <ProviderList /> },
  { root: '/settings/model', path: 'model', element: <ModelSettings /> },
  { root: '/settings/api-server', path: 'api-server', element: <ApiServerSettings /> },
  { root: '/settings/general', path: 'general/*', element: <GeneralSettings /> },
  { root: '/settings/shortcut', path: 'shortcut', element: <ShortcutSettings /> },
  { root: '/settings/data', path: 'data/*', element: <DataSettings /> },
  { root: '/settings/about', path: 'about', element: <AboutSettings /> }
] as const

const activePanelRoot = (pathname: string): string | null =>
  SETTINGS_PANELS.find((panel) => pathname === panel.root || pathname.startsWith(`${panel.root}/`))?.root ?? null

/**
 * Settings body for the task dialog: a compact category rail plus one content
 * area. The page owns no window chrome and no viewport-sized layout — it fills
 * the dialog body and every scroll region is bounded by that body.
 *
 * The host mounts this page once and keeps it alive across closes. Session
 * memory still provides the cold-start category/offset restore; after that the
 * resident panels hold their own state. All memory work is keyed off the GLOBAL
 * settings pathname: while the global route is '/' the host hides us, and no
 * memory write may misread that as a category.
 */
const SettingsPage: FC = () => {
  const globalLocation = useLocation()
  const navigate = useNavigate()
  const { t } = useTranslation()
  const contentRef = useRef<HTMLDivElement>(null)

  const globalIsSettings = toSettingsCategoryRoute(globalLocation.pathname) !== null
  const categoryRoute = globalIsSettings ? toSettingsCategoryRoute(globalLocation.pathname) : null
  const activeRoot = activePanelRoot(globalLocation.pathname)
  const [visitedRoots, setVisitedRoots] = useState<ReadonlySet<string>>(() =>
    activeRoot ? new Set([activeRoot]) : new Set()
  )
  const lastPanelLocationsRef = useRef(new Map<string, Location>())

  const isRoute = (path: string): string => (globalLocation.pathname.startsWith(path) ? 'active' : '')
  const activeDataKey = activeDataSectionKeyFor(globalLocation.pathname)
  // Independent rail-group expansion: both branches start expanded. Entering
  // a group (activeRoot crossing into it, incl. deep links) re-expands it if
  // it was manually collapsed; a manual toggle afterwards wins, including
  // across same-group sub-page switches. Leaving and re-entering re-expands.
  const groupOfRoot = (root: string | null): RailGroup | null =>
    root === '/settings/data' ? 'data' : root === '/settings/provider' || root === '/settings/model' ? 'model' : null
  const [expandedGroups, setExpandedGroups] = useState<ReadonlySet<RailGroup>>(() => new Set(['model', 'data']))
  const prevActiveRootRef = useRef(activeRoot)
  useEffect(() => {
    const previousRoot = prevActiveRootRef.current
    prevActiveRootRef.current = activeRoot
    const group = groupOfRoot(activeRoot)
    if (group && group !== groupOfRoot(previousRoot)) {
      setExpandedGroups((previous) => (previous.has(group) ? previous : new Set(previous).add(group)))
    }
  }, [activeRoot])
  const toggleGroup = (group: RailGroup) =>
    setExpandedGroups((previous) => {
      const next = new Set(previous)
      if (next.has(group)) next.delete(group)
      else next.add(group)
      return next
    })
  const isModelPanel = expandedGroups.has('model')
  const isDataPanel = expandedGroups.has('data')

  // Captured at mount, before this instance's own effects record a category:
  // the value is what the previous dialog session left behind.
  const openingRef = useRef({ entry: globalLocation, lastRoute: getLastSettingsCategoryRoute() })
  const restoreHandledRef = useRef(false)
  const skipInitialRouteRememberRef = useRef(isExplicitProviderEntry(openingRef.current.entry))
  // Last attached offset per category: cleanup must never read a detached node.
  const observedScrollTopsRef = useRef(new Map<string, number>())

  // Resident panels each own a scroller; only the active panel's scroller may
  // take part in this category's memory work.
  const activeScroller = useCallback((): HTMLElement | null => {
    if (!activeRoot) return null
    return (
      contentRef.current?.querySelector<HTMLElement>(
        `[data-settings-panel="${activeRoot}"] [data-setting-container]`
      ) ?? null
    )
  }, [activeRoot])

  useEffect(() => {
    if (!activeRoot || visitedRoots.has(activeRoot)) return
    setVisitedRoots((previous) => new Set(previous).add(activeRoot))
  }, [activeRoot, visitedRoots])

  useLayoutEffect(() => {
    if (activeRoot) lastPanelLocationsRef.current.set(activeRoot, globalLocation)
  }, [activeRoot, globalLocation])

  // Reopening on the generic entry returns to the last visited category. An
  // explicit category path, a query deep link, or an intent marker from a
  // deliberate provider request (Add model, provider repair) keeps its target,
  // and this only runs for the instance mounted by reopening.
  useEffect(() => {
    if (restoreHandledRef.current) return
    restoreHandledRef.current = true
    const { entry, lastRoute } = openingRef.current
    if (hasExplicitSettingsEntry(entry)) return
    if (lastRoute && lastRoute !== DEFAULT_SETTINGS_ROUTE) {
      navigate(lastRoute, { replace: true })
    }
  }, [navigate])

  useLayoutEffect(() => {
    if (!categoryRoute) return
    // An explicit entry keeps its target; later in-page switches still update memory.
    if (skipInitialRouteRememberRef.current) {
      skipInitialRouteRememberRef.current = false
      return
    }
    // Command entries (intent/query deep links) hit an already alive page as a
    // mere location change: they keep the remembered category as they do on a
    // fresh mount.
    if (isExplicitProviderEntry(globalLocation)) return
    rememberSettingsCategoryRoute(categoryRoute)
  }, [categoryRoute, globalLocation])

  // Restore the category's content offset after its route content mounts.
  // Content may still be growing, so retry briefly until the target is reachable;
  // a deliberate user scroll cancels the retry.
  useLayoutEffect(() => {
    if (!categoryRoute) return
    const container = activeScroller()
    if (!container) return

    const target = getSettingsCategoryScroll(categoryRoute)
    container.scrollTop = target
    observedScrollTopsRef.current.set(categoryRoute, target)
    if (target <= 0 || container.scrollTop >= target) return

    let frames = 0
    let rafId: number | null = null
    let cancelled = false
    const cancelRetry = () => {
      cancelled = true
      if (rafId !== null) cancelAnimationFrame(rafId)
    }
    const retry = () => {
      if (cancelled) return
      container.scrollTop = target
      const observed = container.scrollTop
      observedScrollTopsRef.current.set(categoryRoute, observed)
      if (observed >= target || ++frames >= MAX_RESTORE_FRAMES) return
      rafId = requestAnimationFrame(retry)
    }
    rafId = requestAnimationFrame(retry)

    const onUserScrollIntent = () => cancelRetry()
    container.addEventListener('wheel', onUserScrollIntent, { passive: true })
    container.addEventListener('touchstart', onUserScrollIntent, { passive: true })
    container.addEventListener('keydown', onUserScrollIntent)

    return () => {
      cancelRetry()
      container.removeEventListener('wheel', onUserScrollIntent)
      container.removeEventListener('touchstart', onUserScrollIntent)
      container.removeEventListener('keydown', onUserScrollIntent)
    }
  }, [categoryRoute, activeScroller, visitedRoots])

  // Record the main SettingContainer offset for the active category. Only
  // attached scroller events count: a detached node reports scrollTop 0 and
  // would otherwise erase the remembered offset. Cleanup commits the cached
  // value for this route, never a value read from the removed node.
  useEffect(() => {
    if (!categoryRoute) return
    const container = activeScroller()
    if (!container) return
    const cached = observedScrollTopsRef.current.get(categoryRoute)
    observedScrollTopsRef.current.set(categoryRoute, cached ?? getSettingsCategoryScroll(categoryRoute))

    const onScroll = (event: Event) => {
      const target = event.target
      if (!(target instanceof HTMLElement)) return
      if (target !== container || !target.isConnected) return
      const offset = target.scrollTop
      observedScrollTopsRef.current.set(categoryRoute, offset)
      rememberSettingsCategoryScroll(categoryRoute, offset)
    }
    container.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      container.removeEventListener('scroll', onScroll)
      const lastObserved = observedScrollTopsRef.current.get(categoryRoute)
      if (lastObserved !== undefined) rememberSettingsCategoryScroll(categoryRoute, lastObserved)
    }
  }, [categoryRoute, activeScroller, visitedRoots])

  return (
    <Container data-testid="settings-page">
      <ContentContainer id="content-container">
        <SettingMenus aria-label={t('settings.title')}>
          <BranchHeaderButton
            type="button"
            aria-expanded={isModelPanel}
            data-testid="model-settings-toggle"
            onClick={() => toggleGroup('model')}>
            <Cloud size={16} />
            {t('settings.modelSettings.label')}
            <BranchChevron $expanded={isModelPanel} aria-hidden>
              <ChevronDown size={14} />
            </BranchChevron>
          </BranchHeaderButton>
          {isModelPanel && (
            <BranchSubNav
              role="navigation"
              aria-label={t('settings.modelSettings.label')}
              data-testid="model-settings-nav">
              <MenuItemLink to="/settings/provider">
                <BranchSubItem
                  data-testid="model-section-provider"
                  className={activeRoot === '/settings/provider' ? 'active' : ''}>
                  <span className="branch-sub-icon">
                    <Cloud size={16} />
                  </span>
                  {t('settings.provider.title')}
                </BranchSubItem>
              </MenuItemLink>
              <MenuItemLink to="/settings/model">
                <BranchSubItem
                  data-testid="model-section-model"
                  className={activeRoot === '/settings/model' ? 'active' : ''}>
                  <span className="branch-sub-icon">
                    <Package size={16} />
                  </span>
                  {t('settings.model')}
                </BranchSubItem>
              </MenuItemLink>
            </BranchSubNav>
          )}
          <MenuItemLink to="/settings/general">
            <MenuItem className={isRoute('/settings/general')}>
              <Settings2 size={16} />
              {t('settings.general.label')}
            </MenuItem>
          </MenuItemLink>
          <BranchHeaderButton
            type="button"
            aria-expanded={isDataPanel}
            data-testid="data-settings-toggle"
            onClick={() => toggleGroup('data')}>
            <HardDrive size={16} />
            {t('settings.data.title')}
            <BranchChevron $expanded={isDataPanel} aria-hidden>
              <ChevronDown size={14} />
            </BranchChevron>
          </BranchHeaderButton>
          {isDataPanel && (
            <BranchSubNav role="navigation" aria-label={t('settings.data.title')} data-testid="data-settings-nav">
              {DATA_SECTION_LINKS.map((section) => (
                <MenuItemLink
                  key={section.key}
                  to={section.segment ? `/settings/data/${section.segment}` : '/settings/data'}>
                  <BranchSubItem
                    data-testid={`data-section-${section.key}`}
                    className={activeDataKey === section.key ? 'active' : ''}>
                    <span className="branch-sub-icon">{section.icon}</span>
                    {t(section.titleKey)}
                  </BranchSubItem>
                </MenuItemLink>
              ))}
            </BranchSubNav>
          )}
          <MenuItemLink to="/settings/api-server">
            <MenuItem className={isRoute('/settings/api-server')}>
              <Server size={16} />
              {t('apiServer.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/shortcut">
            <MenuItem className={isRoute('/settings/shortcut')}>
              <Command size={16} />
              {t('settings.shortcuts.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/about">
            <MenuItem className={isRoute('/settings/about')}>
              <Info size={16} />
              {t('settings.about.label')}
            </MenuItem>
          </MenuItemLink>
        </SettingMenus>
        <SettingContent ref={contentRef}>
          {SETTINGS_PANELS.filter((panel) => visitedRoots.has(panel.root)).map((panel) => (
            <div key={panel.root} data-settings-panel={panel.root} style={{ display: 'contents' }}>
              <Activity mode={globalIsSettings && panel.root === activeRoot ? 'visible' : 'hidden'}>
                {/* The active panel follows the live location on this same
                    commit; reading its recorded location here would lag one
                    navigation behind (the ref only updates in a layout
                    effect after render, with no re-render scheduled).
                    Inactive panels keep their last recorded location so
                    hidden state stays put. */}
                <Routes
                  location={
                    panel.root === activeRoot
                      ? globalLocation
                      : (lastPanelLocationsRef.current.get(panel.root) ?? globalLocation)
                  }>
                  <Route path={panel.path} element={panel.element} />
                </Routes>
              </Activity>
            </div>
          ))}
        </SettingContent>
      </ContentContainer>
    </Container>
  )
}

const Container = styled.div`
  display: flex;
  flex-direction: column;
  flex: 1;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--color-background);
`

const ContentContainer = styled.div`
  display: flex;
  flex: 1;
  flex-direction: row;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--color-background);
`

/* The rail is the same material as the main workspace sidebar: its own
   near-tone surface, no separator, and list-item fills for hover/active. */
const SettingMenus = styled(Scrollbar)`
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  width: 188px;
  min-width: 188px;
  max-width: 188px;
  min-height: 0;
  background: var(--sidebar-background, var(--color-background));
  padding: 12px 10px;
  gap: 2px;
  overflow-y: auto;
  user-select: none;
  box-sizing: border-box;
`

const MenuItemLink = styled(Link)`
  display: block;
  flex: 0 0 auto;
  text-decoration: none;
  color: var(--color-text-1);
  &:focus-visible {
    outline: 2px solid var(--surface-focus-ring);
    outline-offset: -2px;
    border-radius: var(--list-item-border-radius);
  }
`

/* Shared rail row base: geometry + ellipsis + transition. Per-variant
   props below carry the deliberate differences (indent, type size); hover
   and active fills are the shared list pair (--color-list-item-hover /
   --color-list-item) at every rail level. */
const railRowCss = css`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  box-sizing: border-box;
  cursor: pointer;
  border-radius: var(--list-item-border-radius);
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1);
`

const MenuItem = styled.li`
  ${railRowCss}
  padding: 6px 10px;
  width: 100%;
  font-size: 13px;
  /* The row owns its text color: antd's global anchor reset would otherwise
     paint the wrapped link label blue on hover. */
  color: var(--color-text-1);
  border: none;
  svg {
    flex: 0 0 auto;
    width: 16px;
    height: 16px;
    color: var(--color-icon);
    opacity: 1;
  }
  &:hover {
    background: var(--color-list-item-hover);
    svg {
      color: var(--color-text-1);
    }
  }
  &.active {
    background: var(--color-list-item);
    box-shadow: var(--list-item-active-shadow-plain);
    color: var(--color-text-1);
    svg {
      color: var(--color-text-1);
    }
  }
`

const SettingContent = styled.div`
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--color-background);
`

/* Branch (model/data): the section links nested under their branch rail item,
   shared by both branches and shown while that group is expanded. Same pill
   vocabulary as the rail itself. */
const BranchSubNav = styled.nav`
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  gap: 2px;
  margin: 0;
  user-select: none;
`

const BranchChevron = styled.span<{ $expanded?: boolean }>`
  display: inline-flex;
  flex: none;
  margin-left: auto;
  color: var(--color-icon);
  transition: transform 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  transform: rotate(${(props) => (props.$expanded ? '0deg' : '-90deg')});
`

/* Full-row branch header: one real button (icon + label + chevron) that only
   toggles expansion. It is never a link and never carries .active. */
const BranchHeaderButton = styled.button`
  display: flex;
  flex: 0 0 auto;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  width: 100%;
  box-sizing: border-box;
  cursor: pointer;
  border: none;
  border-radius: var(--list-item-border-radius);
  background: transparent;
  font-family: inherit;
  font-weight: 500;
  font-size: 13px;
  color: var(--color-text-1);
  text-align: left;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background-color 0.16s cubic-bezier(0.22, 1, 0.36, 1);
  svg {
    flex: 0 0 auto;
    width: 16px;
    height: 16px;
    color: var(--color-icon);
  }
  &:hover {
    background: var(--color-list-item-hover);
    svg {
      color: var(--color-text-1);
    }
  }
  &:focus-visible {
    outline: 2px solid var(--surface-focus-ring);
    outline-offset: -2px;
  }
`

const BranchSubItem = styled.div`
  ${railRowCss}
  margin-left: 24px;
  padding: 5px 10px;
  width: auto;
  font-size: 12.5px;
  color: var(--color-text-2);

  .branch-sub-icon {
    display: inline-flex;
    flex: 0 0 auto;
    color: var(--color-icon);

    svg,
    .anticon {
      width: 15px;
      height: 15px;
      font-size: 15px;
    }
  }

  &:hover {
    background: var(--color-list-item-hover);
    color: var(--color-text-1);
  }

  &.active {
    background: var(--color-list-item);
    box-shadow: var(--list-item-active-shadow-plain);
    color: var(--color-text-1);
  }
`

export default SettingsPage
