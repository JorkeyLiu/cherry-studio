/**
 * PluginEngine characterization tests.
 *
 * Pin the observable lifecycle differences the existing pluginEngine suite
 * does not already cover: the three-path hook order with enforce/reject
 * interplay (including stream-only transform collection and context.model
 * publication), the image path never wrapping, the stream-only unresolved
 * guard, entry-model snapshot semantics, stream-handle timing, recursion
 * merging over the original params with middleware accumulation, and
 * onError replacement with sibling hooks. Basic single-path ordering,
 * direct-object bypass (text/image), and text middleware wrapping are left
 * to pluginEngine.test.ts.
 */

import type { ImageModelV3, LanguageModelV3 } from '@ai-sdk/provider'
import { createMockImageModel, createMockLanguageModel, createMockMiddleware } from '@test-utils'
import { wrapLanguageModel } from 'ai'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { RecursiveDepthError } from '../../errors'
import type { AiPlugin } from '../../plugins'
import { PluginEngine } from '../pluginEngine'

vi.mock('ai', async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>
  return {
    ...actual,
    // Return a fresh object so "the executor received the wrapped model"
    // is observable as non-identity with the resolved model, without
    // pinning any synthetic marker properties on the mock.
    wrapLanguageModel: vi.fn((config: any) => ({ ...config.model }))
  }
})

type PathKind = 'text' | 'image' | 'stream'

const PATH_KINDS: Array<{ kind: PathKind; modelId: string }> = [
  { kind: 'text', modelId: 'gpt-4' },
  { kind: 'image', modelId: 'dall-e-3' },
  { kind: 'stream', modelId: 'gpt-4' }
]

function resolvedModelFor(kind: PathKind, modelId: string): LanguageModelV3 | ImageModelV3 {
  return kind === 'image'
    ? createMockImageModel({ provider: 'openai', modelId })
    : createMockLanguageModel({ provider: 'openai', modelId })
}

function streamHandle() {
  return {
    textStream: (async function* () {
      yield 'chunk'
    })()
  }
}

function resultFor(kind: PathKind): any {
  return kind === 'image' ? { image: {} } : kind === 'stream' ? streamHandle() : { text: 'ok', finishReason: 'stop' }
}

function invokePath(engine: any, kind: PathKind, params: any, executor: any): Promise<any> {
  if (kind === 'text') return engine.executeWithPlugins('generateText', params, executor)
  if (kind === 'image') return engine.executeImageWithPlugins('generateImage', params, executor)
  return engine.executeStreamWithPlugins('streamText', params, executor)
}

function paramsFor(kind: PathKind, model: any): any {
  return kind === 'image' ? { model, prompt: 'orig' } : { model, messages: [{ role: 'user', content: 'hi' }] }
}

/** Await a promise expected to reject and return the rejection reason. */
async function captureError(promise: Promise<unknown>): Promise<any> {
  try {
    await promise
  } catch (error) {
    return error
  }
  throw new Error('expected the operation to reject, but it resolved')
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

// One macrotask turn drains the whole pending microtask queue, so gated
// hooks get every chance to progress without guessing a microtask count.
const flushEventLoop = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  vi.clearAllMocks()
})

