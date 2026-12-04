import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// 可控 Worker：测试手动投递响应，从而精确控制 init/highlight 的时序。
const { MockWorker } = vi.hoisted(() => {
  class MockWorker {
    static instances: MockWorker[] = []
    onmessage: ((event: MessageEvent) => void) | null = null
    posted: any[] = []
    terminated = false

    constructor() {
      MockWorker.instances.push(this)
    }

    postMessage(message: any) {
      if (this.terminated) throw new Error('Worker already terminated')
      this.posted.push(message)
    }

    terminate() {
      this.terminated = true
    }

    respond(data: any) {
      this.onmessage?.({ data } as MessageEvent)
    }
  }

  return { MockWorker }
})

// 与 Vite 的 ?worker 模块约定一致：mock 的默认导出就是 Worker 构造函数。
vi.mock('../../workers/shiki-stream.worker?worker', () => ({ default: MockWorker }))

import { shikiStreamService } from '../ShikiStreamService'

const language = 'typescript'
const theme = 'one-light'
const callerId = 'lifecycle-caller'

const service = shikiStreamService as any

// 冲刷微任务：动态 import、等待响应和 fallback 都经由 promise 链推进。
const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve()
}

const lastWorker = () => MockWorker.instances[MockWorker.instances.length - 1]

const initializeWorker = async () => {
  const initPromise = service.initWorker()
  await flush()
  const worker = lastWorker()
  worker.respond({ id: worker.posted[0].id, type: 'init-result', result: { success: true } })
  await initPromise
  return worker
}

