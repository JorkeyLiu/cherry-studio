import { loggerService } from '@logger'
import type { ProxyConfig } from 'electron'
import { app, session } from 'electron'
import { getSystemProxy } from 'os-proxy-config'

import { NodeProxyController } from './proxy/nodeProxy'

const logger = loggerService.withContext('ProxyManager')

/** Listener invoked after a proxy configuration is successfully applied. */
export type ProxyAppliedListener = (proxyKey: string, config: ProxyConfig) => void

/**
 * Effective-config identity for change detection: mode plus the resolved
 * rules. For `system` mode the resolved config carries the OS proxy rules,
 * so an unchanged system proxy repeats share a key while any effective
 * change (explicit or monitor-detected) earns a new one.
 */
export function proxyConfigKey(config: ProxyConfig): string {
  return `${config.mode}:${config.proxyRules ?? ''}:${config.proxyBypassRules ?? ''}`
}

export class ProxyManager {
  private config: ProxyConfig = { mode: 'direct' }
  private systemProxyInterval: NodeJS.Timeout | null = null
  private isSettingProxy = false
  private nodeProxyController = new NodeProxyController(logger)
  private readonly proxyAppliedListeners = new Set<ProxyAppliedListener>()

  /**
   * Subscribe to successful proxy applications. Every successful
   * `configureProxy` — explicit IPC configuration and the 60s system-proxy
   * monitor alike — notifies through this one hook exactly once, after the
   * effective config is stored. Returns an unsubscribe function.
   */
  onProxyApplied(listener: ProxyAppliedListener): () => void {
    this.proxyAppliedListeners.add(listener)
    return () => {
      this.proxyAppliedListeners.delete(listener)
    }
  }

  private notifyProxyApplied(config: ProxyConfig): void {
    const key = proxyConfigKey(config)
    for (const listener of [...this.proxyAppliedListeners]) {
      try {
        listener(key, { ...config })
      } catch (error) {
        logger.warn('proxy-applied listener failed; proxy stays applied', error as Error)
      }
    }
  }

  private async monitorSystemProxy(): Promise<void> {
    this.clearSystemProxyMonitor()
    this.systemProxyInterval = setInterval(async () => {
      const currentProxy = await getSystemProxy()
      if (
        currentProxy?.proxyUrl.toLowerCase() === this.config?.proxyRules &&
        currentProxy?.noProxy.join(',').toLowerCase() === this.config?.proxyBypassRules?.toLowerCase()
      ) {
        return
      }

      logger.info(
        `system proxy changed: ${currentProxy?.proxyUrl}, this.config.proxyRules: ${this.config.proxyRules}, this.config.proxyBypassRules: ${this.config.proxyBypassRules}`
      )
      await this.configureProxy({
        mode: 'system',
        proxyRules: currentProxy?.proxyUrl.toLowerCase(),
        proxyBypassRules: currentProxy?.noProxy.join(',')
      })
    }, 1000 * 60)
  }

  private clearSystemProxyMonitor(): void {
    if (this.systemProxyInterval) {
      clearInterval(this.systemProxyInterval)
      this.systemProxyInterval = null
    }
  }

  async configureProxy(config: ProxyConfig): Promise<void> {
    logger.info(`configureProxy: ${config?.mode} ${config?.proxyRules} ${config?.proxyBypassRules}`)

    if (this.isSettingProxy) {
      return
    }

    this.isSettingProxy = true

    try {
      this.clearSystemProxyMonitor()
      if (config.mode === 'system') {
        const currentProxy = await getSystemProxy()
        if (currentProxy) {
          logger.info(`current system proxy: ${currentProxy.proxyUrl}, bypass rules: ${currentProxy.noProxy.join(',')}`)
          config.proxyRules = currentProxy.proxyUrl.toLowerCase()
          config.proxyBypassRules = currentProxy.noProxy.join(',')
        }
        void this.monitorSystemProxy()
      }

      this.setGlobalProxy(config)
      this.config = config
      // Successful application only: explicit configuration and monitor
      // changes converge here, once per applied effective config. A
      // rejected configuration (throw below) never notifies.
      this.notifyProxyApplied(config)
    } catch (error) {
      logger.error('Failed to config proxy:', error as Error)
      throw error
    } finally {
      this.isSettingProxy = false
    }
  }

  private setGlobalProxy(config: ProxyConfig) {
    this.nodeProxyController.configure({
      proxyRules: config.mode === 'direct' ? undefined : config.proxyRules,
      proxyBypassRules: config.proxyBypassRules
    })
    void this.setSessionsProxy(config)
  }

  private async setSessionsProxy(config: ProxyConfig): Promise<void> {
    const sessions = [session.defaultSession, session.fromPartition('persist:webview')]
    await Promise.all(sessions.map((session) => session.setProxy(config)))

    void app.setProxy(config)
  }
}

export const proxyManager = new ProxyManager()