describe('three-path lifecycle (table-driven)', () => {
  it.each(PATH_KINDS)(
    '$kind: configure -> start -> First resolve (enforce order, null skipped, winner stops) -> transformParams -> executor -> transformResult -> end; context.model differs only for stream',
    async ({ kind, modelId }) => {
      const events: string[] = []
      const resolved = resolvedModelFor(kind, modelId)
      const otherModel = resolvedModelFor(kind, modelId)
      const streamTransformSentinel = (() => undefined) as any
      let modelAtStart: any
      let modelAtTransform: any
      let endResult: any
      let executorModel: any
      let executorParams: any
      let executorStreamTransforms: any
      let sharedContext: any

      const lifecyclePlugin: AiPlugin<any, any> = {
        name: 'lifecycle',
        configureContext: async (context) => {
          events.push('configure')
          sharedContext = context
        },
        onRequestStart: async (context) => {
          events.push('start')
          modelAtStart = context.model
        },
        resolveModel: async (id) => {
          events.push('resolve')
          expect(id).toBe(modelId)
          return resolved as any
        },
        transformParams: async (_params, context) => {
          events.push('transformParams')
          modelAtTransform = context.model
          return { temperature: 0.7 }
        },
        transformResult: async (result) => {
          events.push('transformResult')
          return result
        },
        onRequestEnd: async (_context, result) => {
          events.push('end')
          endResult = result
        },
        onError: async () => {
          events.push('error')
        },
        transformStream: (() => {
          events.push('collectStream')
          return streamTransformSentinel
        }) as any
      }

      const preNullResolver: AiPlugin<any, any> = {
        name: 'pre-null-resolver',
        enforce: 'pre',
        resolveModel: async () => {
          events.push('resolve:pre-null')
          return null
        }
      }

      const postResolver: AiPlugin<any, any> = {
        name: 'post-resolver',
        enforce: 'post',
        resolveModel: async () => {
          events.push('resolve:post')
          return otherModel as any
        }
      }

      // Deliberately unordered registration: enforce must reorder to
      // pre-null -> lifecycle(normal) -> post, and First must stop at lifecycle.
      const engine = new PluginEngine('openai', [postResolver, lifecyclePlugin, preNullResolver])
      const executorResult = resultFor(kind)
      const executor = vi.fn((model: any, params: any, streamTransforms?: any) => {
        events.push('executor')
        executorModel = model
        executorParams = params
        executorStreamTransforms = streamTransforms
        return executorResult
      })

      const result = await invokePath(engine, kind, paramsFor(kind, modelId), executor)

      expect(events).toEqual([
        'configure',
        'start',
        'resolve:pre-null',
        'resolve',
        'transformParams',
        ...(kind === 'stream' ? ['collectStream'] : []),
        'executor',
        'transformResult',
        'end'
      ])
      // No middlewares were registered, so the executor receives the resolved
      // model itself on every path.
      expect(wrapLanguageModel).not.toHaveBeenCalled()
      expect(executorModel).toBe(resolved)
      expect(executorParams.model).toBe(modelId)
      expect(executorParams.temperature).toBe(0.7)
      if (kind === 'stream') {
        expect(executorStreamTransforms).toEqual([streamTransformSentinel])
      }

      expect(modelAtStart).toBe(modelId)
      // Stream replaces context.model with the resolved (unwrapped) object;
      // text/image keep the original string model in the shared context.
      const expectedContextModel = kind === 'stream' ? resolved : modelId
      expect(modelAtTransform).toBe(expectedContextModel)
      expect(sharedContext.model).toBe(expectedContextModel)

      // Result identity flows executor -> transformResult -> onRequestEnd -> caller.
      expect(endResult).toBe(executorResult)
      expect(result).toBe(executorResult)
    }
  )

  it.each(PATH_KINDS)(
    '$kind: object model bypasses resolveModel entirely and is kept as context.model',
    async ({ kind, modelId }) => {
      const directModel = resolvedModelFor(kind, modelId)
      const resolveSpy = vi.fn(async () => resolvedModelFor(kind, modelId))
      let modelAtTransform: any
      let executorModel: any
      let executorStreamTransforms: any
      let sharedContext: any

      const plugin: AiPlugin<any, any> = {
        name: 'direct-model',
        configureContext: async (context) => {
          sharedContext = context
        },
        resolveModel: resolveSpy as any,
        transformParams: async (params, context) => {
          modelAtTransform = context.model
          return params
        }
      }

      const engine = new PluginEngine('openai', [plugin])
      const executor = vi.fn((model: any, _params: any, streamTransforms?: any) => {
        executorModel = model
        executorStreamTransforms = streamTransforms
        return resultFor(kind)
      })

      await invokePath(engine, kind, paramsFor(kind, directModel), executor)

      expect(resolveSpy).not.toHaveBeenCalled()
      expect(wrapLanguageModel).not.toHaveBeenCalled()
      expect(executorModel).toBe(directModel)
      expect(modelAtTransform).toBe(directModel)
      expect(sharedContext.model).toBe(directModel)
      if (kind === 'stream') {
        expect(executorStreamTransforms).toEqual([])
      }
    }
  )
})

