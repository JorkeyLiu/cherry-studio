import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  applyNodeProxyFromEnvironment,
  buildNodeProxyEnvironment,
  getNodeProxyConfigFromEnvironment,
  getProxyEnvironment,
  getProxyProtocol,
  ProxyBypassRuleMatcher
} from '../proxy/nodeProxy'

const { mockGetSystemProxy, mockSessionSetProxy } = vi.hoisted(() => ({
  mockGetSystemProxy: vi.fn(),
  mockSessionSetProxy: vi.fn()
}))

vi.mock('electron', () => ({
  app: { setProxy: vi.fn() },
  session: {
    defaultSession: { setProxy: mockSessionSetProxy },
    fromPartition: () => ({ setProxy: mockSessionSetProxy })
  }
}))

vi.mock('os-proxy-config', () => ({
  getSystemProxy: mockGetSystemProxy
}))

vi.mock('@logger', () => ({
  loggerService: {
    withContext: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() })
  }
}))

import { proxyConfigKey, ProxyManager } from '../ProxyManager'

describe('ProxyManager - bypass evaluation', () => {
  let matcher: ProxyBypassRuleMatcher

  const updateByPassRules = (rules: string[]) => matcher.updateByPassRules(rules)
  const isByPass = (url: string) => matcher.isByPass(url)

  beforeEach(() => {
    matcher = new ProxyBypassRuleMatcher()
  })

  it('matches simple hostname patterns', () => {
    updateByPassRules(['foobar.com'])
    expect(isByPass('http://foobar.com')).toBe(true)
    expect(isByPass('http://www.foobar.com')).toBe(false)

    updateByPassRules(['*.foobar.com'])
    expect(isByPass('http://api.foobar.com')).toBe(true)
    expect(isByPass('http://foobar.com')).toBe(true)
    expect(isByPass('http://foobar.org')).toBe(false)

    updateByPassRules(['*foobar.com'])
    expect(isByPass('http://devfoobar.com')).toBe(true)
    expect(isByPass('http://foobar.com')).toBe(true)
    expect(isByPass('http://foobar.company')).toBe(false)
  })

  it('matches hostname patterns with scheme and port qualifiers', () => {
    updateByPassRules(['https://secure.example.com'])
    expect(isByPass('https://secure.example.com')).toBe(true)
    expect(isByPass('https://secure.example.com:443/home')).toBe(true)
    expect(isByPass('http://secure.example.com')).toBe(false)

    updateByPassRules(['https://secure.example.com:8443'])
    expect(isByPass('https://secure.example.com:8443')).toBe(true)
    expect(isByPass('https://secure.example.com')).toBe(false)
    expect(isByPass('https://secure.example.com:443')).toBe(false)

    updateByPassRules(['https://x.*.y.com:99'])
    expect(isByPass('https://x.api.y.com:99')).toBe(true)
    expect(isByPass('https://x.api.y.com')).toBe(false)
    expect(isByPass('http://x.api.y.com:99')).toBe(false)
  })

  it('matches domain suffix patterns with leading dot', () => {
    updateByPassRules(['.example.com'])
    expect(isByPass('https://example.com')).toBe(true)
    expect(isByPass('https://api.example.com')).toBe(true)
    expect(isByPass('https://deep.api.example.com')).toBe(true)
    expect(isByPass('https://example.org')).toBe(false)

    updateByPassRules(['.com'])
    expect(isByPass('https://anything.com')).toBe(true)
    expect(isByPass('https://example.org')).toBe(false)

    updateByPassRules(['http://.google.com'])
    expect(isByPass('http://maps.google.com')).toBe(true)
    expect(isByPass('https://maps.google.com')).toBe(false)
  })

  it('matches IP literals, CIDR ranges, and wildcard IPs', () => {
    updateByPassRules(['127.0.0.1', '[::1]', '192.168.1.0/24', 'fefe:13::abc/33', '192.168.*.*'])

    expect(isByPass('http://127.0.0.1')).toBe(true)
    expect(isByPass('http://[::1]')).toBe(true)
    expect(isByPass('http://192.168.1.55')).toBe(true)
    expect(isByPass('http://192.168.200.200')).toBe(true)
    expect(isByPass('http://192.169.1.1')).toBe(false)
    expect(isByPass('http://[fefe:13::abc]')).toBe(true)
  })

  it('matches CIDR ranges specified with IPv6 prefix lengths', () => {
    updateByPassRules(['[2001:db8::1]', '2001:db8::/32'])

    expect(isByPass('http://[2001:db8::1]')).toBe(true)
    expect(isByPass('http://[2001:db8:0:0:0:0:0:ffff]')).toBe(true)
    expect(isByPass('http://[2001:db9::1]')).toBe(false)
  })

  it('matches local addresses when <local> keyword is provided', () => {
    updateByPassRules(['<local>'])

    expect(isByPass('http://localhost')).toBe(true)
    expect(isByPass('http://127.0.0.1')).toBe(true)
    expect(isByPass('http://[::1]')).toBe(true)
    expect(isByPass('http://dev.localdomain')).toBe(false)
  })

  it('exports standard HTTP proxy env vars for http proxies', () => {
    const env = buildNodeProxyEnvironment({
      proxyRules: 'http://127.0.0.1:7890',
      proxyBypassRules: 'localhost,*.local'
    })

    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.http_proxy).toBe('http://127.0.0.1:7890')
    expect(env.https_proxy).toBe('http://127.0.0.1:7890')
    expect(env.ALL_PROXY).toBe('http://127.0.0.1:7890')
    expect(env.NO_PROXY).toBe('localhost,*.local')
    expect(env.no_proxy).toBe('localhost,*.local')
  })

  it('exports only socks-compatible env vars for socks proxies', () => {
    const env = buildNodeProxyEnvironment({
      proxyRules: 'socks5://127.0.0.1:6153',
      proxyBypassRules: 'localhost,*.local'
    })

    expect(env.SOCKS_PROXY).toBe('socks5://127.0.0.1:6153')
    expect(env.socks_proxy).toBe('socks5://127.0.0.1:6153')
    expect(env.ALL_PROXY).toBe('socks5://127.0.0.1:6153')
    expect(env.all_proxy).toBe('socks5://127.0.0.1:6153')
    expect(env.HTTP_PROXY).toBeUndefined()
    expect(env.HTTPS_PROXY).toBeUndefined()
    expect(env.http_proxy).toBeUndefined()
    expect(env.https_proxy).toBeUndefined()
    expect(env.NO_PROXY).toBe('localhost,*.local')
    expect(env.no_proxy).toBe('localhost,*.local')
  })

  it('returns empty env when proxy rules are missing', () => {
    expect(buildNodeProxyEnvironment({})).toEqual({})
  })

  it('omits no_proxy env vars when bypass rules are missing', () => {
    const env = buildNodeProxyEnvironment({
      proxyRules: 'http://127.0.0.1:7890'
    })

    expect(env.NO_PROXY).toBeUndefined()
    expect(env.no_proxy).toBeUndefined()
  })

  it('returns false when bootstrap env has no proxy rules', () => {
    expect(applyNodeProxyFromEnvironment({})).toBe(false)
  })

  it('returns null for invalid proxy urls when detecting protocol', () => {
    expect(getProxyProtocol('127.0.0.1:7890')).toBe(null)
  })

  it('extracts only proxy-related env vars', () => {
    expect(
      getProxyEnvironment({
        HTTP_PROXY: 'http://127.0.0.1:7890',
        NO_PROXY: 'localhost',
        PATH: '/usr/bin'
      })
    ).toEqual({
      HTTP_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost'
    })
  })

  it('derives proxy config from standard proxy env vars', () => {
    expect(
      getNodeProxyConfigFromEnvironment({
        ALL_PROXY: 'socks5://127.0.0.1:6153',
        NO_PROXY: 'localhost'
      })
    ).toEqual({
      proxyRules: 'socks5://127.0.0.1:6153',
      proxyBypassRules: 'localhost'
    })
  })
})

