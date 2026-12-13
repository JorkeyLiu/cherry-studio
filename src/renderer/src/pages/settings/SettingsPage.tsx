import Scrollbar from '@renderer/components/Scrollbar'
import { Divider as AntDivider } from 'antd'
import { Cloud, Command, HardDrive, Info, Package, Server, Settings2 } from 'lucide-react'
import type { FC } from 'react'
import { Activity, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { Location } from 'react-router-dom'
import { Link, Route, Routes, useLocation, useNavigate } from 'react-router-dom'
import styled from 'styled-components'

import AboutSettings from './AboutSettings'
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
          <MenuItemLink to="/settings/provider">
            <MenuItem className={isRoute('/settings/provider')}>
              <Cloud size={16} />
              {t('settings.provider.title')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/model">
            <MenuItem className={isRoute('/settings/model')}>
              <Package size={16} />
              {t('settings.model')}
            </MenuItem>
          </MenuItemLink>
          <Divider />
          <MenuItemLink to="/settings/general">
            <MenuItem className={isRoute('/settings/general')}>
              <Settings2 size={16} />
              {t('settings.general.label')}
            </MenuItem>
          </MenuItemLink>
          <MenuItemLink to="/settings/data">
            <MenuItem className={isRoute('/settings/data')}>
              <HardDrive size={16} />
              {t('settings.data.title')}
            </MenuItem>
          </MenuItemLink>
          <Divider />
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
          <Divider />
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
                <Routes location={lastPanelLocationsRef.current.get(panel.root) ?? globalLocation}>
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
`

const ContentContainer = styled.div`
  display: flex;
  flex: 1;
  flex-direction: row;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
`

const SettingMenus = styled(Scrollbar)`
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  width: 176px;
  min-width: 176px;
  max-width: 176px;
  min-height: 0;
  padding: 10px 8px;
  gap: 2px;
  overflow-y: auto;
  border-right: 0.5px solid var(--color-border);
  user-select: none;
  box-sizing: border-box;
`

const MenuItemLink = styled(Link)`
  display: block;
  flex: 0 0 auto;
  text-decoration: none;
  color: var(--color-text-1);
`

const MenuItem = styled.li`
  display: flex;
  flex-direction: row;
  align-items: center;
  gap: 8px;
  padding: 6px 8px;
  width: 100%;
  box-sizing: border-box;
  cursor: pointer;
  border-radius: var(--list-item-border-radius);
  font-weight: 500;
  font-size: 13px;
  /* The row owns its text color: its wrapping link is an anchor element, and
     antd's global anchor reset (emitted unhashed) makes the anchor hover and
     active rules outrank the link's own class color, which would paint the
     label blue. Keeping the neutral color on the row leaves hover and active
     background-only, as the rest of the list items. */
  color: var(--color-text-1);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: all 0.2s ease-in-out;
  border: 0.5px solid transparent;
  svg {
    flex: 0 0 auto;
    opacity: 0.8;
  }
  &:hover {
    background: var(--color-background-soft);
  }
  &.active {
    background: var(--color-background-soft);
    border: 0.5px solid var(--color-border);
  }
`

const SettingContent = styled.div`
  display: flex;
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
`

const Divider = styled(AntDivider)`
  margin: 4px 0;
  flex: 0 0 auto;
`

export default SettingsPage