describe('middleware wrapping differences', () => {
  it.each(PATH_KINDS)('$kind: context.middlewares from configureContext', async ({ kind, modelId }) => {
    const middleware = createMockMiddleware()
    const resolved = resolvedModelFor(kind, modelId)
    let executorModel: any
    let sharedContext: any

    const plugin: AiPlugin<any, any> = {
      name: 'middleware-writer',
      configureContext: async (context) => {
        sharedContext = context
        context.middlewares!.push(middleware)
      },
      resolveModel: async () => resolved as any
    }

    const engine = new PluginEngine('openai', [plugin])
    const executor = vi.fn((model: any) => {
      executorModel = model
      return resultFor(kind)
    })

    await invokePath(engine, kind, paramsFor(kind, modelId), executor)

    // The middleware really is sitting in the shared context on every path.
    expect(sharedContext.middlewares).toHaveLength(1)
    expect(sharedContext.middlewares[0]).toBe(middleware)

    if (kind === 'image') {
      // Image path never wraps, even with middlewares present.
      expect(wrapLanguageModel).not.toHaveBeenCalled()
      expect(executorModel).toBe(resolved)
    } else {
      expect(wrapLanguageModel).toHaveBeenCalledTimes(1)
      expect(wrapLanguageModel).toHaveBeenCalledWith({ model: resolved, middleware: [middleware] })
      expect(executorModel).not.toBe(resolved)
    }
    // Stream publishes the resolved model into context.model before wrapping;
    // text/image keep the entry string model there.
    expect(sharedContext.model).toBe(kind === 'stream' ? resolved : modelId)
  })

  it('stream: unresolved (string) resolved model with middlewares hits the stream-only guard before wrapping', async () => {
    const middleware = createMockMiddleware()
    let errorFromHook: any
    let contextFromHook: any

    const writer: AiPlugin<any, any> = {
      name: 'middleware-writer',
      configureContext: async (context) => {
        context.middlewares!.push(middleware)
      },
      resolveModel: async () => 'unresolved-string' as any
    }
    const recorder: AiPlugin<any, any> = {
      name: 'error-recorder',
      onError: async (error, context) => {
        errorFromHook = error
        contextFromHook = context
      }
    }

    const engine = new PluginEngine('openai', [writer, recorder])
    const executor = vi.fn(() => streamHandle())

    const caught = await captureError(
      engine.executeStreamWithPlugins('streamText', { model: 'gpt-4', messages: [] } as any, executor as any)
    )

    expect(caught).toBeInstanceOf(Error)
    expect(caught.message).toContain('Model must be resolved before applying middlewares')
    expect(caught).toBe(errorFromHook)
    expect(contextFromHook.model).toBe('unresolved-string')
    expect(executor).not.toHaveBeenCalled()
    expect(wrapLanguageModel).not.toHaveBeenCalled()
  })
})

