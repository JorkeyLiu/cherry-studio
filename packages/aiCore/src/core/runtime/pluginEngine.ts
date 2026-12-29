/* eslint-disable @eslint-react/naming-convention/context-name */
import type { ImageModelV3, LanguageModelV3 } from '@ai-sdk/provider'
import type { generateImage, ImageModel, LanguageModel } from 'ai'
import { wrapLanguageModel } from 'ai'

import { ModelResolutionError, RecursiveDepthError } from '../errors'
import {
  type AiPlugin,
  type AiRequestContext,
  createContext,
  type GenerateTextParams,
  type GenerateTextResult,
  PluginManager,
  type StreamTextParams,
  type StreamTextResult
} from '../plugins'
import type { RegisteredProviderId } from '../providers'

/**
 * 递归重新进入公开方法的回调：以原始参数浅合并新参数后完整重走该路径。
 */
type RecursiveReentry<TParams, TResult> = (
  mergedParams: TParams,
  context: AiRequestContext<TParams, TResult>
) => Promise<TResult>

/**
 * 每条路径的执行 body：接收已解析模型与已排序的 manager，在其内部按路径
 * 顺序应用 middleware、参数变换、收集流变换（如适用）、调用 executor，
 * 并把结果直接送入 transformResult。helper 只等待 body 的变换结果完成。
 * entryModel 是 helper 入口处已捕获的原始 model 值（钩子运行前快照）；
 * 路径 body 如需按入口快照判定，应使用它而非重读 params.model —— 钩子可经
 * context.originalParams 就地改写 params.model（初始即同一对象）。
 */
type RequestBody<TParams extends { model: LanguageModel | ImageModel }, TResult, TModel> = (args: {
  resolvedModel: TModel
  entryModel: TParams['model']
  manager: PluginManager<TParams, TResult>
  context: AiRequestContext<TParams, TResult>
}) => Promise<TResult>

/**
 * 插件增强的 AI 客户端
 * 专注于插件处理，不暴露用户API
 */
export class PluginEngine<T extends string = RegisteredProviderId> {
  /**
   * Plugin storage with explicit any/any generics
   *
   * SAFETY: Plugins are contravariant in TParams and covariant in TResult.
   * The cast to AiPlugin<TParams, TResult>[] in PluginManager is safe due to variance rules:
   * - A plugin accepting any params (TParams = any) can handle specific params
   * - A plugin returning any result (TResult = any) can be used as any specific result type
   *
   * Using AiPlugin<any, any> instead of AiPlugin preserves generic type information
   * and makes the variance relationship explicit for type checking.
   */
  private basePlugins: AiPlugin<any, any>[] = []

  constructor(
    private readonly providerId: T,
    plugins: AiPlugin[] = []
  ) {
    this.basePlugins = plugins
  }

  /**
   * 添加插件
   */
  use(plugin: AiPlugin): this {
    this.basePlugins.push(plugin)
    return this
  }

  /**
   * 批量添加插件
   */
  usePlugins(plugins: AiPlugin[]): this {
    this.basePlugins.push(...plugins)
    return this
  }

  /**
   * 移除插件
   */
  removePlugin(pluginName: string): this {
    this.basePlugins = this.basePlugins.filter((p) => p.name !== pluginName)
    return this
  }

  /**
   * 获取插件统计
   */
  getPluginStats() {
    // 创建临时 manager 来获取统计信息
    const tempManager = new PluginManager(this.basePlugins)
    return tempManager.getStats()
  }

  /**
   * 获取所有插件
   */
  getPlugins() {
    return [...this.basePlugins]
  }

  /**
   * 三条执行路径共用的请求生命周期：模型预检、context/manager 建立、
   * 递归绑定与深度恢复、configureContext、onRequestStart、First 模型解析、
   * onRequestEnd 与 onError 尾部全部集中于此。每条路径仅通过执行 body
   * closure 与递归重新进入 closure 表达自身差异。
   */
  private async executeRequestLifecycle<
    TParams extends { model: LanguageModel | ImageModel },
    TResult,
    TModel extends LanguageModel | ImageModel
  >(
    _context: AiRequestContext<TParams, TResult> | undefined,
    params: TParams,
    options: {
      executeBody: RequestBody<TParams, TResult, TModel>
      recurse: RecursiveReentry<TParams, TResult>
    }
  ): Promise<TResult> {
    // 统一处理模型解析
    let resolvedModel: TModel | undefined
    let modelId: string
    const { model } = params
    if (typeof model === 'string') {
      // 字符串：需要通过插件解析
      modelId = model
    } else {
      // 模型对象：直接使用（按公开签名约束即该路径的 TModel）
      resolvedModel = model as TModel
      modelId = model.modelId
    }

    // 创建类型安全的 context
    const context = _context ?? createContext(this.providerId, model, params)

    // 创建类型化的 manager（逆变安全）
    const manager = new PluginManager<TParams, TResult>(this.basePlugins as AiPlugin<TParams, TResult>[])

    // 递归调用泛型化，增加深度限制；finally 只恢复 depth/isRecursiveCall，
    // recursiveCall 本身不恢复（保持原有可观察行为）。
    context.recursiveCall = async <R = TResult>(newParams: Partial<TParams>): Promise<R> => {
      if (context.recursiveDepth >= context.maxRecursiveDepth) {
        throw new RecursiveDepthError(context.requestId, context.recursiveDepth, context.maxRecursiveDepth)
      }

      const previousDepth = context.recursiveDepth
      const wasRecursive = context.isRecursiveCall

      try {
        context.recursiveDepth = previousDepth + 1
        context.isRecursiveCall = true

        return (await options.recurse({ ...params, ...newParams } as TParams, context)) as unknown as R
      } finally {
        // finally 确保状态恢复
        context.recursiveDepth = previousDepth
        context.isRecursiveCall = wasRecursive
      }
    }

    try {
      // 0. 配置上下文
      await manager.executeConfigureContext(context)

      // 1. 触发请求开始事件
      await manager.executeParallel('onRequestStart', context)

      // 2. 解析模型（如果是字符串）
      if (typeof model === 'string') {
        const resolved = await manager.executeFirst<TModel>('resolveModel', modelId, context)
        if (!resolved) {
          throw new ModelResolutionError(modelId, this.providerId)
        }
        resolvedModel = resolved
      }

      if (!resolvedModel) {
        throw new ModelResolutionError(modelId, this.providerId)
      }

      // 路径自有 body：middleware、参数变换、流变换收集与 executor 顺序全部在 body 内。
      const transformedResult = await options.executeBody({ resolvedModel, entryModel: model, manager, context })

      // 触发完成事件（流式路径此处触发的是流开始响应事件）
      await manager.executeParallel('onRequestEnd', context, transformedResult)

      return transformedResult
    } catch (error) {
      // 触发错误事件；onError 若抛出则替代原错误（保持原有语义）
      await manager.executeParallel('onError', context, undefined, error as Error)
      throw error
    }
  }

