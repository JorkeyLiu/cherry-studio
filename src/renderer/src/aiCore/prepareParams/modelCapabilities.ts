/**
 * 附件 MIME 可靠性与文件大小上限
 *
 * 只描述扩展名到可靠 MIME 的映射（音频 wav/mp3/ogg/flac/aac；视频
 * mp4/mov/webm）与按协议推导的大小上限，不再维护 endpoint 编码矩阵。
 * 方言可编码性由 AI SDK 转换器裁决，已编码内容的支持与否由上游裁决。
 */

import { getProviderByModel } from '@renderer/services/AssistantService'
import type { Model } from '@renderer/types'
import { FILE_TYPE } from '@renderer/types'

import { getAiSdkProviderId } from '../provider/factory'

// 工具函数：基于模型名和提供商判断是否支持某特性
function modelSupportValidator(
  model: Model,
  {
    supportedModels = [],
    unsupportedModels = [],
    supportedProviders = [],
    unsupportedProviders = []
  }: {
    supportedModels?: string[]
    unsupportedModels?: string[]
    supportedProviders?: string[]
    unsupportedProviders?: string[]
  }
): boolean {
  const provider = getProviderByModel(model)
  if (!provider) {
    // Unconfigured model/provider: fail explicitly before any provider/API access.
    return false
  }
  const aiSdkId = getAiSdkProviderId(provider)

  // 黑名单：命中不支持的模型直接拒绝
  if (unsupportedModels.some((name) => model.name.includes(name))) {
    return false
  }

  // 黑名单：命中不支持的提供商直接拒绝，常用于某些提供商的同名模型并不具备原模型的某些特性
  if (unsupportedProviders.includes(aiSdkId)) {
    return false
  }

  // 白名单：命中支持的模型名
  if (supportedModels.some((name) => model.name.includes(name))) {
    return true
  }

  // 回退到提供商判断
  return supportedProviders.includes(aiSdkId)
}

/**
 * Single source of truth for reliable audio MIME by extension.
 *
 * Adapter-independent: FilePart production never gates on the model metadata,
 * model id or endpoint; the AI SDK dialect converter decides whether it can
 * encode the part, and upstream adjudicates the encoded content.
 * `.mpeg`/`.mpga` share audio/mpeg with `.mp3` but have no reliable mapping;
 * `.m4a` and `.opus` are likewise not admitted here.
 */
export const AUDIO_MIME_BY_EXT: Record<string, string> = {
  '.wav': 'audio/wav',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.flac': 'audio/flac',
  '.aac': 'audio/aac'
}

/** Reliable video MIME by extension; only mp4/mov/webm are mapped. */
export const VIDEO_MIME_BY_EXT: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm'
}

export function resolveVideoMime(ext?: string): string | undefined {
  return VIDEO_MIME_BY_EXT[(ext ?? '').toLowerCase()]
}

/**
 * 检查提供商是否支持大文件上传（如Gemini File API）
 */
export function supportsLargeFileUpload(model: Model): boolean {
  // Protocol-derived AI SDK id only (`google` for the Gemini protocol).
  // Retired brand adapters resolve through generic OpenAI-compatible and
  // never reach a brand-specific bucket here.
  return modelSupportValidator(model, {
    supportedModels: ['qwen-long', 'qwen-doc'],
    supportedProviders: ['google']
  })
}

/**
 * 获取提供商特定的文件大小限制
 */
export function getFileSizeLimit(model: Model, fileType: string | null): number {
  const provider = getProviderByModel(model)
  if (!provider) {
    // Unconfigured model/provider: fail explicitly before any provider/API access.
    return 0
  }
  const aiSdkId = getAiSdkProviderId(provider)

  // Anthropic PDF限制32MB
  if (aiSdkId === 'anthropic' && fileType === FILE_TYPE.DOCUMENT) {
    return 32 * 1024 * 1024 // 32MB
  }

  // Gemini小文件限制20MB（超过此限制会使用File API上传）
  if (aiSdkId === 'google') {
    return 20 * 1024 * 1024 // 20MB
  }

  // 其他提供商没有明确限制，使用较大的默认值
  // 这与Legacy架构中的实现一致，让提供商自行处理文件大小
  return Infinity
}