describe('stream handle timing', () => {
  it('transformResult/onRequestEnd run on the returned handle before any iteration; iteration errors never reach onError', async () => {
    const events: string[] = []
    const iterationError = new Error('iteration failed')
    let generatorStarted = false
    async function* gen() {
      generatorStarted = true
      yield 'chunk'
      throw iterationError
    }
    const handle: any = { textStream: gen() }
    const onErrorSpy = vi.fn(async () => {
      events.push('error')
    })

    const plugin: AiPlugin<any, any> = {
      name: 'stream-lifecycle',
      resolveModel: async () => createMockLanguageModel({ provider: 'openai', modelId: 'gpt-4' }),
      transformResult: async (result) => {
        events.push('transformResult')
        return result
      },
      onRequestEnd: async () => {
        events.push('end')
      },
      onError: onErrorSpy
    }

    const engine = new PluginEngine('openai', [plugin])
    // Synchronous executor: returns the handle without awaiting it.
    const executor = vi.fn(() => {
      events.push('executor')
      return handle
    })

    const result: any = await engine.executeStreamWithPlugins(
      'streamText',
      { model: 'gpt-4', messages: [] } as any,
      executor as any
    )

    expect(result).toBe(handle)
    expect(generatorStarted).toBe(false)
    expect(events).toEqual(['executor', 'transformResult', 'end'])
    expect(onErrorSpy).not.toHaveBeenCalled()

    let caught: any
    try {
      for await (const chunk of result.textStream) {
        void chunk
      }
    } catch (error) {
      caught = error
    }

    expect(caught).toBe(iterationError)
    expect(onErrorSpy).not.toHaveBeenCalled()
    expect(events).not.toContain('error')
  })

  it('executor result is not awaited before transformResult: a thenable handle reaches the hook raw', async () => {
    const events: string[] = []
    const innerHandle: any = streamHandle()
    let seenByTransform: any
    let seenByEnd: any

    const thenableHandle: any = {
      textStream: innerHandle.textStream,
      then(onFulfilled: (value: any) => void) {
        events.push('then')
        onFulfilled(innerHandle)
        return undefined
      }
    }

    const plugin: AiPlugin<any, any> = {
      name: 'thenable-stream',
      resolveModel: async () => createMockLanguageModel({ provider: 'openai', modelId: 'gpt-4' }),
      transformResult: async (result) => {
        events.push('transformResult')
        seenByTransform = result
        return result
      },
      onRequestEnd: async (_context, result) => {
        events.push('end')
        seenByEnd = result
      }
    }

    const engine = new PluginEngine('openai', [plugin])
    const executor = vi.fn(() => {
      events.push('executor')
      return thenableHandle
    })

    const result: any = await engine.executeStreamWithPlugins(
      'streamText',
      { model: 'gpt-4', messages: [] } as any,
      executor as any
    )

    // transformResult receives the raw executor return value (no await in between);
    // only the async transform chain adopts the thenable afterwards.
    expect(seenByTransform).toBe(thenableHandle)
    expect(result).toBe(innerHandle)
    expect(seenByEnd).toBe(innerHandle)
    expect(events).toEqual(['executor', 'transformResult', 'then', 'end'])
  })
})