  /**
   * 执行带插件的操作（非流式）
   * 提供给AiExecutor使用
   */
  async executeWithPlugins<TParams extends GenerateTextParams, TResult extends GenerateTextResult>(
    methodName: string,
    params: TParams,
    executor: (model: LanguageModel, transformedParams: TParams) => TResult,
    _context?: AiRequestContext<TParams, TResult>
  ): Promise<TResult> {
    return this.executeRequestLifecycle<TParams, TResult, LanguageModel>(_context, params, {
      recurse: (mergedParams, context) => this.executeWithPlugins(methodName, mergedParams, executor, context),
      executeBody: async ({ resolvedModel, manager, context }) => {
        // 统一应用 context.middlewares（由各插件在 configureContext 阶段写入）
        let model: LanguageModel = resolvedModel
        if (context.middlewares && context.middlewares.length > 0) {
          model = wrapLanguageModel({
            model: resolvedModel as LanguageModelV3,
            middleware: context.middlewares
          })
        }

        // 转换请求参数
        const transformedParams = await manager.executeTransformParams(params, context)

        // 执行具体的 API 调用
        const result = await executor(model, transformedParams)

        // 转换结果
        return manager.executeTransformResult(result, context)
      }
    })
  }

  /**
   * 执行带插件的图像生成操作
   * 提供给AiExecutor使用
   */
  async executeImageWithPlugins<
    TParams extends Omit<Parameters<typeof generateImage>[0], 'model'> & { model: string | ImageModelV3 },
    TResult extends ReturnType<typeof generateImage>
  >(
    methodName: string,
    params: TParams,
    executor: (model: ImageModelV3, transformedParams: TParams) => TResult,
    _context?: AiRequestContext<TParams, TResult>
  ): Promise<TResult> {
    return this.executeRequestLifecycle<TParams, TResult, ImageModelV3>(_context, params, {
      recurse: (mergedParams, context) => this.executeImageWithPlugins(methodName, mergedParams, executor, context),
      executeBody: async ({ resolvedModel, manager, context }) => {
        // 转换请求参数（图像路径不应用 middlewares，这是原有差异，予以保留）
        const transformedParams = await manager.executeTransformParams(params, context)

        // 执行具体的 API 调用
        const result = await executor(resolvedModel, transformedParams)

        // 转换结果
        return manager.executeTransformResult(result, context)
      }
    })
  }

  /**
   * 执行流式调用的通用逻辑（支持流转换器）
   * 提供给AiExecutor使用
   */
  async executeStreamWithPlugins<TParams extends StreamTextParams, TResult extends StreamTextResult>(
    methodName: string,
    params: TParams,
    executor: (model: LanguageModel, transformedParams: TParams, streamTransforms: any[]) => TResult,
    _context?: AiRequestContext<TParams, TResult>
  ): Promise<TResult> {
    return this.executeRequestLifecycle<TParams, TResult, LanguageModel>(_context, params, {
      recurse: (mergedParams, context) => this.executeStreamWithPlugins(methodName, mergedParams, executor, context),
      executeBody: async ({ resolvedModel, entryModel, manager, context }) => {
        // 入口快照为字符串模型解析成功后，把 context.model 更新为已解析对象（仅流式路径；
        // 对象模型保持原 context.model 不动，与原有行为一致）。判定必须用入口快照
        // entryModel 而非重读 params.model：前置钩子可经 context.originalParams
        // 就地改写 params.model 的类型，发布决策仍以入口快照为准。
        // 后续 plugin（如 providerToolPlugin）需要 model.provider 来识别聚合供应商的协议。
        if (typeof entryModel === 'string') {
          context.model = resolvedModel
        }

        // 应用 context.middlewares 到模型
        let model: LanguageModel = resolvedModel
        if (context.middlewares && context.middlewares.length > 0) {
          if (typeof resolvedModel === 'string') {
            throw new Error(`Model must be resolved before applying middlewares, got string: ${resolvedModel}`)
          }
          model = wrapLanguageModel({
            model: resolvedModel as LanguageModelV3,
            middleware: context.middlewares
          })
        }

        // 转换请求参数
        const transformedParams = await manager.executeTransformParams(params, context)

        // 收集流转换器（在参数变换之后收集）
        const streamTransforms = manager.collectStreamTransforms(transformedParams, context)

        // 执行流式 API 调用：不 await executor 结果，直接把原始句柄传给 transformResult。
        const result = executor(model, transformedParams, streamTransforms)

        return manager.executeTransformResult(result, context)
      }
    })
  }
}
