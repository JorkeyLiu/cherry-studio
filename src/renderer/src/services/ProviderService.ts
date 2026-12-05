import { getStoreProviders } from '@renderer/hooks/useStore'
import type { Model } from '@renderer/types'
import { getFancyProviderName } from '@renderer/utils'

import { findOwningProvider } from './exactProviderResolver'

export function getProviderName(model?: Model) {
  const provider = findOwningProvider(model, getStoreProviders())

  if (!provider) {
    return ''
  }

  return getFancyProviderName(provider)
}

export function getProviderNameById(pid: string) {
  const provider = getStoreProviders().find((p) => p.id === pid)
  if (provider) {
    return getFancyProviderName(provider)
  } else {
    return 'Unknown Provider'
  }
}

export function getProviderById(id: string) {
  return getStoreProviders().find((p) => p.id === id)
}