describe('recursion', () => {
  it.each(PATH_KINDS)(
    '$kind: recursiveCall merges over the ORIGINAL params, rebinds (never restores) recursiveCall, restores only depth/isRecursiveCall, and reruns configureContext (middleware accumulation)',
    async ({ kind, modelId }) => {
      const resolved = resolvedModelFor(kind, modelId)
      const originalMessages = [{ role: 'user', content: 'orig' }]
      const transformedMessages = [{ role: 'user', content: 'transformed' }]
      const createdMiddlewares: any[] = []
      const configureDepths: number[] = []
      const recorderSeen: any[] = []
      const recursiverSeen: any = {}
      const executorDepths: number[] = []
      const executorModels: any[] = []
      let sharedContext: any

      const recorder: AiPlugin<any, any> = {
        name: 'recorder',
        enforce: 'pre',
        configureContext: async (context) => {
          sharedContext = context
          configureDepths.push(context.recursiveDepth)
          const middleware = createMockMiddleware()
          createdMiddlewares.push(middleware)
          context.middlewares!.push(middleware)
        },
        transformParams: async (params, context) => {
          recorderSeen.push({
            depth: context.recursiveDepth,
            messages: params.messages,
            temperature: params.temperature,
            prompt: params.prompt,
            size: params.size
          })
          return {}
        }
      }

      const transformer: AiPlugin<any, any> = {
        name: 'transformer',
        transformParams: async () =>
          kind === 'image'
            ? { prompt: 'transformed', size: '1024x1024' }
            : { messages: transformedMessages, temperature: 0.1 }
      }

      const recursiver: AiPlugin<any, any> = {
        name: 'recursiver',
        resolveModel: async () => resolved as any,
        transformParams: async (params, context) => {
          if (context.recursiveDepth === 0) {
            recursiverSeen.messages = params.messages
            recursiverSeen.temperature = params.temperature
            recursiverSeen.prompt = params.prompt
            recursiverSeen.size = params.size
            const fnBefore = context.recursiveCall
            await context.recursiveCall(
              kind === 'image' ? ({ prompt: 'recursive' } as any) : ({ temperature: 0.9 } as any)
            )
            // recursiveCall is rebound for the inner layer and is NOT
            // restored to the outer function afterwards. Assert only that
            // observable rebinding here, transiently — do not pin which
            // specific function instance the context retains afterwards.
            expect(context.recursiveCall).not.toBe(fnBefore)
            recursiverSeen.stateAfter = {
              depth: context.recursiveDepth,
              isRecursive: context.isRecursiveCall
            }
          }
          return {}
        }
      }

      const engine = new PluginEngine('openai', [transformer, recursiver, recorder])
      const executor = vi.fn((model: any) => {
        executorDepths.push(sharedContext.recursiveDepth)
        executorModels.push(model)
        return resultFor(kind)
      })

      const originalParams: any =
        kind === 'image'
          ? { model: modelId, prompt: 'orig' }
          : { model: modelId, messages: originalMessages, temperature: 1.1 }

      await invokePath(engine, kind, originalParams, executor)

      // configureContext reruns per layer; depths settle back to the outer values.
      expect(configureDepths).toEqual([0, 1])
      expect(executorDepths).toEqual([1, 0])
      expect(recursiverSeen.stateAfter).toEqual({ depth: 0, isRecursive: false })

      // The outer transformParams chain saw transformed values...
      if (kind === 'image') {
        expect(recursiverSeen.prompt).toBe('transformed')
        expect(recursiverSeen.size).toBe('1024x1024')
        // ...but the nested layer merged over the ORIGINAL params: the
        // transformed-only `size` is gone and the override wins wholesale.
        expect(recorderSeen[1].prompt).toBe('recursive')
        expect(recorderSeen[1].size).toBeUndefined()
        expect(recorderSeen[0].prompt).toBe('orig')
      } else {
        expect(recursiverSeen.messages).toBe(transformedMessages)
        expect(recursiverSeen.temperature).toBe(0.1)
        expect(recorderSeen[0].messages).toBe(originalMessages)
        expect(recorderSeen[0].temperature).toBe(1.1)
        // Nested params = {...originalParams, ...newParams}: original messages
        // array identity survives; transformed values do not leak in.
        expect(recorderSeen[1].messages).toBe(originalMessages)
        expect(recorderSeen[1].messages).not.toBe(transformedMessages)
        expect(recorderSeen[1].temperature).toBe(0.9)
      }

      expect(recorderSeen[0].depth).toBe(0)
      expect(recorderSeen[1].depth).toBe(1)
      // Shape only: the retained recursiveCall instance is an implementation
      // detail, not pinned here.
      expect(typeof sharedContext.recursiveCall).toBe('function')
      expect(sharedContext.recursiveDepth).toBe(0)
      expect(sharedContext.isRecursiveCall).toBe(false)

      // Middlewares accumulate in the one shared context across layers.
      expect(sharedContext.middlewares).toHaveLength(createdMiddlewares.length)
      createdMiddlewares.forEach((middleware, index) => {
        expect(sharedContext.middlewares[index]).toBe(middleware)
      })

      if (kind === 'image') {
        expect(wrapLanguageModel).not.toHaveBeenCalled()
        expect(executorModels[0]).toBe(resolved)
        expect(executorModels[1]).toBe(resolved)
      } else {
        // One wrap per layer, always over the same accumulating array.
        expect(wrapLanguageModel).toHaveBeenCalledTimes(2)
        for (const call of vi.mocked(wrapLanguageModel).mock.calls) {
          expect((call[0] as any).model).toBe(resolved)
          expect((call[0] as any).middleware).toBe(sharedContext.middlewares)
        }
        expect(executorModels[0]).not.toBe(resolved)
        expect(executorModels[1]).not.toBe(resolved)
      }
    }
  )

  it.each(PATH_KINDS)(
    '$kind: exceeding maxRecursiveDepth throws RecursiveDepthError; one onError per layer with the same instance; depth state unwound to 0/false',
    async ({ kind, modelId }) => {
      const resolved = resolvedModelFor(kind, modelId)
      const onErrorErrors: any[] = []
      let configureCount = 0
      let sharedContext: any

      const plugin: AiPlugin<any, any> = {
        name: 'infinite-recursion',
        configureContext: async (context) => {
          sharedContext = context
          configureCount++
          context.maxRecursiveDepth = 2
        },
        resolveModel: async () => resolved as any,
        transformParams: async (_params, context) => {
          await context.recursiveCall({})
          return {}
        },
        onError: async (error) => {
          onErrorErrors.push(error)
        }
      }

      const engine = new PluginEngine('openai', [plugin])
      const executor = vi.fn(() => resultFor(kind))

      const caught = await captureError(invokePath(engine, kind, paramsFor(kind, modelId), executor))

      expect(caught).toBeInstanceOf(RecursiveDepthError)
      // Layers at depth 0, 1, 2 each configured and each reported the error.
      expect(configureCount).toBe(3)
      expect(executor).not.toHaveBeenCalled()
      expect(onErrorErrors).toHaveLength(3)
      expect(onErrorErrors.every((error) => error === caught)).toBe(true)
      expect(sharedContext.recursiveDepth).toBe(0)
      expect(sharedContext.isRecursiveCall).toBe(false)
      expect(sharedContext.maxRecursiveDepth).toBe(2)
    }
  )
})