describe('ShikiStreamService worker lifecycle', () => {
  beforeEach(() => {
    shikiStreamService.dispose()
    MockWorker.instances.length = 0
  })

  afterEach(() => {
    shikiStreamService.dispose()
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('initializes the worker and resolves a highlight response', async () => {
    const resultPromise = shikiStreamService.highlightCodeChunk('const x = 1;', language, theme, callerId)
    await flush()

    const worker = lastWorker()
    expect(worker.posted[0]).toMatchObject({ type: 'init' })
    worker.respond({ id: worker.posted[0].id, type: 'init-result', result: { success: true } })
    await flush()

    expect(worker.posted[1]).toMatchObject({ type: 'highlight', callerId })
    const tokens = [[{ content: 'const x = 1;', color: '#000000', offset: 0 }]]
    worker.respond({ id: worker.posted[1].id, type: 'highlight-result', result: { lines: tokens, recall: 0 } })

    await expect(resultPromise).resolves.toEqual({ lines: tokens, recall: 0 })
  })

  it('settles pending requests and clears their timeout on dispose', async () => {
    vi.useFakeTimers()
    const worker = await initializeWorker()
    const fallback = vi.spyOn(service, 'highlightWithMainThread').mockResolvedValue({ lines: [], recall: 0 })
    const pendingCaller = 'pending-caller'

    const pending = shikiStreamService.highlightCodeChunk('const y = 2;', language, theme, pendingCaller)
    void pending.catch(() => {})
    await flush()
    expect(worker.posted[worker.posted.length - 1]).toMatchObject({ type: 'highlight', callerId: pendingCaller })

    shikiStreamService.dispose()
    await flush()

    // 挂起的调用立即结清，没有残留的 10 秒超时 timer
    expect(fallback).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(0)
    expect(service.pendingRequests.size).toBe(0)

    // 推进超过默认超时时间也不会出现假超时导致的降级
    await vi.advanceTimersByTimeAsync(10000)
    expect(service.workerDegradationCache.has(pendingCaller)).toBe(false)
    await expect(pending).resolves.toEqual({ lines: [], recall: 0 })
  })

  it('does not create a worker when disposed during the dynamic import', async () => {
    vi.useFakeTimers()
    const fallback = vi.spyOn(service, 'highlightWithMainThread').mockResolvedValue({ lines: [], recall: 0 })

    const promise = shikiStreamService.highlightCodeChunk('const x = 1;', language, theme, callerId)
    void promise.catch(() => {})
    // 动态 import 还未完成
    shikiStreamService.dispose()
    await flush()

    expect(MockWorker.instances).toHaveLength(0)
    expect(service.worker).toBeNull()
    expect(service.workerInitPromise).toBeNull()
    await expect(promise).resolves.toEqual({ lines: [], recall: 0 })
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it('settles the init request immediately when disposed while waiting for the init response', async () => {
    vi.useFakeTimers()
    const fallback = vi.spyOn(service, 'highlightWithMainThread').mockResolvedValue({ lines: [], recall: 0 })

    const promise = shikiStreamService.highlightCodeChunk('const x = 1;', language, theme, callerId)
    void promise.catch(() => {})
    await flush()

    const worker = lastWorker()
    expect(worker.posted[0]).toMatchObject({ type: 'init' })
    expect(vi.getTimerCount()).toBe(1)

    shikiStreamService.dispose()
    await flush()

    expect(worker.terminated).toBe(true)
    expect(service.worker).toBeNull()
    expect(service.workerInitRetryCount).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    await expect(promise).resolves.toEqual({ lines: [], recall: 0 })
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it('keeps a new session isolated from a stale session response, timeout and failure', async () => {
    vi.useFakeTimers()
    const fallback = vi.spyOn(service, 'highlightWithMainThread').mockResolvedValue({ lines: [], recall: 0 })

    // 旧会话：init 等待响应中
    const stalePromise = shikiStreamService.highlightCodeChunk('stale', language, theme, 'stale-caller')
    void stalePromise.catch(() => {})
    await flush()
    const staleWorker = lastWorker()
    const staleOnMessage = staleWorker.onmessage
    expect(staleWorker.posted[0]).toMatchObject({ type: 'init' })

    shikiStreamService.dispose()

    // 新会话
    const freshPromise = shikiStreamService.highlightCodeChunk('fresh', language, theme, 'fresh-caller')
    void freshPromise.catch(() => {})
    await flush()
    const freshWorker = lastWorker()
    expect(freshWorker).not.toBe(staleWorker)
    freshWorker.respond({ id: freshWorker.posted[0].id, type: 'init-result', result: { success: true } })
    await flush()
    expect(freshWorker.posted[1]).toMatchObject({ type: 'highlight', callerId: 'fresh-caller' })

    // 旧会话的迟到响应/失败：即使 id 与新会话请求相同也不得影响新会话
    staleOnMessage?.({ data: { id: freshWorker.posted[1].id, type: 'error', error: 'stale failure' } } as MessageEvent)
    // 旧会话的 timer 已清除：推进 10 秒不应触发任何旧超时
    await vi.advanceTimersByTimeAsync(10000)

    expect(freshWorker.terminated).toBe(false)
    expect(service.worker).toBe(freshWorker)
    expect(service.workerInitRetryCount).toBe(0)

    const tokens = [[{ content: 'fresh', color: '#000000', offset: 0 }]]
    freshWorker.respond({
      id: freshWorker.posted[1].id,
      type: 'highlight-result',
      result: { lines: tokens, recall: 0 }
    })
    await expect(freshPromise).resolves.toEqual({ lines: tokens, recall: 0 })
    await expect(stalePromise).resolves.toEqual({ lines: [], recall: 0 })
    expect(fallback).toHaveBeenCalledTimes(1)
  })

  it('falls back to the main thread when the real init request times out', async () => {
    vi.useFakeTimers()
    const fallback = vi.spyOn(service, 'highlightWithMainThread').mockResolvedValue({ lines: [], recall: 0 })

    const promise = shikiStreamService.highlightCodeChunk('const x = 1;', language, theme, callerId)
    await flush()
    const worker = lastWorker()

    await vi.advanceTimersByTimeAsync(5000)

    await expect(promise).resolves.toEqual({ lines: [], recall: 0 })
    expect(worker.terminated).toBe(true)
    expect(service.worker).toBeNull()
    expect(service.workerInitRetryCount).toBe(1)
    expect(fallback).toHaveBeenCalledTimes(1)
  })
})
