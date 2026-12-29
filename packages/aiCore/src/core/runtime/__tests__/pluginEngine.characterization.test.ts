/**
 * PluginEngine characterization tests.
 *
 * These pin the current observable lifecycle of the three execution paths
 * (text / image / stream) before any lifecycle extraction: hook order,
 * model resolution and context.model identity, middleware wrapping,
 * recursion rebinding, stream-handle timing, and error propagation.
 * They deliberately cover only behavior the existing pluginEngine /
 * runtime suites do not already pin.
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
    wrapLanguageModel: vi.fn((config: any) => ({
      ...config.model,
      _middlewareApplied: true,
      _wrappedFrom: config.model,
      _appliedMiddlewares: config.middleware
    }))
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

function invokePath(engine: any, kind: PathKind, params: any, executor: any): Promise<any> {
  if (kind === 'text') return engine.executeWithPlugins('generateText', params, executor)
  if (kind === 'image') return engine.executeImageWithPlugins('generateImage', params, executor)
  return engine.executeStreamWithPlugins('streamText', params, executor)
}

function paramsFor(kind: PathKind, model: any): any {
  return kind === 'image' ? { model, prompt: 'orig' } : { model, messages: [{ role: 'user', content: 'hi' }] }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

async function flushMicrotasks(times = 20) {
  for (let i = 0; i < times; i++) {
    await Promise.resolve()
  }
}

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
      const contexts: any[] = []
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
          contexts.push(context)
          sharedContext = context
        },
        onRequestStart: async (context) => {
          events.push('start')
          modelAtStart = context.model
          contexts.push(context)
        },
        resolveModel: async (id, context) => {
          events.push('resolve')
          expect(id).toBe(modelId)
          contexts.push(context)
          return resolved as any
        },
        transformParams: async (_params, context) => {
          events.push('transformParams')
          modelAtTransform = context.model
          contexts.push(context)
          return { temperature: 0.7 }
        },
        transformResult: async (result) => {
          events.push('transformResult')
          return result
        },
        onRequestEnd: async (context, result) => {
          events.push('end')
          endResult = result
          contexts.push(context)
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

      const executorResult: any =
        kind === 'image'
          ? { image: { base64: 'x', uint8Array: new Uint8Array(), mimeType: 'image/png' } }
          : kind === 'stream'
            ? {
                textStream: (async function* () {
                  yield 'chunk'
                })()
              }
            : { text: 'hello', finishReason: 'stop' }

      const executor = vi.fn((model: any, params: any, streamTransforms?: any) => {
        events.push('executor')
        executorModel = model
        executorParams = params
        executorStreamTransforms = streamTransforms
        return executorResult
      })

      const result = await invokePath(engine, kind, paramsFor(kind, modelId), executor)

      expect(events).toEqual(
        kind === 'stream'
          ? [
              'configure',
              'start',
              'resolve:pre-null',
              'resolve',
              'transformParams',
              'collectStream',
              'executor',
              'transformResult',
              'end'
            ]
          : [
              'configure',
              'start',
              'resolve:pre-null',
              'resolve',
              'transformParams',
              'executor',
              'transformResult',
              'end'
            ]
      )
      // No middlewares were registered, so the executor receives the resolved
      // model itself on every path.
      expect(wrapLanguageModel).not.toHaveBeenCalled()
      expect(executorModel).toBe(resolved)
      expect(executorParams.model).toBe(modelId)
      expect(executorParams.temperature).toBe(0.7)
      if (kind === 'stream') {
        expect(executorStreamTransforms).toEqual([streamTransformSentinel])
        expect(executorStreamTransforms[0]).toBe(streamTransformSentinel)
      }

      expect(modelAtStart).toBe(modelId)
      if (kind === 'stream') {
        // Stream replaces context.model with the resolved (unwrapped) object.
        expect(modelAtTransform).toBe(resolved)
        expect(sharedContext.model).toBe(resolved)
      } else {
        // Text/image keep the original (string) model in the shared context.
        expect(modelAtTransform).toBe(modelId)
        expect(sharedContext.model).toBe(modelId)
      }

      // One shared context object reaches every hook.
      expect(contexts.length).toBeGreaterThan(0)
      for (const context of contexts) {
        expect(context).toBe(contexts[0])
      }
      expect(sharedContext).toBe(contexts[0])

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
      const executorResult: any =
        kind === 'image'
          ? { image: {} }
          : kind === 'stream'
            ? {
                textStream: (async function* () {
                  yield 'x'
                })()
              }
            : { text: 'ok' }
      const executor = vi.fn((model: any, _params: any, streamTransforms?: any) => {
        executorModel = model
        executorStreamTransforms = streamTransforms
        return executorResult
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
    const executorResult: any =
      kind === 'image'
        ? { image: {} }
        : kind === 'stream'
          ? {
              textStream: (async function* () {
                yield 'x'
              })()
            }
          : { text: 'ok' }
    const executor = vi.fn((model: any) => {
      executorModel = model
      return executorResult
    })

    await invokePath(engine, kind, paramsFor(kind, modelId), executor)

    // The middleware really is sitting in the shared context on every path.
    expect(sharedContext.middlewares).toEqual([middleware])
    expect(sharedContext.middlewares[0]).toBe(middleware)

    if (kind === 'image') {
      // Image path never wraps, even with middlewares present.
      expect(wrapLanguageModel).not.toHaveBeenCalled()
      expect(executorModel).toBe(resolved)
      expect(sharedContext.model).toBe(modelId)
    } else {
      expect(wrapLanguageModel).toHaveBeenCalledTimes(1)
      expect(wrapLanguageModel).toHaveBeenCalledWith({ model: resolved, middleware: [middleware] })
      const wrapConfig = vi.mocked(wrapLanguageModel).mock.calls[0][0] as any
      expect(wrapConfig.middleware).toBe(sharedContext.middlewares)
      expect(executorModel).not.toBe(resolved)
      expect(executorModel._wrappedFrom).toBe(resolved)
      expect(executorModel._appliedMiddlewares).toBe(sharedContext.middlewares)
      if (kind === 'stream') {
        // context.model holds the resolved model BEFORE wrapping.
        expect(sharedContext.model).toBe(resolved)
      } else {
        expect(sharedContext.model).toBe(modelId)
      }
    }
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
    const executor = vi.fn(() => ({
      textStream: (async function* () {
        yield 'x'
      })()
    }))

    let caught: any
    try {
      await engine.executeStreamWithPlugins('streamText', { model: 'gpt-4', messages: [] } as any, executor as any)
    } catch (error) {
      caught = error
    }

    expect(caught).toBeInstanceOf(Error)
    expect((caught as Error).message).toContain('Model must be resolved before applying middlewares')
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
    const innerHandle: any = {
      textStream: (async function* () {
        yield 'x'
      })()
    }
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
      const configureFns: any[] = []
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
          configureFns.push(context.recursiveCall)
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
            recursiverSeen.fnBefore = context.recursiveCall
            await context.recursiveCall(
              kind === 'image' ? ({ prompt: 'recursive' } as any) : ({ temperature: 0.9 } as any)
            )
            recursiverSeen.fnAfter = context.recursiveCall
            recursiverSeen.stateAfter = {
              depth: context.recursiveDepth,
              isRecursive: context.isRecursiveCall
            }
          }
          return {}
        }
      }

      const engine = new PluginEngine('openai', [transformer, recursiver, recorder])
      const executorResult: any =
        kind === 'image'
          ? { image: {} }
          : kind === 'stream'
            ? {
                textStream: (async function* () {
                  yield 'x'
                })()
              }
            : { text: 'ok' }
      const executor = vi.fn((model: any) => {
        executorDepths.push(sharedContext.recursiveDepth)
        executorModels.push(model)
        return executorResult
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

      // recursiveCall is rebound per layer and NOT restored afterwards.
      expect(recorderSeen[0].depth).toBe(0)
      expect(recorderSeen[1].depth).toBe(1)
      expect(configureFns[1]).not.toBe(configureFns[0])
      expect(recursiverSeen.fnAfter).not.toBe(recursiverSeen.fnBefore)
      expect(recursiverSeen.fnAfter).toBe(configureFns[1])
      expect(sharedContext.recursiveCall).toBe(configureFns[1])
      expect(sharedContext.recursiveDepth).toBe(0)
      expect(sharedContext.isRecursiveCall).toBe(false)

      // Middlewares accumulate in the one shared context across layers.
      expect(createdMiddlewares).toHaveLength(2)
      expect(sharedContext.middlewares).toEqual(createdMiddlewares)
      expect(sharedContext.middlewares[0]).toBe(createdMiddlewares[0])
      expect(sharedContext.middlewares[1]).toBe(createdMiddlewares[1])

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
        expect(executorModels[0]._wrappedFrom).toBe(resolved)
        expect(executorModels[1]._wrappedFrom).toBe(resolved)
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
      const executor = vi.fn(() =>
        kind === 'image'
          ? { image: {} }
          : kind === 'stream'
            ? {
                textStream: (async function* () {
                  yield 'x'
                })()
              }
            : { text: 'ok' }
      )

      let caught: any
      try {
        await invokePath(engine, kind, paramsFor(kind, modelId), executor)
      } catch (error) {
        caught = error
      }

      expect(caught).toBeInstanceOf(RecursiveDepthError)
      // Layers at depth 0, 1, 2 each configured and each reported the error.
      expect(configureCount).toBe(3)
      expect(executor).not.toHaveBeenCalled()
      expect(onErrorErrors).toHaveLength(3)
      for (const error of onErrorErrors) {
        expect(error).toBe(caught)
      }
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
      const executor =
        kind === 'stream'
          ? vi.fn(() => {
              throw originalError
            })
          : vi.fn(async () => {
              throw originalError
            })

      let caught: any
      try {
        await invokePath(engine, kind, paramsFor(kind, modelId), executor)
      } catch (error) {
        caught = error
      }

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
      await flushMicrotasks()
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
  it('initial string model mutated to an object by configureContext still resolves and publishes the resolved model', async () => {
    const resolved = createMockLanguageModel({ provider: 'openai', modelId: 'gpt-4' })
    const standIn = createMockLanguageModel({ provider: 'openai', modelId: 'stand-in' })
    const resolveSpy = vi.fn(async () => resolved)
    let sharedContext: any
    let modelAtTransform: any
    let executorModel: any

    const mutator: AiPlugin<any, any> = {
      name: 'model-mutator',
      configureContext: async (context) => {
        sharedContext = context
        // originalParams aliases params on entry, so this mutates params.model in place.
        context.originalParams.model = standIn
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
      return {
        textStream: (async function* () {
          yield 'x'
        })()
      }
    })
    const params: any = { model: 'gpt-4', messages: [] }

    await engine.executeStreamWithPlugins('streamText', params, executor as any)

    // The in-place mutation really happened before resolution.
    expect(params.model).toBe(standIn)
    // Resolution is decided by the entry snapshot, not the mutated params.model.
    expect(resolveSpy).toHaveBeenCalledTimes(1)
    expect((resolveSpy.mock.calls[0] as any)[0]).toBe('gpt-4')
    expect(executorModel).toBe(resolved)
    expect(modelAtTransform).toBe(resolved)
    expect(sharedContext.model).toBe(resolved)
  })

  it('initial object model mutated to a string by configureContext does not resolve and keeps the original object as context.model', async () => {
    const directModel = createMockLanguageModel({ provider: 'openai', modelId: 'gpt-4' })
    const resolveSpy = vi.fn(async () => createMockLanguageModel({ provider: 'openai', modelId: 'gpt-4' }))
    let sharedContext: any
    let modelAtTransform: any
    let executorModel: any

    const mutator: AiPlugin<any, any> = {
      name: 'model-mutator',
      configureContext: async (context) => {
        sharedContext = context
        // originalParams aliases params on entry, so this mutates params.model in place.
        context.originalParams.model = 'gpt-4'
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
      return {
        textStream: (async function* () {
          yield 'x'
        })()
      }
    })
    const params: any = { model: directModel, messages: [] }

    await engine.executeStreamWithPlugins('streamText', params, executor as any)

    // The in-place mutation really happened before resolution.
    expect(params.model).toBe('gpt-4')
    // Resolution is decided by the entry snapshot, not the mutated params.model.
    expect(resolveSpy).not.toHaveBeenCalled()
    expect(executorModel).toBe(directModel)
    expect(modelAtTransform).toBe(directModel)
    expect(sharedContext.model).toBe(directModel)
  })
})