describe('error replacement', () => {
  it.each(PATH_KINDS)(
    '$kind: a throwing onError replaces the original error (identity), while sibling onError hooks still run',
    async ({ kind, modelId }) => {
      const resolved = resolvedModelFor(kind, modelId)
      const originalError = new Error('original failure')
      const handlerError = new Error('handler failure')
      let seenByThrower: any
      const onRequestEndSpy = vi.fn()

      const thrower: AiPlugin<any, any> = {
        name: 'throwing-handler',
        resolveModel: async () => resolved as any,
        onError: async (error) => {
          seenByThrower = error
          throw handlerError
        }
      }
      const recorderOnError = vi.fn(async () => {})
      const recorder: AiPlugin<any, any> = { name: 'recorder', onError: recorderOnError }
      const endPlugin: AiPlugin<any, any> = { name: 'end-spy', onRequestEnd: onRequestEndSpy }

      const engine = new PluginEngine('openai', [thrower, recorder, endPlugin])
      const executor = vi.fn(
        kind === 'stream'
          ? () => {
              throw originalError
            }
          : async () => {
              throw originalError
            }
      )

      const caught = await captureError(invokePath(engine, kind, paramsFor(kind, modelId), executor))

      expect(caught).toBe(handlerError)
      expect(seenByThrower).toBe(originalError)
      expect(recorderOnError).toHaveBeenCalledTimes(1)
      expect((recorderOnError.mock.calls[0] as any)[0]).toBe(originalError)
      expect(onRequestEndSpy).not.toHaveBeenCalled()
    }
  )
})

