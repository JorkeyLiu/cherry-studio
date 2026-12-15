/**
 * Connection-switch scroll reset + config panel shrink guard.
 *
 * Switching connections must return the content pane to the top (the
 * configuration sections are the first thing a switch targets) while keeping
 * the same scroll-container DOM node, so the settings page's per-route scroll
 * memory never goes stale. First mount must NOT reset: the settings page
 * restore applies the remembered route offset after this mount.
 *
 * The config panel must declare flex:none: as a flex item above the model
 * list, shrinkable + overflow:hidden let a tall model list crush it to its
 * 2px rims and clip the key/host controls out of paint (runtime-proven).
 * jsdom has no layout, so the shrink guard is a declared-CSS assertion;
 * pixel geometry is covered by runtime observation.
 */
import { cleanup, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@renderer/aiCore/provider/providerConfig', () => ({
  adaptProvider: ({ provider }: any) => provider
}))
vi.mock('@renderer/components/ErrorDetailModal', () => ({ showErrorDetailPopup: vi.fn() }))
vi.mock('@renderer/components/Icons', () => ({ LoadingIcon: () => <span /> }))
vi.mock('@renderer/components/Popups/ApiKeyListPopup', () => ({
  ApiKeyListPopup: { show: vi.fn() }
}))
vi.mock('@renderer/components/Selector', () => ({ default: () => <span data-testid="selector-stub" /> }))
vi.mock('@renderer/components/TooltipIcons', () => ({
  HelpTooltip: ({ title }: any) => <span>{title}</span>,
  InfoTooltip: ({ title }: any) => <span>{title}</span>
}))
vi.mock('@renderer/config/models', () => ({ isRerankModel: () => false }))
vi.mock('@renderer/context/ThemeProvider', () => ({ useTheme: () => ({ theme: 'light' }) }))
vi.mock('@renderer/hooks/useTimer', () => ({ useTimer: () => ({ setTimeoutTimer: vi.fn() }) }))
vi.mock('@renderer/pages/settings/ProviderSettings/ModelList', () => ({
  ModelList: () => <div data-testid="model-list-stub" />
}))
vi.mock('@renderer/services/ApiService', () => ({ checkApi: vi.fn() }))
vi.mock('@renderer/pages/settings/ProviderSettings/CustomHeaderPopup', () => ({
  default: { show: vi.fn() }
}))
vi.mock('@renderer/pages/settings/ProviderSettings/SelectProviderModelPopup', () => ({
  default: { show: vi.fn() }
}))
vi.mock('react-i18next', async (importOriginal) => {
  const actual = await importOriginal<any>()
  return { ...actual, useTranslation: () => ({ t: (k: string) => k, i18n: { t: (k: string) => k } }) }
})

vi.mock('@renderer/hooks/useProvider', () => ({
  useProvider: (providerId: string) => ({
    provider: {
      id: providerId,
      type: 'openai',
      name: providerId,
      apiKey: 'sk-test',
      apiHost: 'https://api.example.com',
      models: [],
      enabled: true,
      apiOptions: {}
    },
    models: [],
    updateProvider: vi.fn()
  })
}))

import ProviderSetting from '../ProviderSetting'

const pane = () => screen.getByTestId('provider-content') as HTMLElement

/** Declared rule text whose subject compound carries one of el's own classes. */
const cssRulesFor = (el: Element | null): string => {
  if (!el) return ''
  const escape = (v: string) => v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const own = Array.from(el.classList)
    .filter((c) => c && !c.startsWith('css-dev-only-') && !c.startsWith('css-hash-'))
    .map((c) => new RegExp(`\\.${escape(c)}(?=[\\s{:.>+~,)\\[\\]#]|$)`))
  const blocks: string[] = []
  for (const s of Array.from(document.querySelectorAll('style'))) {
    for (const rule of Array.from(s.sheet?.cssRules ?? [])) blocks.push(...rule.cssText.split('}').map((b) => `${b}}`))
    if (!s.sheet?.cssRules && s.textContent) blocks.push(...s.textContent.split('}').map((b) => `${b}}`))
  }
  return blocks
    .filter((block) => {
      const selector = block.slice(0, block.indexOf('{')).trim()
      if (!selector || selector.startsWith('@')) return false
      const subject =
        selector
          .split(/[\s>+~,]+/)
          .filter(Boolean)
          .pop() ?? ''
      return own.some((p) => p.test(subject))
    })
    .join('\n')
}

describe('ProviderSetting connection switch scroll behavior', () => {
  beforeEach(() => cleanup())

  it('returns the persistent scroll container to the top when the connection changes', () => {
    const { rerender } = render(<ProviderSetting providerId="conn-a" />)
    const container = pane()
    container.scrollTop = 240
    expect(container.scrollTop).toBe(240)

    rerender(<ProviderSetting providerId="conn-b" />)

    expect(screen.getByTestId('provider-content')).toBe(container)
    expect(container.scrollTop).toBe(0)
  })

  it('does not reset scroll on first mount (settings-page route restore owns entry position)', () => {
    render(<ProviderSetting providerId="conn-a" />)
    const container = pane()
    container.scrollTop = 180
    expect(container.scrollTop).toBe(180)
  })

  it('keeps the configuration panel from shrinking below its content (flex:none)', () => {
    render(<ProviderSetting providerId="conn-a" />)
    const configBody = screen.getByTestId('provider-config-body')
    expect(cssRulesFor(configBody)).toMatch(/flex:\s*none/)
  })
})