describe('ProxyManager onProxyApplied hook', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('notifies once per successful explicit configuration with the effective key, and stays silent on rejection', async () => {
    const manager = new ProxyManager()
    const listener = vi.fn()
    manager.onProxyApplied(listener)

    await manager.configureProxy({
      mode: 'fixed_servers',
      proxyRules: 'http://proxy.example:8080',
      proxyBypassRules: '<local>'
    })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith('fixed_servers:http://proxy.example:8080:<local>', {
      mode: 'fixed_servers',
      proxyRules: 'http://proxy.example:8080',
      proxyBypassRules: '<local>'
    })

    // Repeat of the same effective config notifies with the same key;
    // downstream dedupe owns the one-recovery-per-key policy.
    await manager.configureProxy({
      mode: 'fixed_servers',
      proxyRules: 'http://proxy.example:8080',
      proxyBypassRules: '<local>'
    })
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener.mock.calls[1][0]).toBe(listener.mock.calls[0][0])

    mockGetSystemProxy.mockRejectedValue(new Error('os proxy unreadable'))
    await expect(manager.configureProxy({ mode: 'system' })).rejects.toThrow('os proxy unreadable')
    expect(listener).toHaveBeenCalledTimes(2)
  })

  it('a throwing listener never breaks proxy application or other listeners', async () => {
    const manager = new ProxyManager()
    const good = vi.fn()
    manager.onProxyApplied(() => {
      throw new Error('listener down')
    })
    manager.onProxyApplied(good)
    await expect(manager.configureProxy({ mode: 'direct' })).resolves.toBeUndefined()
    expect(good).toHaveBeenCalledTimes(1)
    expect(good.mock.calls[0][0]).toBe('direct::')
  })

  it('supports unsubscribe', async () => {
    const manager = new ProxyManager()
    const listener = vi.fn()
    const unsubscribe = manager.onProxyApplied(listener)
    unsubscribe()
    await manager.configureProxy({ mode: 'direct' })
    expect(listener).not.toHaveBeenCalled()
  })

  it('the 60s system-proxy monitor notifies on effective change only, with the resolved key', async () => {
    vi.useFakeTimers()
    const manager = new ProxyManager()
    const listener = vi.fn()
    manager.onProxyApplied(listener)
    mockGetSystemProxy.mockResolvedValue({ proxyUrl: 'http://sys-proxy.example:3128', noProxy: ['localhost'] })

    await manager.configureProxy({ mode: 'system' })
    expect(listener).toHaveBeenCalledTimes(1)
    expect(listener).toHaveBeenCalledWith('system:http://sys-proxy.example:3128:localhost', {
      mode: 'system',
      proxyRules: 'http://sys-proxy.example:3128',
      proxyBypassRules: 'localhost'
    })

    // Unchanged tick: no re-application, no notification.
    await vi.advanceTimersByTimeAsync(60_000)
    expect(listener).toHaveBeenCalledTimes(1)

    // Effective system proxy change: monitor applies and notifies once.
    mockGetSystemProxy.mockResolvedValue({ proxyUrl: 'http://other-proxy.example:3129', noProxy: ['localhost'] })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(listener).toHaveBeenCalledTimes(2)
    expect(listener.mock.calls[1][0]).toBe('system:http://other-proxy.example:3129:localhost')
    expect(
      proxyConfigKey({ mode: 'system', proxyRules: 'http://other-proxy.example:3129', proxyBypassRules: 'localhost' })
    ).toBe('system:http://other-proxy.example:3129:localhost')
  })
})