describe('hook parallelism semantics', () => {
  it('configureContext is sequential (awaited per plugin) while onRequestStart hooks are invoked in parallel (Promise.all)', async () => {
    const events: string[] = []
    const configureGate = deferred()
    const startGate = deferred()

    const pluginA: AiPlugin<any, any> = {
      name: 'a',
      configureContext: async () => {
        events.push('a:configure:start')
        await configureGate.promise
        events.push('a:configure:end')
      },
      onRequestStart: async () => {
        events.push('a:start:start')
        await startGate.promise
        events.push('a:start:end')
      },
      resolveModel: async () => {
        events.push('resolve')
        return createMockLanguageModel({ provider: 'openai', modelId: 'gpt-4' })
      }
    }
    const pluginB: AiPlugin<any, any> = {
      name: 'b',
      configureContext: async () => {
        events.push('b:configure')
      },
      onRequestStart: async () => {
        events.push('b:start')
      }
    }

    const engine = new PluginEngine('openai', [pluginA, pluginB])
    const executor = vi.fn(async () => {
      events.push('executor')
      return { text: 'ok' }
    })

    const promise = engine.executeWithPlugins('generateText', { model: 'gpt-4', messages: [] } as any, executor as any)
    // Avoid an unhandled rejection if an assertion below fails mid-flight.
    void promise.catch(() => {})

    try {
      await vi.waitFor(() => expect(events).toContain('a:configure:start'))
      await flushEventLoop()
      // Sequential configure: B has not run while A is still configuring.
      expect(events).toEqual(['a:configure:start'])

      configureGate.resolve()
      await vi.waitFor(() => expect(events).toContain('b:start'))
      // Parallel start: B ran to completion while A was still pending,
      // and resolution has not begun (Promise.all still outstanding).
      expect(events).toContain('a:start:start')
      expect(events).not.toContain('a:start:end')
      expect(events).not.toContain('resolve')
      expect(events.indexOf('b:configure')).toBeLessThan(events.indexOf('a:start:start'))

      startGate.resolve()
      await promise
      expect(events.indexOf('a:start:end')).toBeLessThan(events.indexOf('resolve'))
      expect(events.indexOf('resolve')).toBeLessThan(events.indexOf('executor'))
      expect(executor).toHaveBeenCalledTimes(1)
    } finally {
      configureGate.resolve()
      startGate.resolve()
    }
  })
})

describe('stream context.model publication uses the entry model snapshot', () => {
  // Bidirectional: in both directions the publish/resolve decision follows
  // the entry snapshot, not the model a configureContext hook mutated in.
  it.each([
    {
      title:
        'initial string model mutated to an object by configureContext still resolves and publishes the resolved model',
      entry: 'string' as const,
      mutatedTo: 'object' as const
    },
    {
      title:
        'initial object model mutated to a string by configureContext does not resolve and keeps the original object as context.model',
      entry: 'object' as const,
      mutatedTo: 'string' as const
    }
  ])('$title', async ({ entry, mutatedTo }) => {
    const resolved = createMockLanguageModel({ provider: 'openai', modelId: 'gpt-4' })
    const objectModel = createMockLanguageModel({
      provider: 'openai',
      modelId: entry === 'string' ? 'stand-in' : 'gpt-4'
    })
    const entryModel: any = entry === 'string' ? 'gpt-4' : objectModel
    const mutatedModel: any = mutatedTo === 'string' ? 'gpt-4' : objectModel
    const resolveSpy = vi.fn(async () => resolved)
    let sharedContext: any
    let modelAtTransform: any
    let executorModel: any

    const mutator: AiPlugin<any, any> = {
      name: 'model-mutator',
      configureContext: async (context) => {
        sharedContext = context
        // originalParams aliases params on entry, so this mutates params.model in place.
        context.originalParams.model = mutatedModel
      },
      resolveModel: resolveSpy as any,
      transformParams: async (params, context) => {
        modelAtTransform = context.model
        return params
      }
    }

    const engine = new PluginEngine('openai', [mutator])
    const executor = vi.fn((model: any) => {
      executorModel = model
      return streamHandle()
    })
    const params: any = { model: entryModel, messages: [] }

    await engine.executeStreamWithPlugins('streamText', params, executor as any)

    // The in-place mutation really happened before resolution.
    expect(params.model).toBe(mutatedModel)
    if (entry === 'string') {
      // Resolution is decided by the entry snapshot, not the mutated params.model.
      expect(resolveSpy).toHaveBeenCalledTimes(1)
      expect((resolveSpy.mock.calls[0] as any)[0]).toBe('gpt-4')
      expect(executorModel).toBe(resolved)
      expect(modelAtTransform).toBe(resolved)
      expect(sharedContext.model).toBe(resolved)
    } else {
      expect(resolveSpy).not.toHaveBeenCalled()
      expect(executorModel).toBe(objectModel)
      expect(modelAtTransform).toBe(objectModel)
      expect(sharedContext.model).toBe(objectModel)
    }
  })
})
