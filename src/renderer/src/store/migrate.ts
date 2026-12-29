/**
 * @deprecated Scheduled for removal in v2.0.0
 * --------------------------------------------------------------------------
 * ⚠️ NOTICE: V2 DATA&UI REFACTORING (by 0xfullex)
 * --------------------------------------------------------------------------
 * STOP: Feature PRs affecting this file are currently BLOCKED.
 * Only critical bug fixes are accepted during this migration phase.
 *
 * This file is being refactored to v2 standards.
 * Any non-critical changes will conflict with the ongoing work.
 *
 * 🔗 Context & Status:
 * - Contribution Hold: https://github.com/CherryHQ/cherry-studio/issues/10954
 * - v2 Refactor PR   : https://github.com/CherryHQ/cherry-studio/pull/10162
 * --------------------------------------------------------------------------
 */
import { loggerService } from '@logger'
import { nanoid } from '@reduxjs/toolkit'
import {
  DEFAULT_CONTEXTCOUNT,
  DEFAULT_MAX_TOKENS,
  DEFAULT_STREAM_OPTIONS_INCLUDE_USAGE,
  DEFAULT_TEMPERATURE,
  isMac
} from '@renderer/config/constant'
import { isEmbeddingModel, isRerankModel } from '@renderer/config/models/embedding'
import { resolveCapabilityWithOverride, resolveExternalToolCallSupport } from '@renderer/config/models/modelMetadata'
import { TRANSLATE_PROMPT } from '@renderer/config/prompts'
import { DEFAULT_SIDEBAR_ICONS } from '@renderer/config/sidebar'
import i18n from '@renderer/i18n'
import { isSystemProvider, SystemProviderIds } from '@renderer/store/migrations/history/brandIds'
import { qwenModel, SYSTEM_MODELS } from '@renderer/store/migrations/history/systemModels'
import { SYSTEM_PROVIDERS } from '@renderer/store/migrations/history/systemProviders'
import type {
  Assistant,
  ContextWindowAnchor,
  Model,
  Provider,
  ProviderApiOptions,
  TranslateLanguageCode
} from '@renderer/types'
import { getDefaultGroupName, getLeadingEmoji, getLowerBaseModelName } from '@renderer/utils/naming'
import {
  isSupportArrayContentProvider,
  isSupportDeveloperRoleProvider,
  isSupportStreamOptionsProvider
} from '@renderer/utils/provider'
import { API_SERVER_DEFAULTS } from '@shared/config/constant'
import { defaultByPassRules, UpgradeChannel } from '@shared/config/constant'
import { isEmpty } from 'lodash'
import { createMigrate } from 'redux-persist'
import { v4 as uuidv4 } from 'uuid'

import { DEFAULT_TOOL_ORDER } from './inputTools'
import { initialState as llmInitialState, moveProvider } from './llm'
import { initialState as notesInitialState } from './note'
import {
  initialState as settingsInitialState,
  normalizeWorkspaceSidebarWidth,
  resolveWorkspaceSidebarFromLegacy
} from './settings'

const logger = loggerService.withContext('Migrate')

// Local uuid (mirrors @renderer/utils `uuid`). The utils barrel is not
// imported here so this module stays free of the store-linked import chain.
const uuid = () => uuidv4()

// ---------------------------------------------------------------------------
// History-only legacy provider strings (migrations 1-221 replay).
// Active ProviderType is narrowed to openai/openai-response/anthropic/gemini;
// these literals must never become active schema values. They exist only so
// old persisted backups remain replayable.
// ---------------------------------------------------------------------------
type LegacyProviderRecord = Omit<Provider, 'type'> & { type: string }

function asLegacy(provider: Provider): LegacyProviderRecord {
  return provider as unknown as LegacyProviderRecord
}

function legacyTypeOf(provider: { type: string }): string {
  return (provider as { type: string }).type
}

// ---------------------------------------------------------------------------
// History-only legacy export-menu defaults (migrations 93/114 replay).
// `exportMenuOptions` is gone from the current settings slice; these literals
// exist only so old persisted rows stay replayable through the version chain
// (migration 228 removes the key again at the terminal end).
// ---------------------------------------------------------------------------
const HISTORIC_EXPORT_MENU_OPTIONS = {
  image: true,
  markdown: true,
  markdown_reason: true,
  docx: true,
  plain_text: true
} as const

// Migration-local snapshot of the default assistant settings (mirrors
// AssistantService.DEFAULT_ASSISTANT_SETTINGS). Defined locally so this
// module never imports the store-linked AssistantService (which imports the
// store back and breaks Vitest SSR collection). Historical migrations only
// need the stable shape: ensure a settings object exists and default
// toolUseMode to 'function'.
// ---------------------------------------------------------------------------
const MIGRATION_DEFAULT_ASSISTANT_SETTINGS = {
  maxTokens: DEFAULT_MAX_TOKENS,
  enableMaxTokens: false,
  temperature: DEFAULT_TEMPERATURE,
  enableTemperature: false,
  topP: 1,
  enableTopP: false,
  contextCount: DEFAULT_CONTEXTCOUNT,
  streamOutput: true,
  defaultModel: undefined,
  customParameters: [],
  reasoning_effort: 'default',
  reasoning_effort_cache: undefined,
  qwenThinkMode: undefined,
  toolUseMode: 'function',
  maxToolCalls: 20,
  enableMaxToolCalls: true,
  contextWindowAnchor: {}
} as const

// Migration-local preserved-protocol check (mirrors
// customProviderRegistry.PRESERVED_COMPATIBLE_TYPES). Local so this module
// stays free of the service-layer import chain.
const PRESERVED_COMPATIBLE_PROTOCOLS: readonly string[] = [
  'openai',
  'openai-response',
  'anthropic',
  'gemini',
  'ollama',
  'new-api'
]

function isPreservedCompatibleProtocol(type: string): boolean {
  return PRESERVED_COMPATIBLE_PROTOCOLS.includes(type)
}

// Migration-local model lookup over the migrating state's own providers.
// Replaces the store-linked getModel hook (which reads the live global store
// and pulls the store cycle into this module). Semantics match: match by id,
// and by provider id when given.
function findModelInState(providers: Provider[], id?: string, providerId?: string): Model | undefined {
  const allModels = providers.flatMap((p) => p.models ?? [])
  return allModels.find((m) => {
    if (providerId) {
      return m.id === id && m.provider === providerId
    }
    return m.id === id
  })
}

// Migration-local OpenAI-compatible host normalizer. Pure equivalent of the
// tested shared formatApiHost(host) default behavior: trim, drop one trailing
// slash, append `/v1` idempotently unless the host already carries a version
// segment (e.g. /v1, /v2beta), ends with the `#` no-version marker (marker
// stripped), or is empty. Empty/whitespace-only/root-only normalize to ''.
// Custom paths are preserved (only the version suffix is considered).
// Implemented locally so this module never imports the shared
// barrel (which created the SSR collection cycle).
function withoutTrailingSlashLocal(url: string): string {
  return url.replace(/\/$/, '')
}

function withoutTrailingSharpLocal<T extends string>(url: T): T {
  return url.replace(/#$/, '') as T
}

function hasApiVersionLocal(host: string): boolean {
  const VERSION_REGEX = /\/v\d+(?:alpha|beta)?(?:\/|$)/i
  try {
    const url = new URL(host)
    return VERSION_REGEX.test(url.pathname)
  } catch {
    return VERSION_REGEX.test(host)
  }
}

// Legacy Ollama-native suffixes (mirrors the retired formatOllamaApiHost
// strip set, case-sensitive like the original). Applied ONLY to folded
// `ollama` entries: pre-consolidation Ollama hosts spoke the Ollama-native
// protocol whose base was bare or carried `/api`/`/chat`, and folding to
// OpenAI-compatible needs the bare base + `/v1`. Intentional custom paths on
// mistral/new-api entries are never stripped.
function withoutLegacyOllamaSuffixLocal(url: string): string {
  return url.replace(/\/(api|chat)$/, '')
}

function formatFoldedApiHostLocal(host: unknown, rawType?: string): unknown {
  if (typeof host !== 'string') return host
  const trimmed = host.trim()
  if (trimmed.length === 0) return ''
  let normalized = withoutTrailingSlashLocal(trimmed)
  if (rawType === 'ollama') {
    normalized = withoutLegacyOllamaSuffixLocal(normalized)
  }
  if (normalized.length === 0) return ''
  const shouldAppend = !(normalized.endsWith('#') || hasApiVersionLocal(normalized))
  if (shouldAppend) {
    return `${normalized}/v1`
  }
  return withoutTrailingSharpLocal(normalized)
}

// ---------------------------------------------------------------------------
// Frozen model predicates for historical migrations (121/124/185).
// The live predicates in config/models/* resolve the owning provider through
// AssistantService (live store) for vision/websearch branches, which pulls
// the store -> assistants -> i18n SSR cycle into this module and breaks
// Vitest collection. Historical migrations replay ancient persisted states,
// so they use these frozen store-free snapshots instead of the evolving live
// logic. Snapshots mirror the live name-heuristic core exactly:
//  - embedding/rerank guards via the cycle-free embedding leaf,
//  - user capability overrides and external models.dev metadata via the
//    cycle-free modelMetadata leaf,
//  - dedicated-image-model guard via a frozen copy of the vision list
//    (dedicated image models never take the function-calling path).
// Deliberate delta: the DeepSeek hybrid-inference provider carve-out
// (reasoning.ts, itself store-linked) is omitted — hybrid models postdate the
// states these migrations replay, and the name heuristic already classifies
// them as function-calling.
// ---------------------------------------------------------------------------
const MIGRATION_FUNCTION_CALLING_MODELS = [
  'gpt-4o',
  'gpt-4o-mini',
  'gpt-4',
  'gpt-4.5',
  'gpt-oss(?:-[\\w-]+)',
  'gpt-5(?:-[0-9-]+)?',
  'o(1|3|4)(?:-[\\w-]+)?',
  'claude',
  'qwen',
  'qwen3',
  'hunyuan',
  'deepseek',
  'glm-4(?:-[\\w-]+)?',
  'glm-4.5(?:-[\\w-]+)?',
  'glm-4.7(?:-[\\w-]+)?',
  'glm-5(?:-[\\w-]+)?',
  'learnlm(?:-[\\w-]+)?',
  'gemini(?:-[\\w-]+)?',
  'gemma-?4(?:[-.\\w]+)?',
  'grok-3(?:-[\\w-]+)?',
  'grok-4(?:-[\\w-]+)?',
  'grok-build(?:-[\\w-]+)?',
  'doubao-seed-1[.-][68](?:-[\\w-]+)?',
  'doubao-seed-2[.-]0(?:-[\\w-]+)?',
  'doubao-seed-code(?:-[\\w-]+)?',
  'kimi-k2(?:-[\\w-]+)?',
  'ling-\\w+(?:-[\\w-]+)?',
  'ring-\\w+(?:-[\\w-]+)?',
  'minimax-m[23](?:\\.\\d+)?(?:-[\\w-]+)?',
  'mimo-v2\\.5(?:-pro)?(?!-)',
  'mimo-v2-flash',
  'mimo-v2-pro',
  'mimo-v2-omni',
  'glm-5v-turbo'
] as const

const MIGRATION_FUNCTION_CALLING_EXCLUDED_MODELS = [
  'aqa(?:-[\\w-]+)?',
  'imagen(?:-[\\w-]+)?',
  'o1-mini',
  'o1-preview',
  'AIDC-AI/Marco-o1',
  'gemini-1(?:\\.[\\w-]+)?',
  'qwen-mt(?:-[\\w-]+)?',
  'gpt-5-chat(?:-[\\w-]+)?',
  'glm-4\\.5v',
  'gemini-2.5-flash-image(?:-[\\w-]+)?',
  'gemini-2.0-flash-preview-image-generation',
  'gemini-3(?:\\.\\d+)?-pro-image(?:-[\\w-]+)?',
  'deepseek-v3.2-speciale',
  'deepseek-r1(?:[-:][\\w.-]+)?'
] as const

const MIGRATION_FUNCTION_CALLING_REGEX = new RegExp(
  `\\b(?!(?:${MIGRATION_FUNCTION_CALLING_EXCLUDED_MODELS.join('|')})\\b)(?:${MIGRATION_FUNCTION_CALLING_MODELS.join('|')})\\b`,
  'i'
)

const MIGRATION_STEPFUN_FUNCTION_CALLING_MODELS = new Set(['step-3.7-flash'])

// Frozen copy of the vision dedicated-image-model list (store-free guard).
const MIGRATION_DEDICATED_IMAGE_MODELS = [
  'dall-e(?:-[\\w-]+)?',
  'gpt-image(?:-[\\w-]+)?',
  'grok-2-image(?:-[\\w-]+)?',
  'imagen(?:-[\\w-]+)?',
  'flux(?:-[\\w-]+)?',
  'stable-?diffusion(?:-[\\w-]+)?',
  'stabilityai(?:-[\\w-]+)?',
  'sd-[\\w-]+',
  'sdxl(?:-[\\w-]+)?',
  'cogview(?:-[\\w-]+)?',
  'qwen-image(?:-[\\w-]+)?',
  'janus(?:-[\\w-]+)?',
  'midjourney(?:-[\\w-]+)?',
  'mj-[\\w-]+',
  'z-image(?:-[\\w-]+)?',
  'longcat-image(?:-[\\w-]+)?',
  'hunyuanimage(?:-[\\w-]+)?',
  'seedream(?:-[\\w-]+)?',
  'kandinsky(?:-[\\w-]+)?'
] as const

const MIGRATION_DEDICATED_IMAGE_MODEL_REGEX = new RegExp(MIGRATION_DEDICATED_IMAGE_MODELS.join('|'), 'i')

function isMigrationDedicatedImageModel(model: Model): boolean {
  if (!model) return false
  return MIGRATION_DEDICATED_IMAGE_MODEL_REGEX.test(getLowerBaseModelName(model.id))
}

function isMigrationFunctionCallingModel(model?: Model): boolean {
  if (!model || isEmbeddingModel(model) || isRerankModel(model) || isMigrationDedicatedImageModel(model)) {
    return false
  }

  const modelId = getLowerBaseModelName(model.id)

  // User capability override (mirrors isUserSelectedModelType 'function_calling').
  const override = model.capabilities?.find((t) => t.type === 'function_calling')
  if (override && override.isUserSelected !== undefined) {
    return override.isUserSelected
  }

  // External models.dev enrichment outranks the name heuristic.
  const externalToolCall = resolveCapabilityWithOverride(
    model,
    'function_calling',
    resolveExternalToolCallSupport(model)
  )
  if (externalToolCall !== undefined) {
    return externalToolCall
  }

  if (model.provider === 'stepfun' && MIGRATION_STEPFUN_FUNCTION_CALLING_MODELS.has(modelId)) {
    return true
  }

  if (model.provider === 'doubao' || modelId.includes('doubao')) {
    return MIGRATION_FUNCTION_CALLING_REGEX.test(modelId) || MIGRATION_FUNCTION_CALLING_REGEX.test(model.name)
  }

  return MIGRATION_FUNCTION_CALLING_REGEX.test(modelId)
}

const MIGRATION_NOT_SUPPORT_TEXT_DELTA_MODEL_REGEX = new RegExp('qwen-mt-(?:turbo|plus)')

function isMigrationNotSupportTextDeltaModel(model: Model): boolean {
  const modelId = getLowerBaseModelName(model.id)
  return MIGRATION_NOT_SUPPORT_TEXT_DELTA_MODEL_REGEX.test(modelId)
}

// add provider to state (history helper — catalog entries may carry legacy
// types; they are pushed verbatim for replay, never validated as active).

// MinApp functions removed - kept as no-ops for migration compatibility
function removeMiniAppIconsFromState(_state: any) {
  // no-op: minapp module removed
}

function removeMiniAppFromState(_state: any, _id: string) {
  // no-op: minapp module removed
}

function addMiniApp(_state: any, _id: string) {
  // no-op: minapp module removed
}

// addShortcuts removed - kept as no-op for migration compatibility
function addShortcuts(_state: any, _ids: string[], _position: string) {
  // no-op: shortcuts module slimmed
}

function addProvider(state: any, id: string) {
  if (!state.llm.providers.find((p) => p.id === id)) {
    const _provider = (SYSTEM_PROVIDERS as unknown as LegacyProviderRecord[]).find((p) => p.id === id)
    if (_provider) {
      state.llm.providers.push(_provider as unknown as Provider)
    }
  }
}

// Fix missing provider (historical helper — do NOT call from migration 221 or
// later: the custom-connection bootstrap never re-adds missing system
// providers; unconfigured entries stay absent and configured compatible
// entries are converted to ordinary user providers by migration 221).
function fixMissingProvider(state: any) {
  ;(SYSTEM_PROVIDERS as unknown as LegacyProviderRecord[]).forEach((p) => {
    if (!state.llm.providers.find((provider) => provider.id === p.id)) {
      state.llm.providers.push(p as unknown as Provider)
    }
  })
}

// add ocr provider (history-only: OCR slice is removed in 227; this helper
// only rebuilds the legacy shape for old persisted states and never imports
// the deleted OCR config/store modules).
function addOcrProvider(
  state: any,
  provider: { id: string; name?: string; capabilities?: Record<string, boolean>; config?: Record<string, unknown> }
) {
  if (!state.ocr || !Array.isArray(state.ocr.providers)) {
    state.ocr = { providers: [], imageProviderId: 'tesseract' }
  }
  if (!state.ocr.providers.find((p) => p.id === provider.id)) {
    state.ocr.providers.push(provider)
  }
}

function updateProvider(state: any, id: string, provider: Partial<Provider>) {
  if (state.llm.providers) {
    const index = state.llm.providers.findIndex((p) => p.id === id)
    if (index !== -1) {
      state.llm.providers[index] = {
        ...state.llm.providers[index],
        ...provider
      }
    }
  }
}

function addWebSearchProvider(state: any, id: string) {
  // Removed feature: historical websearch provider additions are no-ops.
  // Old persisted `websearch.providers` (if present) is left untouched here;
  // the terminal scrub migration strips the entire slice.
  void state
  void id
}

function updateWebSearchProvider(state: any, provider: Record<string, unknown>) {
  // Removed feature: historical websearch provider updates are no-ops (see above).
  void state
  void provider
}

function addPreprocessProviders(state: any, id: string) {
  // Removed feature: historical document-preprocess provider additions are
  // no-ops. Any old persisted `preprocess` slice they would have extended is
  // dropped wholesale by the terminal scrub migration (229).
  void state
  void id
}

const migrateConfig = {
  '2': (state: any) => {
    try {
      addProvider(state, 'yi')
      return state
    } catch (error) {
      return state
    }
  },
  '3': (state: any) => {
    try {
      addProvider(state, 'zhipu')
      return state
    } catch (error) {
      return state
    }
  },
  '4': (state: any) => {
    try {
      addProvider(state, 'ollama')
      return state
    } catch (error) {
      return state
    }
  },
  '5': (state: any) => {
    try {
      addProvider(state, 'moonshot')
      return state
    } catch (error) {
      return state
    }
  },
  '6': (state: any) => {
    try {
      addProvider(state, 'openrouter')
      return state
    } catch (error) {
      return state
    }
  },
  '7': (state: any) => {
    try {
      return {
        ...state,
        settings: {
          ...state.settings,
          language: navigator.language
        }
      }
    } catch (error) {
      return state
    }
  },
  '8': (state: any) => {
    try {
      const fixAssistantName = (assistant: Assistant) => {
        // 2025/07/25 这俩键早没了，从远古版本迁移包出错的
        if (isEmpty(assistant.name)) {
          assistant.name = i18n.t('chat.default.name')
        }

        assistant.topics = assistant.topics.map((topic) => {
          if (isEmpty(topic.name)) {
            topic.name = i18n.t('chat.default.topic.name')
          }
          return topic
        })

        return assistant
      }

      return {
        ...state,
        assistants: {
          ...state.assistants,
          defaultAssistant: fixAssistantName(state.assistants.defaultAssistant),
          assistants: state.assistants.assistants.map((assistant) => fixAssistantName(assistant))
        }
      }
    } catch (error) {
      return state
    }
  },
  '9': (state: any) => {
    try {
      return {
        ...state,
        llm: {
          ...state.llm,
          providers: state.llm.providers.map((provider) => {
            if (provider.id === 'zhipu' && provider.models[0] && provider.models[0].id === 'llama3-70b-8192') {
              provider.models = SYSTEM_MODELS.zhipu
            }
            return provider
          })
        }
      }
    } catch (error) {
      return state
    }
  },
  '10': (state: any) => {
    try {
      addProvider(state, 'baichuan')
      return state
    } catch (error) {
      return state
    }
  },
  '11': (state: any) => {
    try {
      addProvider(state, 'dashscope')
      addProvider(state, 'anthropic')
      return state
    } catch (error) {
      return state
    }
  },
  '12': (state: any) => {
    try {
      addProvider(state, 'aihubmix')
      return state
    } catch (error) {
      return state
    }
  },
  '13': (state: any) => {
    try {
      return {
        ...state,
        assistants: {
          ...state.assistants,
          defaultAssistant: {
            ...state.assistants.defaultAssistant,
            name: ['Default Assistant', '默认助手'].includes(state.assistants.defaultAssistant.name)
              ? i18n.t('settings.assistant.label')
              : state.assistants.defaultAssistant.name
          }
        }
      }
    } catch (error) {
      return state
    }
  },
  '14': (state: any) => {
    try {
      return {
        ...state,
        settings: {
          ...state.settings,
          showAssistants: true,
          proxyUrl: undefined
        }
      }
    } catch (error) {
      return state
    }
  },
  '15': (state: any) => {
    try {
      return {
        ...state,
        settings: {
          ...state.settings,
          userName: '',
          showMessageDivider: true
        }
      }
    } catch (error) {
      return state
    }
  },
  '16': (state: any) => {
    try {
      return {
        ...state,
        settings: {
          ...state.settings,
          messageFont: 'system',
          showInputEstimatedTokens: false
        }
      }
    } catch (error) {
      return state
    }
  },
  '17': (state: any) => {
    try {
      return {
        ...state,
        settings: {
          ...state.settings,
          theme: 'auto'
        }
      }
    } catch (error) {
      return state
    }
  },
  '19': (state: any) => {
    try {
      return {
        ...state,
        agents: {
          agents: []
        },
        llm: {
          ...state.llm,
          settings: {
            ollama: {
              keepAliveTime: 5
            }
          }
        }
      }
    } catch (error) {
      return state
    }
  },
  '20': (state: any) => {
    try {
      return {
        ...state,
        settings: {
          ...state.settings,
          fontSize: 14
        }
      }
    } catch (error) {
      return state
    }
  },
  '21': (state: any) => {
    try {
      addProvider(state, 'gemini')
      addProvider(state, 'stepfun')
      addProvider(state, 'doubao')
      return state
    } catch (error) {
      return state
    }
  },
  '22': (state: any) => {
    try {
      addProvider(state, 'minimax')
      return state
    } catch (error) {
      return state
    }
  },
  '23': (state: any) => {
    try {
      return {
        ...state,
        settings: {
          ...state.settings,
          showTopics: true,
          windowStyle: 'transparent'
        }
      }
    } catch (error) {
      return state
    }
  },
  '24': (state: any) => {
    try {
      return {
        ...state,
        assistants: {
          ...state.assistants,
          assistants: state.assistants.assistants.map((assistant) => ({
            ...assistant,
            topics: assistant.topics.map((topic) => ({
              ...topic,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString()
            }))
          }))
        },
        settings: {
          ...state.settings,
          topicPosition: 'right'
        }
      }
    } catch (error) {
      return state
    }
  },
  '25': (state: any) => {
    try {
      addProvider(state, 'github')
      return state
    } catch (error) {
      return state
    }
  },
  '26': (state: any) => {
    try {
      addProvider(state, 'ocoolai')
      return state
    } catch (error) {
      return state
    }
  },
  '27': (state: any) => {
    try {
      return {
        ...state,
        settings: {
          ...state.settings,
          renderInputMessageAsMarkdown: true
        }
      }
    } catch (error) {
      return state
    }
  },
  '28': (state: any) => {
    try {
      addProvider(state, 'together')
      addProvider(state, 'fireworks')
      addProvider(state, 'zhinao')
      addProvider(state, 'hunyuan')
      addProvider(state, 'nvidia')
      return state
    } catch (error) {
      return state
    }
  },
  '29': (state: any) => {
    try {
      return {
        ...state,
        assistants: {
          ...state.assistants,
          assistants: state.assistants.assistants.map((assistant) => {
            assistant.topics = assistant.topics.map((topic) => ({
              ...topic,
              assistantId: assistant.id
            }))
            return assistant
          })
        }
      }
    } catch (error) {
      return state
    }
  },
  '30': (state: any) => {
    try {
      addProvider(state, 'azure-openai')
      return state
    } catch (error) {
      return state
    }
  },
  '31': (state: any) => {
    try {
      return {
        ...state,
        llm: {
          ...state.llm,
          providers: state.llm.providers.map((provider) => {
            if (provider.id === 'azure-openai') {
              provider.models = provider.models.map((model) => ({
                ...model,
                provider: 'azure-openai'
              }))
            }
            return provider
          })
        }
      }
    } catch (error) {
      return state
    }
  },
  '32': (state: any) => {
    try {
      addProvider(state, 'hunyuan')
      return state
    } catch (error) {
      return state
    }
  },
  '33': (state: any) => {
    try {
      state.assistants.defaultAssistant.type = 'assistant'

      // @ts-ignore
      state.agents.agents.forEach((agent) => {
        agent.type = 'agent'
        // @ts-ignore eslint-disable-next-line
        delete agent.group
      })

      return {
        ...state,
        assistants: {
          ...state.assistants,
          assistants: [...state.assistants.assistants].map((assistant) => {
            // @ts-ignore eslint-disable-next-line
            delete assistant.group
            return {
              ...assistant,
              id: assistant.id.length === 36 ? assistant.id : uuid(),
              type: assistant.type === 'system' ? assistant.type : 'assistant'
            }
          })
        }
      }
    } catch (error) {
      return state
    }
  },
  '34': (state: any) => {
    try {
      state.assistants.assistants.forEach((assistant) => {
        assistant.topics.forEach((topic) => {
          topic.assistantId = assistant.id
        })
      })
      return state
    } catch (error) {
      return state
    }
  },
  '35': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.mathEngine = 'KaTeX'
      return state
    } catch (error) {
      return state
    }
  },
  '36': (state: any) => {
    try {
      state.settings.topicPosition = 'left'
      return state
    } catch (error) {
      return state
    }
  },
  '37': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.messageStyle = 'plain'
      return state
    } catch (error) {
      return state
    }
  },
  '38': (state: any) => {
    try {
      addProvider(state, 'grok')
      addProvider(state, 'hyperbolic')
      addProvider(state, 'mistral')
      return state
    } catch (error) {
      return state
    }
  },
  '39': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.codeStyle = 'auto'
      return state
    } catch (error) {
      return state
    }
  },
  '40': (state: any) => {
    try {
      state.settings.tray = true
      return state
    } catch (error) {
      return state
    }
  },
  '41': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'gemini') {
          provider.type = 'gemini'
        } else if (provider.id === 'anthropic') {
          provider.type = 'anthropic'
        } else {
          provider.type = 'openai'
        }
      })
      return state
    } catch (error) {
      return state
    }
  },
  '42': (state: any) => {
    try {
      state.settings.proxyMode = state.settings.proxyUrl ? 'custom' : 'none'
      return state
    } catch (error) {
      return state
    }
  },
  '43': (state: any) => {
    try {
      if (state.settings.proxyMode === 'none') {
        state.settings.proxyMode = 'system'
      }
      return state
    } catch (error) {
      return state
    }
  },
  '44': (state: any) => {
    try {
      state.settings.translateModelPrompt = TRANSLATE_PROMPT
      return state
    } catch (error) {
      return state
    }
  },
  '45': (state: any) => {
    state.settings.enableTopicNaming = true
    return state
  },
  '46': (state: any) => {
    try {
      if (
        state.settings?.translateModelPrompt?.includes(
          'If the target language is the same as the source language, do not translate'
        )
      ) {
        state.settings.translateModelPrompt = TRANSLATE_PROMPT
      }
      return state
    } catch (error) {
      return state
    }
  },
  '47': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        provider.models.forEach((model) => {
          model.group = getDefaultGroupName(model.id)
        })
      })
      return state
    } catch (error) {
      return state
    }
  },
  '48': (state: any) => {
    try {
      if (state.shortcuts) {
        state.shortcuts.shortcuts.forEach((shortcut) => {
          shortcut.system = shortcut.key !== 'new_topic'
        })
        state.shortcuts.shortcuts.push({
          key: 'toggle_show_assistants',
          shortcut: [isMac ? 'Command' : 'Ctrl', '['],
          editable: true,
          enabled: true,
          system: false
        })
        state.shortcuts.shortcuts.push({
          key: 'toggle_show_topics',
          shortcut: [isMac ? 'Command' : 'Ctrl', ']'],
          editable: true,
          enabled: true,
          system: false
        })
      }
      return state
    } catch (error) {
      return state
    }
  },
  '49': (state: any) => {
    try {
      state.settings.pasteLongTextThreshold = 1500
      if (state.shortcuts) {
        state.shortcuts.shortcuts = [
          ...state.shortcuts.shortcuts,
          {
            key: 'copy_last_message',
            shortcut: [isMac ? 'Command' : 'Ctrl', 'Shift', 'C'],
            editable: true,
            enabled: false,
            system: false
          }
        ]
      }
      return state
    } catch (error) {
      return state
    }
  },
  '50': (state: any) => {
    try {
      addProvider(state, 'jina')
      return state
    } catch (error) {
      return state
    }
  },
  '51': (state: any) => {
    state.settings.topicNamingPrompt = ''
    return state
  },
  '54': (state: any) => {
    try {
      if (state.shortcuts) {
        state.shortcuts.shortcuts.push({
          key: 'search_message',
          shortcut: [isMac ? 'Command' : 'Ctrl', 'F'],
          editable: true,
          enabled: true,
          system: false
        })
      }
      state.settings.sidebarIcons = {
        visible: DEFAULT_SIDEBAR_ICONS,
        disabled: []
      }
      return state
    } catch (error) {
      return state
    }
  },
  '55': (state: any) => {
    try {
      if (!state.settings.sidebarIcons) {
        state.settings.sidebarIcons = {
          visible: DEFAULT_SIDEBAR_ICONS,
          disabled: []
        }
      }
      return state
    } catch (error) {
      return state
    }
  },
  '57': (state: any) => {
    try {
      if (state.shortcuts) {
        state.shortcuts.shortcuts.push({
          key: 'mini_window',
          shortcut: [isMac ? 'Command' : 'Ctrl', 'E'],
          editable: true,
          enabled: false,
          system: true
        })
      }

      state.llm.providers.forEach((provider) => {
        if (provider.id === 'qwenlm') {
          // @ts-ignore eslint-disable-next-line
          asLegacy(provider).type = 'qwenlm'
        }
      })

      state.settings.enableQuickAssistant = false
      state.settings.clickTrayToShowQuickAssistant = true

      return state
    } catch (error) {
      return state
    }
  },
  '58': (state: any) => {
    try {
      if (state.shortcuts) {
        state.shortcuts.shortcuts.push(
          {
            key: 'clear_topic',
            shortcut: [isMac ? 'Command' : 'Ctrl', 'L'],
            editable: true,
            enabled: true,
            system: false
          },
          {
            key: 'toggle_new_context',
            shortcut: [isMac ? 'Command' : 'Ctrl', 'R'],
            editable: true,
            enabled: true,
            system: false
          }
        )
      }
      return state
    } catch (error) {
      return state
    }
  },
  '59': (state: any) => {
    try {
      addMiniApp(state, 'flowith')
      return state
    } catch (error) {
      return state
    }
  },
  '60': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.multiModelMessageStyle = 'fold'
      return state
    } catch (error) {
      return state
    }
  },
  '61': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'qwenlm') {
          // @ts-ignore eslint-disable-next-line
          asLegacy(provider).type = 'qwenlm'
        }
      })
      return state
    } catch (error) {
      return state
    }
  },
  '62': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'azure-openai') {
          asLegacy(provider).type = 'azure-openai'
        }
      })
      state.settings.translateModelPrompt = TRANSLATE_PROMPT
      return state
    } catch (error) {
      return state
    }
  },
  '63': (state: any) => {
    try {
      addMiniApp(state, '3mintop')
      return state
    } catch (error) {
      return state
    }
  },
  '64': (state: any) => {
    try {
      state.llm.providers = state.llm.providers.filter((provider) => provider.id !== 'qwenlm')
      addProvider(state, 'baidu-cloud')
      return state
    } catch (error) {
      return state
    }
  },
  '65': (state: any) => {
    try {
      // @ts-ignore expect error
      state.settings.targetLanguage = 'english'
      return state
    } catch (error) {
      return state
    }
  },
  '66': (state: any) => {
    try {
      addProvider(state, 'gitee-ai')
      addProvider(state, 'ppio')
      addMiniApp(state, 'aistudio')
      state.llm.providers = state.llm.providers.filter((provider) => provider.id !== 'graphrag-kylin-mountain')

      return state
    } catch (error) {
      return state
    }
  },
  '67': (state: any) => {
    try {
      addMiniApp(state, 'xiaoyi')
      addProvider(state, 'modelscope')
      addProvider(state, 'lmstudio')
      addProvider(state, 'perplexity')
      addProvider(state, 'infini')
      addProvider(state, 'dmxapi')

      state.llm.settings.lmstudio = {
        keepAliveTime: 5
      }

      return state
    } catch (error) {
      return state
    }
  },
  '68': (state: any) => {
    try {
      addMiniApp(state, 'notebooklm')
      addProvider(state, 'modelscope')
      addProvider(state, 'lmstudio')
      return state
    } catch (error) {
      return state
    }
  },
  '69': (state: any) => {
    try {
      addMiniApp(state, 'coze')
      // @ts-ignore eslint-disable-next-line
      state.settings.gridColumns = 2
      // @ts-ignore eslint-disable-next-line
      state.settings.gridPopoverTrigger = 'hover'
      return state
    } catch (error) {
      return state
    }
  },
  '70': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'dmxapi') {
          provider.apiHost = 'https://www.dmxapi.cn'
        }
      })
      return state
    } catch (error) {
      return state
    }
  },
  '71': (state: any) => {
    try {
      // minapp operations removed - no-op for migration compatibility
      state.settings.thoughtAutoCollapse = true

      return state
    } catch (error) {
      return state
    }
  },
  '72': (state: any) => {
    try {
      addMiniApp(state, 'monica')

      // remove duplicate lmstudio providers
      const emptyLmStudioProviderIndex = state.llm.providers.findLastIndex(
        (provider) => provider.id === 'lmstudio' && provider.models.length === 0
      )

      if (emptyLmStudioProviderIndex !== -1) {
        state.llm.providers.splice(emptyLmStudioProviderIndex, 1)
      }

      return state
    } catch (error) {
      return state
    }
  },
  '73': (state: any) => {
    try {
      if (state.websearch) {
        state.websearch.searchWithTime = true
        state.websearch.maxResults = 5
        state.websearch.excludeDomains = []
      }

      addProvider(state, 'lmstudio')
      addProvider(state, 'o3')
      state.llm.providers = moveProvider(state.llm.providers, 'o3', 2)

      state.assistants.assistants.forEach((assistant) => {
        const leadingEmoji = getLeadingEmoji(assistant.name)
        if (leadingEmoji) {
          assistant.emoji = leadingEmoji
          assistant.name = assistant.name.replace(leadingEmoji, '').trim()
        }
      })

      // @ts-ignore
      state.agents.agents.forEach((agent) => {
        const leadingEmoji = getLeadingEmoji(agent.name)
        if (leadingEmoji) {
          agent.emoji = leadingEmoji
          agent.name = agent.name.replace(leadingEmoji, '').trim()
        }
      })

      const defaultAssistantEmoji = getLeadingEmoji(state.assistants.defaultAssistant.name)

      if (defaultAssistantEmoji) {
        state.assistants.defaultAssistant.emoji = defaultAssistantEmoji
        state.assistants.defaultAssistant.name = state.assistants.defaultAssistant.name
          .replace(defaultAssistantEmoji, '')
          .trim()
      }

      return state
    } catch (error) {
      return state
    }
  },
  '74': (state: any) => {
    try {
      addProvider(state, 'xirang')
      return state
    } catch (error) {
      return state
    }
  },
  '75': (state: any) => {
    try {
      addMiniApp(state, 'you')
      addMiniApp(state, 'cici')
      addMiniApp(state, 'zhihu')
      return state
    } catch (error) {
      return state
    }
  },
  '76': (state: any) => {
    try {
      addProvider(state, 'tencent-cloud-ti')
      return state
    } catch (error) {
      return state
    }
  },
  '77': (state: any) => {
    try {
      addWebSearchProvider(state, 'searxng')
      addWebSearchProvider(state, 'exa')
      if (state.websearch) {
        state.websearch.providers.forEach((p) => {
          // @ts-ignore eslint-disable-next-line
          delete p.enabled
        })
      }
      return state
    } catch (error) {
      return state
    }
  },
  '78': (state: any) => {
    try {
      state.llm.providers = moveProvider(state.llm.providers, 'ppio', 9)
      state.llm.providers = moveProvider(state.llm.providers, 'infini', 10)
      removeMiniAppIconsFromState(state)
      return state
    } catch (error) {
      return state
    }
  },
  '79': (state: any) => {
    try {
      addProvider(state, 'gpustack')
      return state
    } catch (error) {
      return state
    }
  },
  '80': (state: any) => {
    try {
      addProvider(state, 'alayanew')
      state.llm.providers = moveProvider(state.llm.providers, 'alayanew', 10)
      return state
    } catch (error) {
      return state
    }
  },
  '81': (state: any) => {
    try {
      addProvider(state, 'copilot')
      return state
    } catch (error) {
      return state
    }
  },
  '82': (state: any) => {
    try {
      const runtimeState = state.runtime
      if (runtimeState?.webdavSync) {
        state.backup = state.backup || {}
        state.backup = {
          ...state.backup,
          webdavSync: {
            lastSyncTime: runtimeState.webdavSync.lastSyncTime || null,
            syncing: runtimeState.webdavSync.syncing || false,
            lastSyncError: runtimeState.webdavSync.lastSyncError || null
          }
        }
        delete runtimeState.webdavSync
      }
      return state
    } catch (error) {
      return state
    }
  },
  '83': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.messageNavigation = 'buttons'
      state.settings.launchOnBoot = false
      state.settings.launchToTray = false
      state.settings.trayOnClose = true
      return state
    } catch (error) {
      logger.error('migrate 83 error', error as Error)
      return state
    }
  },
  '84': (state: any) => {
    try {
      addProvider(state, 'voyageai')
      return state
    } catch (error) {
      logger.error('migrate 84 error', error as Error)
      return state
    }
  },
  '85': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.autoCheckUpdate = !state.settings.manualUpdateCheck
      // @ts-ignore eslint-disable-next-line
      delete state.settings.manualUpdateCheck
      // @ts-ignore eslint-disable-next-line
      state.settings.gridPopoverTrigger = 'click'
      return state
    } catch (error) {
      return state
    }
  },
  '86': (state: any) => {
    try {
      if (state?.mcp?.servers) {
        state.mcp.servers = state.mcp.servers.map((server) => ({
          ...server,
          id: nanoid()
        }))
      }
    } catch (error) {
      return state
    }
    return state
  },
  '87': (state: any) => {
    try {
      // @ts-ignore legacy minapp settings - removed in slimming refactor
      state.settings.maxKeepAliveMinapps = 3
      // @ts-ignore legacy minapp settings - removed in slimming refactor
      state.settings.showOpenedMinappsInSidebar = true
      return state
    } catch (error) {
      return state
    }
  },
  '88': (state: any) => {
    try {
      // Removed MCP feature: no auto-install backfill; terminal scrub strips the slice.
      void nanoid
      void state
      return state
    } catch (error) {
      return state
    }
  },
  '89': (state: any) => {
    try {
      removeMiniAppFromState(state, 'aistudio')
      return state
    } catch (error) {
      return state
    }
  },
  '90': (state: any) => {
    try {
      state.settings.enableDataCollection = true
      return state
    } catch (error) {
      return state
    }
  },
  '91': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.codeCacheable = false
      // @ts-ignore eslint-disable-next-line
      state.settings.codeCacheMaxSize = 1000
      // @ts-ignore eslint-disable-next-line
      state.settings.codeCacheTTL = 15
      // @ts-ignore eslint-disable-next-line
      state.settings.codeCacheThreshold = 2
      addProvider(state, 'qiniu')
      return state
    } catch (error) {
      return state
    }
  },
  '92': (state: any) => {
    try {
      addMiniApp(state, 'dangbei')
      state.llm.providers = moveProvider(state.llm.providers, 'qiniu', 12)
      return state
    } catch (error) {
      return state
    }
  },
  '93': (state: any) => {
    try {
      // Historical step only: `exportMenuOptions` has since been removed from
      // the settings slice, so this runs against a frozen local constant to
      // keep the version chain intact (migration 228 deletes it again).
      if (!state?.settings?.exportMenuOptions) {
        state.settings.exportMenuOptions = { ...HISTORIC_EXPORT_MENU_OPTIONS }
        return state
      }
      return state
    } catch (error) {
      return state
    }
  },
  '94': (state: any) => {
    try {
      // enableQuickPanelTriggers removed with QuickPanel; clean up if present
      if ('enableQuickPanelTriggers' in state.settings) {
        delete state.settings.enableQuickPanelTriggers
      }
      return state
    } catch (error) {
      return state
    }
  },
  '95': (state: any) => {
    try {
      addWebSearchProvider(state, 'local-google')
      addWebSearchProvider(state, 'local-bing')
      addWebSearchProvider(state, 'local-baidu')

      if (state.websearch) {
        if (isEmpty(state.websearch.subscribeSources)) {
          state.websearch.subscribeSources = []
        }
      }

      const qiniuProvider = state.llm.providers.find((provider) => provider.id === 'qiniu')
      if (qiniuProvider && isEmpty(qiniuProvider.models)) {
        qiniuProvider.models = SYSTEM_MODELS.qiniu
      }
      return state
    } catch (error) {
      return state
    }
  },
  '96': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.assistantIconType = state.settings?.showAssistantIcon ? 'model' : 'emoji'
      // @ts-ignore eslint-disable-next-line
      delete state.settings.showAssistantIcon
      return state
    } catch (error) {
      return state
    }
  },
  '97': (state: any) => {
    try {
      addMiniApp(state, 'zai')
      state.settings.webdavMaxBackups = 0
      if (state.websearch && state.websearch.providers) {
        state.websearch.providers.forEach((provider) => {
          provider.basicAuthUsername = ''
          provider.basicAuthPassword = ''
        })
      }
      return state
    } catch (error) {
      return state
    }
  },
  '98': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (legacyTypeOf(provider) === 'openai' && provider.id !== 'openai') {
          asLegacy(provider).type = 'openai-compatible'
        }
      })
      return state
    } catch (error) {
      return state
    }
  },
  '99': (state: any) => {
    try {
      state.settings.showPrompt = true

      addWebSearchProvider(state, 'bocha')

      updateWebSearchProvider(state, {
        id: 'exa',
        apiHost: 'https://api.exa.ai'
      })

      updateWebSearchProvider(state, {
        id: 'tavily',
        apiHost: 'https://api.tavily.com'
      })

      // Remove basic auth fields from exa and tavily
      if (state.websearch?.providers) {
        state.websearch.providers = state.websearch.providers.map((provider) => {
          if (provider.id === 'exa' || provider.id === 'tavily') {
            // oxlint-disable-next-line @typescript-eslint/no-unused-vars
            const { basicAuthUsername, basicAuthPassword, ...rest } = provider
            return rest
          }
          return provider
        })
      }
      return state
    } catch (error) {
      return state
    }
  },
  '100': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (['openai-compatible', 'openai'].includes(legacyTypeOf(provider))) {
          asLegacy(provider).type = 'openai'
        }
        if (provider.id === 'openai') {
          provider.type = 'openai-response'
        }
      })
      state.assistants.assistants.forEach((assistant) => {
        assistant.knowledgeRecognition = 'off'
      })
      return state
    } catch (error) {
      logger.error('migrate 100 error', error as Error)
      return state
    }
  },
  '101': (state: any) => {
    try {
      state.assistants.assistants.forEach((assistant) => {
        if (assistant.settings) {
          // @ts-ignore eslint-disable-next-line
          if (assistant.settings.enableToolUse) {
            // @ts-ignore eslint-disable-next-line
            assistant.settings.toolUseMode = assistant.settings.enableToolUse ? 'function' : 'prompt'
            // @ts-ignore eslint-disable-next-line
            delete assistant.settings.enableToolUse
          }
        }
      })
      if (state.shortcuts) {
        state.shortcuts.shortcuts.push({
          key: 'exit_fullscreen',
          shortcut: ['Escape'],
          editable: false,
          enabled: true,
          system: true
        })
      }
      return state
    } catch (error) {
      logger.error('migrate 101 error', error as Error)
      return state
    }
  },
  '102': (state: any) => {
    try {
      state.settings.openAI = {
        summaryText: 'off',
        serviceTier: 'auto',
        verbosity: 'medium'
      }

      // @ts-ignore eslint-disable-next-line
      state.settings.codeExecution = {
        enabled: false,
        timeoutMinutes: 1
      }
      // @ts-ignore eslint-disable-next-line
      state.settings.codeEditor = {
        enabled: false,
        themeLight: 'auto',
        themeDark: 'auto',
        highlightActiveLine: false,
        foldGutter: false,
        autocompletion: true,
        keymap: false
      }
      // @ts-ignore eslint-disable-next-line
      state.settings.codePreview = {
        themeLight: 'auto',
        themeDark: 'auto'
      }

      // @ts-ignore eslint-disable-next-line
      if (state.settings.codeStyle) {
        // @ts-ignore eslint-disable-next-line
        state.settings.codePreview.themeLight = state.settings.codeStyle
        // @ts-ignore eslint-disable-next-line
        state.settings.codePreview.themeDark = state.settings.codeStyle
      }

      // @ts-ignore eslint-disable-next-line
      delete state.settings.codeStyle
      // @ts-ignore eslint-disable-next-line
      delete state.settings.codeCacheable
      // @ts-ignore eslint-disable-next-line
      delete state.settings.codeCacheMaxSize
      // @ts-ignore eslint-disable-next-line
      delete state.settings.codeCacheTTL
      // @ts-ignore eslint-disable-next-line
      delete state.settings.codeCacheThreshold
      return state
    } catch (error) {
      logger.error('migrate 102 error', error as Error)
      return state
    }
  },
  '103': (state: any) => {
    try {
      if (state.shortcuts) {
        if (!state.shortcuts.shortcuts.find((shortcut) => shortcut.key === 'search_message_in_chat')) {
          state.shortcuts.shortcuts.push({
            key: 'search_message_in_chat',
            shortcut: [isMac ? 'Command' : 'Ctrl', 'F'],
            editable: true,
            enabled: true,
            system: false
          })
        }
        const searchMessageShortcut = state.shortcuts.shortcuts.find((shortcut) => shortcut.key === 'search_message')
        const targetShortcut = [isMac ? 'Command' : 'Ctrl', 'F']
        if (
          searchMessageShortcut &&
          Array.isArray(searchMessageShortcut.shortcut) &&
          searchMessageShortcut.shortcut.length === targetShortcut.length &&
          searchMessageShortcut.shortcut.every((v, i) => v === targetShortcut[i])
        ) {
          searchMessageShortcut.shortcut = [isMac ? 'Command' : 'Ctrl', 'Shift', 'F']
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 103 error', error as Error)
      return state
    }
  },
  '104': (state: any) => {
    try {
      addProvider(state, 'burncloud')
      state.llm.providers = moveProvider(state.llm.providers, 'burncloud', 10)
      return state
    } catch (error) {
      logger.error('migrate 104 error', error as Error)
      return state
    }
  },
  '105': (state: any) => {
    try {
      state.settings.notification = settingsInitialState.notification
      addMiniApp(state, 'google')
      if (!state.settings.openAI) {
        state.settings.openAI = {
          summaryText: 'off',
          serviceTier: 'auto',
          verbosity: 'medium'
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 105 error', error as Error)
      return state
    }
  },
  '106': (state: any) => {
    try {
      addProvider(state, 'tokenflux')
      state.llm.providers = moveProvider(state.llm.providers, 'tokenflux', 15)
      return state
    } catch (error) {
      logger.error('migrate 106 error', error as Error)
      return state
    }
  },
  '107': (state: any) => {
    try {
      // @ts-ignore legacy paintings state - removed in slimming refactor
      if (state.paintings && !state.paintings.dmxapi_paintings) {
        // @ts-ignore legacy paintings state - removed in slimming refactor
        state.paintings.dmxapi_paintings = []
      }
      return state
    } catch (error) {
      logger.error('migrate 107 error', error as Error)
      return state
    }
  },
  '108': (state: any) => {
    try {
      // @ts-ignore
      state.inputTools.toolOrder = DEFAULT_TOOL_ORDER
      state.inputTools.isCollapsed = false
      return state
    } catch (error) {
      logger.error('migrate 108 error', error as Error)
      return state
    }
  },
  '109': (state: any) => {
    try {
      state.settings.userTheme = settingsInitialState.userTheme
      return state
    } catch (error) {
      logger.error('migrate 109 error', error as Error)
      return state
    }
  },
  '110': (state: any) => {
    try {
      // @ts-ignore legacy paintings state - removed in slimming refactor
      if (state.paintings && !state.paintings.tokenflux_paintings) {
        // @ts-ignore legacy paintings state - removed in slimming refactor
        state.paintings.tokenflux_paintings = []
      }
      state.settings.testPlan = false
      return state
    } catch (error) {
      logger.error('migrate 110 error', error as Error)
      return state
    }
  },
  '111': (state: any) => {
    try {
      if (
        state.llm.translateModel?.provider === 'silicon' &&
        state.llm.translateModel?.id === 'meta-llama/Llama-3.3-70B-Instruct'
      ) {
        state.llm.translateModel = SYSTEM_MODELS.defaultModel[2]
      }

      return state
    } catch (error) {
      logger.error('migrate 111 error', error as Error)
      return state
    }
  },
  '112': (state: any) => {
    try {
      addProvider(state, 'cephalon')
      addProvider(state, '302ai')
      addProvider(state, 'lanyun')
      state.llm.providers = moveProvider(state.llm.providers, 'cephalon', 13)
      state.llm.providers = moveProvider(state.llm.providers, '302ai', 14)
      state.llm.providers = moveProvider(state.llm.providers, 'lanyun', 15)
      return state
    } catch (error) {
      logger.error('migrate 112 error', error as Error)
      return state
    }
  },
  '113': (state: any) => {
    try {
      addProvider(state, 'vertexai')
      if (!state.llm.settings.vertexai) {
        state.llm.settings.vertexai = (llmInitialState.settings as any).vertexai
      }
      updateProvider(state, 'gemini', {
        isVertex: false
      })
      updateProvider(state, 'vertexai', {
        isVertex: true
      })
      return state
    } catch (error) {
      logger.error('migrate 113 error', error as Error)
      return state
    }
  },
  '114': (state: any) => {
    try {
      if (state.settings && state.settings.exportMenuOptions) {
        if (typeof state.settings.exportMenuOptions.plain_text === 'undefined') {
          state.settings.exportMenuOptions.plain_text = HISTORIC_EXPORT_MENU_OPTIONS.plain_text
        }
      }
      if (state.settings) {
        state.settings.enableSpellCheck = false
        state.settings.spellCheckLanguages = []
      }
      return state
    } catch (error) {
      logger.error('migrate 114 error', error as Error)
      return state
    }
  },
  '115': (state: any) => {
    try {
      state.assistants.assistants.forEach((assistant) => {
        if (!assistant.settings) {
          assistant.settings = {
            temperature: DEFAULT_TEMPERATURE,
            contextCount: DEFAULT_CONTEXTCOUNT,
            topP: 1,
            toolUseMode: 'prompt',
            customParameters: [],
            streamOutput: true,
            enableMaxTokens: false
          }
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 115 error', error as Error)
      return state
    }
  },
  '116': (state: any) => {
    try {
      if (state.websearch) {
        // migrate contentLimit to cutoffLimit
        // @ts-ignore eslint-disable-next-line
        if (state.websearch.contentLimit) {
          state.websearch.compressionConfig = {
            method: 'cutoff',
            cutoffUnit: 'char',
            // @ts-ignore eslint-disable-next-line
            cutoffLimit: state.websearch.contentLimit
          }
        } else {
          state.websearch.compressionConfig = {
            method: 'none',
            cutoffUnit: 'char'
          }
        }

        // @ts-ignore eslint-disable-next-line
        delete state.websearch.contentLimit
      }
      if (state.settings) {
        state.settings.testChannel = UpgradeChannel.LATEST
      }

      return state
    } catch (error) {
      logger.error('migrate 116 error', error as Error)
      return state
    }
  },
  '117': (state: any) => {
    try {
      const ppioProvider = state.llm.providers.find((provider) => provider.id === 'ppio')
      const modelsToRemove = [
        'qwen/qwen-2.5-72b-instruct',
        'qwen/qwen2.5-32b-instruct',
        'meta-llama/llama-3.1-70b-instruct',
        'meta-llama/llama-3.1-8b-instruct',
        '01-ai/yi-1.5-34b-chat',
        '01-ai/yi-1.5-9b-chat',
        'thudm/glm-z1-32b-0414',
        'thudm/glm-z1-9b-0414'
      ]
      if (ppioProvider) {
        updateProvider(state, 'ppio', {
          models: [
            ...ppioProvider.models.filter((model) => !modelsToRemove.includes(model.id)),
            ...SYSTEM_MODELS.ppio.filter(
              (systemModel) => !ppioProvider.models.some((existingModel) => existingModel.id === systemModel.id)
            )
          ],
          apiHost: 'https://api.ppinfra.com/v3/openai/'
        })
      }
      state.assistants.assistants.forEach((assistant) => {
        if (assistant.settings && assistant.settings.streamOutput === undefined) {
          assistant.settings = {
            ...assistant.settings,
            streamOutput: true
          }
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 117 error', error as Error)
      return state
    }
  },
  '118': (state: any) => {
    try {
      addProvider(state, 'ph8')
      state.llm.providers = moveProvider(state.llm.providers, 'ph8', 14)

      if (!state.settings.userId) {
        state.settings.userId = uuid()
      }

      state.llm.providers.forEach((provider) => {
        if (provider.id === 'mistral') {
          asLegacy(provider).type = 'mistral'
        }
      })

      return state
    } catch (error) {
      logger.error('migrate 118 error', error as Error)
      return state
    }
  },
  '119': (state: any) => {
    try {
      addProvider(state, 'new-api')
      state.llm.providers = moveProvider(state.llm.providers, 'new-api', 16)
      state.settings.disableHardwareAcceleration = false
      // migrate to enable memory feature on sidebar
      if (state.settings && state.settings.sidebarIcons) {
        // Check if 'memory' is not already in visible icons
        if (!state.settings.sidebarIcons.visible.includes('memory' as any)) {
          state.settings.sidebarIcons.visible = [...state.settings.sidebarIcons.visible, 'memory' as any]
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 119 error', error as Error)
      return state
    }
  },
  '120': (state: any) => {
    try {
      // migrate to remove memory feature from sidebar (moved to settings)
      if (state.settings && state.settings.sidebarIcons) {
        // Remove 'memory' from visible icons if present
        state.settings.sidebarIcons.visible = state.settings.sidebarIcons.visible.filter(
          (icon) => icon !== ('memory' as any)
        )
        // Remove 'memory' from disabled icons if present
        state.settings.sidebarIcons.disabled = state.settings.sidebarIcons.disabled.filter(
          (icon) => icon !== ('memory' as any)
        )
      }

      if (!state.settings.s3) {
        state.settings.s3 = settingsInitialState.s3
      }

      const langMap: Record<string, TranslateLanguageCode> = {
        english: 'en-us',
        chinese: 'zh-cn',
        'chinese-traditional': 'zh-tw',
        japanese: 'ja-jp',
        russian: 'ru-ru'
      }

      const origin = state.settings.targetLanguage
      const newLang = langMap[origin]
      if (newLang) state.settings.targetLanguage = newLang
      else state.settings.targetLanguage = 'en-us'

      state.llm.providers.forEach((provider) => {
        if (provider.id === 'azure-openai') {
          asLegacy(provider).type = 'azure-openai'
        }
      })

      state.settings.localBackupMaxBackups = 0
      state.settings.localBackupSkipBackupFile = false
      state.settings.localBackupDir = ''
      state.settings.localBackupAutoSync = false
      state.settings.localBackupSyncInterval = 0
      return state
    } catch (error) {
      logger.error('migrate 120 error', error as Error)
      return state
    }
  },
  '121': (state: any) => {
    try {
      const { toolOrder } = state.inputTools
      const urlContextKey = 'url_context'
      // @ts-ignore
      if (!toolOrder.visible.includes(urlContextKey)) {
        // @ts-ignore
        const webSearchIndex = toolOrder.visible.indexOf('web_search')
        // @ts-ignore
        const knowledgeBaseIndex = toolOrder.visible.indexOf('knowledge_base')
        if (webSearchIndex !== -1) {
          // @ts-ignore
          toolOrder.visible.splice(webSearchIndex, 0, urlContextKey)
        } else if (knowledgeBaseIndex !== -1) {
          // @ts-ignore
          toolOrder.visible.splice(knowledgeBaseIndex, 0, urlContextKey)
        } else {
          // @ts-ignore
          toolOrder.visible.push(urlContextKey)
        }
      }

      for (const assistant of state.assistants.assistants) {
        if (assistant.settings?.toolUseMode === 'prompt' && isMigrationFunctionCallingModel(assistant.model)) {
          assistant.settings.toolUseMode = 'function'
        }
      }

      if (state.settings && typeof state.settings.webdavDisableStream === 'undefined') {
        state.settings.webdavDisableStream = false
      }

      return state
    } catch (error) {
      logger.error('migrate 121 error', error as Error)
      return state
    }
  },
  '122': (state: any) => {
    try {
      state.settings.navbarPosition = 'left'
      return state
    } catch (error) {
      logger.error('migrate 122 error', error as Error)
      return state
    }
  },

  '123': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        provider.models.forEach((model) => {
          if (model.type && Array.isArray(model.type)) {
            model.capabilities = model.type.map((t) => ({
              type: t,
              isUserSelected: true
            }))
            delete model.type
          }
        })
      })

      const lanyunProvider = state.llm.providers.find((provider) => provider.id === 'lanyun')
      if (lanyunProvider && lanyunProvider.models.length === 0) {
        updateProvider(state, 'lanyun', { models: SYSTEM_MODELS.lanyun })
      }

      return state
    } catch (error) {
      logger.error('migrate 123 error', error as Error)
      return state
    }
  }, // 1.5.4
  '124': (state: any) => {
    try {
      state.assistants.assistants.forEach((assistant) => {
        if (assistant.settings && !assistant.settings.toolUseMode) {
          assistant.settings.toolUseMode = 'prompt'
        }
      })

      const updateModelTextDelta = (model?: Model) => {
        if (model) {
          model.supported_text_delta = true
          if (isMigrationNotSupportTextDeltaModel(model)) {
            model.supported_text_delta = false
          }
        }
      }

      state.llm.providers.forEach((provider) => {
        provider.models.forEach((model) => {
          updateModelTextDelta(model)
        })
      })
      state.assistants.assistants.forEach((assistant) => {
        updateModelTextDelta(assistant.defaultModel)
        updateModelTextDelta(assistant.model)
      })

      updateModelTextDelta(state.llm.defaultModel)
      updateModelTextDelta(state.llm.topicNamingModel)
      updateModelTextDelta(state.llm.translateModel)

      if (state.assistants.defaultAssistant.model) {
        updateModelTextDelta(state.assistants.defaultAssistant.model)
        updateModelTextDelta(state.assistants.defaultAssistant.defaultModel)
      }

      addProvider(state, 'aws-bedrock')

      // 初始化 awsBedrock 设置 (history-only: retired in 222)
      if (!state.llm.settings.awsBedrock) {
        state.llm.settings.awsBedrock = (llmInitialState.settings as any).awsBedrock
      }

      return state
    } catch (error) {
      logger.error('migrate 124 error', error as Error)
      return state
    }
  },
  '125': (state: any) => {
    try {
      // Initialize API server configuration if not present
      if (!state.settings.apiServer) {
        state.settings.apiServer = {
          enabled: false,
          host: API_SERVER_DEFAULTS.HOST,
          port: API_SERVER_DEFAULTS.PORT,
          apiKey: `cs-sk-${uuid()}`
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 125 error', error as Error)
      return state
    }
  },
  '126': (state: any) => {
    try {
      state.knowledge.bases.forEach((base) => {
        // @ts-ignore eslint-disable-next-line
        if (base.preprocessOrOcrProvider) {
          // @ts-ignore eslint-disable-next-line
          base.preprocessProvider = base.preprocessOrOcrProvider
          // @ts-ignore eslint-disable-next-line
          delete base.preprocessOrOcrProvider
          // @ts-ignore eslint-disable-next-line
          if (base.preprocessProvider.type === 'ocr') {
            // @ts-ignore eslint-disable-next-line
            delete base.preprocessProvider
          }
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 126 error', error as Error)
      return state
    }
  },
  '127': (state: any) => {
    try {
      addProvider(state, 'poe')

      // 迁移api选项设置
      state.llm.providers.forEach((provider) => {
        // 新字段默认支持
        const changes = {
          isNotSupportArrayContent: false,
          isNotSupportDeveloperRole: false,
          isNotSupportStreamOptions: false
        }
        if (!isSupportArrayContentProvider(provider) || provider.isNotSupportArrayContent) {
          // 原本开启了兼容模式的provider不受影响
          changes.isNotSupportArrayContent = true
        }
        if (!isSupportDeveloperRoleProvider(provider)) {
          changes.isNotSupportDeveloperRole = true
        }
        if (!isSupportStreamOptionsProvider(provider)) {
          changes.isNotSupportStreamOptions = true
        }
        updateProvider(state, provider.id, changes)
      })

      // 迁移以前删除掉的内置提供商
      for (const provider of state.llm.providers) {
        if (provider.isSystem && !isSystemProvider(provider)) {
          updateProvider(state, provider.id, { isSystem: false })
        }
      }

      if (!state.settings.proxyBypassRules) {
        state.settings.proxyBypassRules = defaultByPassRules
      }
      return state
    } catch (error) {
      logger.error('migrate 127 error', error as Error)
      return state
    }
  },
  '128': (state: any) => {
    try {
      // 迁移 service tier 设置
      const openai = state.llm.providers.find((provider) => provider.id === SystemProviderIds.openai)
      const serviceTier = state.settings.openAI.serviceTier
      if (openai) {
        openai.serviceTier = serviceTier
      }

      // @ts-ignore eslint-disable-next-line
      if (state.settings.codePreview) {
        // @ts-ignore eslint-disable-next-line
        state.settings.codeViewer = state.settings.codePreview
      } else {
        state.settings.codeViewer = {
          themeLight: 'auto',
          themeDark: 'auto'
        }
      }

      return state
    } catch (error) {
      logger.error('migrate 128 error', error as Error)
      return state
    }
  },
  '129': (state: any) => {
    try {
      // 聚合 api options
      state.llm.providers.forEach((p) => {
        if (isSystemProvider(p)) {
          updateProvider(state, p.id, { apiOptions: undefined })
        } else {
          const changes: ProviderApiOptions = {
            isNotSupportArrayContent: p.isNotSupportArrayContent,
            isNotSupportServiceTier: p.isNotSupportServiceTier,
            isNotSupportDeveloperRole: p.isNotSupportDeveloperRole,
            isNotSupportStreamOptions: p.isNotSupportStreamOptions
          }
          updateProvider(state, p.id, { apiOptions: changes })
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 129 error', error as Error)
      return state
    }
  },
  '130': (state: any) => {
    try {
      if (state.settings && state.settings.openAI && !state.settings.openAI.verbosity) {
        state.settings.openAI.verbosity = 'medium'
      }
      // 为 nutstore 添加备份数量限制的默认值
      if (state.nutstore && state.nutstore.nutstoreMaxBackups === undefined) {
        state.nutstore.nutstoreMaxBackups = 0
      }
      return state
    } catch (error) {
      logger.error('migrate 130 error', error as Error)
      return state
    }
  },
  '131': (state: any) => {
    try {
      // @ts-ignore eslint-disable-next-line
      state.settings.mathEnableSingleDollar = true
      return state
    } catch (error) {
      logger.error('migrate 131 error', error as Error)
      return state
    }
  },
  '132': (state: any) => {
    try {
      state.llm.providers.forEach((p) => {
        // 如果原本是undefined则不做改动，静默从默认支持改为默认不支持
        if (p.apiOptions?.isNotSupportDeveloperRole) {
          p.apiOptions.isSupportDeveloperRole = !p.apiOptions.isNotSupportDeveloperRole
        }
        if (p.apiOptions?.isNotSupportServiceTier) {
          p.apiOptions.isSupportServiceTier = !p.apiOptions.isNotSupportServiceTier
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 132 error', error as Error)
      return state
    }
  },
  '133': (state: any) => {
    try {
      return state
    } catch (error) {
      logger.error('migrate 133 error', error as Error)
      return state
    }
  },
  '134': (state: any) => {
    try {
      state.llm.quickModel = state.llm.topicNamingModel

      return state
    } catch (error) {
      logger.error('migrate 134 error', error as Error)
      return state
    }
  },
  '135': (state: any) => {
    try {
      if (!state.assistants.defaultAssistant.settings) {
        state.assistants.defaultAssistant.settings = MIGRATION_DEFAULT_ASSISTANT_SETTINGS as any
      } else if (!state.assistants.defaultAssistant.settings.toolUseMode) {
        state.assistants.defaultAssistant.settings.toolUseMode = 'prompt'
      }
      return state
    } catch (error) {
      logger.error('migrate 135 error', error as Error)
      return state
    }
  },
  '136': (state: any) => {
    try {
      state.settings.sidebarIcons.visible = [...new Set(state.settings.sidebarIcons.visible)].filter((icon: any) =>
        (DEFAULT_SIDEBAR_ICONS as readonly unknown[]).includes(icon)
      )
      state.settings.sidebarIcons.disabled = [...new Set(state.settings.sidebarIcons.disabled)].filter((icon: any) =>
        (DEFAULT_SIDEBAR_ICONS as readonly unknown[]).includes(icon)
      )
      return state
    } catch (error) {
      logger.error('migrate 136 error', error as Error)
      return state
    }
  },
  '137': (state: any) => {
    try {
      // History-only legacy OCR shape (store-free inline literal; the OCR
      // config module is deleted). Minimal shape sufficient for replay; the
      // terminal 227 scrub deletes the slice.
      state.ocr = {
        providers: [{ id: 'tesseract', name: 'Tesseract', capabilities: { image: true }, config: {} }],
        imageProviderId: 'tesseract'
      }
      state.translate.translateInput = ''
      return state
    } catch (error) {
      logger.error('migrate 137 error', error as Error)
      return state
    }
  },
  '138': (state: any) => {
    try {
      addOcrProvider(state, { id: 'system', name: 'System', capabilities: { image: true }, config: {} })
      return state
    } catch (error) {
      logger.error('migrate 138 error', error as Error)
      return state
    }
  },
  '139': (state: any) => {
    try {
      addProvider(state, 'cherryin')
      state.llm.providers = moveProvider(state.llm.providers, 'cherryin', 1)

      const zhipuProvider = state.llm.providers.find((p) => p.id === 'zhipu')

      if (zhipuProvider) {
        // Update zhipu model list
        if (!zhipuProvider.enabled) {
          zhipuProvider.models = SYSTEM_MODELS.zhipu
        }

        // Update zhipu model list
        if (zhipuProvider.models.length === 0) {
          zhipuProvider.models = SYSTEM_MODELS.zhipu
        }

        // Add zhipu web search provider
        addWebSearchProvider(state, 'zhipu')

        // Update zhipu web search provider api key
        if (zhipuProvider.apiKey) {
          state?.websearch?.providers.forEach((provider) => {
            if (provider.id === 'zhipu') {
              provider.apiKey = zhipuProvider.apiKey
            }
          })
        }
      }

      return state
    } catch (error) {
      logger.error('migrate 139 error', error as Error)
      return state
    }
  },
  '140': (state: any) => {
    try {
      // paintings state removed in slimming refactor
      return state
    } catch (error) {
      logger.error('migrate 140 error', error as Error)
      return state
    }
  },
  '141': (state: any) => {
    try {
      if (state.settings && state.settings.sidebarIcons) {
        // Check if 'notes' is not already in visible icons
        if (!state.settings.sidebarIcons.visible.includes('notes')) {
          state.settings.sidebarIcons.visible = [...state.settings.sidebarIcons.visible, 'notes']
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 141 error', error as Error)
      return state
    }
  },
  '142': (state: any) => {
    try {
      // Initialize notes settings if not present
      if (!state.note) {
        state.note = notesInitialState
      }
      return state
    } catch (error) {
      logger.error('migrate 142 error', error as Error)
      return state
    }
  },
  '143': (state: any) => {
    try {
      addMiniApp(state, 'longcat')
      return state
    } catch (error) {
      return state
    }
  },
  '144': (state: any) => {
    try {
      if (state.settings) {
        state.settings.confirmDeleteMessage = settingsInitialState.confirmDeleteMessage
        state.settings.confirmRegenerateMessage = settingsInitialState.confirmRegenerateMessage
      }
      return state
    } catch (error) {
      logger.error('migrate 144 error', error as Error)
      return state
    }
  },
  '145': (state: any) => {
    try {
      if (state.settings) {
        if (state.settings.showMessageOutline === undefined || state.settings.showMessageOutline === null) {
          state.settings.showMessageOutline = false
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 145 error', error as Error)
      return state
    }
  },
  '146': (state: any) => {
    try {
      // Migrate showWorkspace from settings to note store
      if (state.settings && state.note) {
        const showWorkspaceValue = state.settings?.showWorkspace
        if (showWorkspaceValue !== undefined) {
          // @ts-ignore eslint-disable-next-line
          state.note.settings.showWorkspace = showWorkspaceValue
          // Remove from settings
          delete state.settings.showWorkspace
          // @ts-ignore eslint-disable-next-line
        } else if (state.note.settings.showWorkspace === undefined) {
          // Set default value if not exists
          // @ts-ignore eslint-disable-next-line
          state.note.settings.showWorkspace = true
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 146 error', error as Error)
      return state
    }
  },
  '147': (state: any) => {
    try {
      state.knowledge.bases.forEach((base) => {
        if (base.framework) {
          delete base.framework
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 147 error', error as Error)
      return state
    }
  },
  '148': (state: any) => {
    try {
      addOcrProvider(state, { id: 'paddleocr', name: 'PaddleOCR', capabilities: { image: true }, config: {} })
      return state
    } catch (error) {
      logger.error('migrate 148 error', error as Error)
      return state
    }
  },
  '149': (state: any) => {
    try {
      state.knowledge.bases.forEach((base) => {
        if (base.framework) {
          delete base.framework
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 149 error', error as Error)
      return state
    }
  },
  '150': (state: any) => {
    try {
      addShortcuts(state, ['rename_topic'], 'new_topic')
      addShortcuts(state, ['edit_last_user_message'], 'copy_last_message')
      return state
    } catch (error) {
      logger.error('migrate 150 error', error as Error)
      return state
    }
  },
  '151': (state: any) => {
    try {
      if (state.settings) {
        // @ts-ignore eslint-disable-next-line
        state.settings.codeFancyBlock = true
      }
      return state
    } catch (error) {
      logger.error('migrate 151 error', error as Error)
      return state
    }
  },
  '152': (state: any) => {
    try {
      state.translate.settings = {
        autoCopy: false
      }
      return state
    } catch (error) {
      logger.error('migrate 152 error', error as Error)
      return state
    }
  },
  '153': (state: any) => {
    try {
      if (state.note.settings) {
        state.note.settings.fontSize = notesInitialState.settings.fontSize
        state.note.settings.showTableOfContents = notesInitialState.settings.showTableOfContents
      }
      return state
    } catch (error) {
      logger.error('migrate 153 error', error as Error)
      return state
    }
  },
  '154': (state: any) => {
    try {
      if (state.settings.userTheme) {
        state.settings.userTheme.userFontFamily = settingsInitialState.userTheme.userFontFamily
        state.settings.userTheme.userCodeFontFamily = settingsInitialState.userTheme.userCodeFontFamily
      }
      return state
    } catch (error) {
      logger.error('migrate 154 error', error as Error)
      return state
    }
  },
  '155': (state: any) => {
    try {
      state.knowledge.bases.forEach((base) => {
        if (base.framework) {
          delete base.framework
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 155 error', error as Error)
      return state
    }
  },
  '156': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === SystemProviderIds.anthropic) {
          if (provider.apiHost.endsWith('/')) {
            provider.apiHost = provider.apiHost.slice(0, -1)
          }
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 156 error', error as Error)
      return state
    }
  },
  '157': (state: any) => {
    try {
      addProvider(state, 'aionly')
      state.llm.providers = moveProvider(state.llm.providers, 'aionly', 10)

      const cherryinProvider = state.llm.providers.find((provider) => provider.id === 'cherryin')

      if (cherryinProvider) {
        updateProvider(state, 'cherryin', {
          apiHost: 'https://open.cherryin.ai',
          models: []
        })
      }

      if (state.llm.defaultModel?.provider === 'cherryin') {
        state.llm.defaultModel.provider = 'cherryai'
      }

      if (state.llm.quickModel?.provider === 'cherryin') {
        state.llm.quickModel.provider = 'cherryai'
      }

      if (state.llm.translateModel?.provider === 'cherryin') {
        state.llm.translateModel.provider = 'cherryai'
      }

      state.assistants.assistants.forEach((assistant) => {
        if (assistant.model?.provider === 'cherryin') {
          assistant.model.provider = 'cherryai'
        }
        if (assistant.defaultModel?.provider === 'cherryin') {
          assistant.defaultModel.provider = 'cherryai'
        }
      })

      // @ts-ignore
      state.agents.agents.forEach((agent) => {
        // @ts-ignore model is not defined in Agent
        if (agent.model?.provider === 'cherryin') {
          // @ts-ignore model is not defined in Agent
          agent.model.provider = 'cherryai'
        }
        if (agent.defaultModel?.provider === 'cherryin') {
          agent.defaultModel.provider = 'cherryai'
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 157 error', error as Error)
      return state
    }
  },
  '158': (state: any) => {
    try {
      state.llm.providers = state.llm.providers.filter((provider) => provider.id !== 'cherryin')
      addProvider(state, 'longcat')
      return state
    } catch (error) {
      logger.error('migrate 158 error', error as Error)
      return state
    }
  },
  '159': (state: any) => {
    try {
      addProvider(state, 'ovms')
      fixMissingProvider(state)
      return state
    } catch (error) {
      logger.error('migrate 158 error', error as Error)
      return state
    }
  },
  '161': (state: any) => {
    try {
      removeMiniAppFromState(state, 'nm-search')
      removeMiniAppFromState(state, 'hika')
      removeMiniAppFromState(state, 'hugging-chat')
      addProvider(state, 'cherryin')
      state.llm.providers = moveProvider(state.llm.providers, 'cherryin', 1)
      return state
    } catch (error) {
      logger.error('migrate 161 error', error as Error)
      return state
    }
  },
  '167': (state: any) => {
    try {
      addProvider(state, 'huggingface')
      return state
    } catch (error) {
      logger.error('migrate 167 error', error as Error)
      return state
    }
  },
  '168': (state: any) => {
    try {
      addPreprocessProviders(state, 'open-mineru')
      return state
    } catch (error) {
      logger.error('migrate 168 error', error as Error)
      return state
    }
  },
  '169': (state: any) => {
    try {
      if (state?.mcp?.servers) {
        state.mcp.servers = state.mcp.servers.map((server) => {
          const inferredSource =
            server?.type === 'inMemory' && typeof server?.name === 'string' && server.name.startsWith('@cherry/')
              ? 'builtin'
              : 'unknown'
          return {
            ...server,
            installSource: inferredSource
          }
        })
      }
      return state
    } catch (error) {
      logger.error('migrate 169 error', error as Error)
      return state
    }
  },
  '170': (state: any) => {
    try {
      addProvider(state, 'sophnet')
      state.llm.providers = moveProvider(state.llm.providers, 'sophnet', 17)
      return state
    } catch (error) {
      logger.error('migrate 170 error', error as Error)
      return state
    }
  },
  '171': (state: any) => {
    try {
      // Ensure aws-bedrock provider exists (history-only: retired in 222)
      addProvider(state, 'aws-bedrock')

      // Ensure awsBedrock settings exist and have all required fields
      if (!state.llm.settings.awsBedrock) {
        state.llm.settings.awsBedrock = (llmInitialState.settings as any).awsBedrock
      } else {
        // For users who have awsBedrock but missing new fields (authType and apiKey)
        if (!state.llm.settings.awsBedrock.authType) {
          state.llm.settings.awsBedrock.authType = 'iam'
        }
        if (state.llm.settings.awsBedrock.apiKey === undefined) {
          state.llm.settings.awsBedrock.apiKey = ''
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 171 error', error as Error)
      return state
    }
  },
  '172': (state: any) => {
    try {
      // Add ling and huggingchat mini apps
      addMiniApp(state, 'ling')
      addMiniApp(state, 'huggingchat')

      // Add ovocr provider (history-only inline literal; OCR config deleted)
      addOcrProvider(state, { id: 'ovocr', name: 'Intel OV(NPU) OCR', capabilities: { image: true }, config: {} })

      // Migrate agents to assistants presets
      // @ts-ignore
      if (state?.agents?.agents) {
        // @ts-ignore
        state.assistants.presets = [...state.agents.agents]
        // @ts-ignore
        delete state.agents.agents
      }

      // Initialize assistants presets
      if (state.assistants.presets === undefined) {
        state.assistants.presets = []
      }

      // Migrate assistants presets
      state.assistants.presets.forEach((preset) => {
        if (!preset.settings) {
          preset.settings = MIGRATION_DEFAULT_ASSISTANT_SETTINGS as unknown as typeof preset.settings
        } else if (!preset.settings.toolUseMode) {
          preset.settings.toolUseMode = MIGRATION_DEFAULT_ASSISTANT_SETTINGS.toolUseMode
        }
      })

      // Migrate sidebar icons: filter out removed 'store' icon
      if (state.settings.sidebarIcons) {
        state.settings.sidebarIcons.visible = state.settings.sidebarIcons.visible.filter(
          (icon) => (icon as string) !== 'store'
        )
        state.settings.sidebarIcons.disabled = state.settings.sidebarIcons.disabled.filter(
          (icon) => (icon as string) !== 'store'
        )
      }
      // Migrate llm providers
      state.llm.providers.forEach((provider) => {
        if (provider.id === SystemProviderIds['new-api'] && legacyTypeOf(provider) !== 'new-api') {
          asLegacy(provider).type = 'new-api'
        }

        switch (provider.id) {
          case 'deepseek':
            provider.anthropicApiHost = 'https://api.deepseek.com/anthropic'
            break
          case 'moonshot':
            provider.anthropicApiHost = 'https://api.moonshot.cn/anthropic'
            break
          case 'zhipu':
            provider.anthropicApiHost = 'https://open.bigmodel.cn/api/anthropic'
            break
          case 'dashscope':
            provider.anthropicApiHost = 'https://dashscope.aliyuncs.com/apps/anthropic'
            break
          case 'modelscope':
            provider.anthropicApiHost = 'https://api-inference.modelscope.cn'
            break
          case 'aihubmix':
            provider.anthropicApiHost = 'https://aihubmix.com'
            break
          case 'new-api':
            provider.anthropicApiHost = provider.apiHost
            break
          case 'grok':
            provider.anthropicApiHost = 'https://api.x.ai'
            break
          case 'cherryin':
            provider.anthropicApiHost = 'https://open.cherryin.net'
            break
          case 'longcat':
            provider.anthropicApiHost = 'https://api.longcat.chat/anthropic'
            break
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 172 error', error as Error)
      return state
    }
  },
  '173': (state: any) => {
    try {
      // Migrate toolOrder from global state to scope-based state.
      // Historical: persisted Session-scope tool order default. The Agent
      // Session scope is retired, so the historical literal is inlined and the
      // field is only written to persisted state from older versions.
      const inputTools = state.inputTools as unknown as {
        sessionToolOrder?: { visible: string[]; hidden: string[] }
      }
      if (state.inputTools && !inputTools.sessionToolOrder) {
        inputTools.sessionToolOrder = {
          visible: ['create_session', 'permission_mode', 'slash_commands', 'attachment'],
          hidden: []
        }
      }
      return state
    } catch (error) {
      logger.error('migrate 173 error', error as Error)
      return state
    }
  },
  '174': (state: any) => {
    try {
      addProvider(state, SystemProviderIds.longcat)

      addProvider(state, 'gateway')
      addProvider(state, 'cerebras')
      state.llm.providers.forEach((provider) => {
        if (provider.id === SystemProviderIds.minimax) {
          provider.anthropicApiHost = 'https://api.minimaxi.com/anthropic'
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 174 error', error as Error)
      return state
    }
  },
  '175': (state: any) => {
    try {
      state.assistants.assistants.forEach((assistant) => {
        // @ts-ignore
        if (assistant.settings?.reasoning_effort === 'off') {
          // @ts-ignore
          assistant.settings.reasoning_effort = 'none'
        }
        // @ts-ignore
        if (assistant.settings?.reasoning_effort_cache === 'off') {
          // @ts-ignore
          assistant.settings.reasoning_effort_cache = 'none'
        }
      })
      logger.info('migrate 175 success')
      return state
    } catch (error) {
      logger.error('migrate 175 error', error as Error)
      return state
    }
  },
  '176': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === SystemProviderIds.qiniu) {
          provider.anthropicApiHost = 'https://api.qnaigc.com'
        }
        if (provider.id === SystemProviderIds.longcat) {
          provider.anthropicApiHost = 'https://api.longcat.chat/anthropic'
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 176 error', error as Error)
      return state
    }
  },
  '177': (state: any) => {
    try {
      if (state.settings.openAI.summaryText === 'off') {
        state.settings.openAI.summaryText = 'auto'
      }
      logger.info('migrate 177 success')
      return state
    } catch (error) {
      logger.error('migrate 177 error', error as Error)
      return state
    }
  },
  '178': (state: any) => {
    try {
      const groq = state.llm.providers.find((p) => p.id === SystemProviderIds.groq)
      if (groq) {
        groq.verbosity = undefined
      }
      logger.info('migrate 178 success')
      return state
    } catch (error) {
      logger.error('migrate 178 error', error as Error)
      return state
    }
  },
  '179': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        switch (provider.id) {
          case SystemProviderIds.silicon:
            provider.anthropicApiHost = 'https://api.siliconflow.cn'
            break
          case SystemProviderIds.qiniu:
            provider.anthropicApiHost = 'https://api.qnaigc.com'
            break
          case SystemProviderIds.dmxapi:
            provider.anthropicApiHost = provider.apiHost
            break
        }
      })
      logger.info('migrate 179 success')
      return state
    } catch (error) {
      logger.error('migrate 179 error', error as Error)
      return state
    }
  },
  '181': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'ai-gateway') {
          provider.id = SystemProviderIds.gateway
        }
        // Also update model.provider references to avoid orphaned models
        provider.models?.forEach((model) => {
          if (model.provider === 'ai-gateway') {
            model.provider = SystemProviderIds.gateway
          }
        })
        if (legacyTypeOf(provider) === 'ai-gateway') {
          asLegacy(provider).type = 'gateway'
        }
      })
      logger.info('migrate 181 success')
      return state
    } catch (error) {
      logger.error('migrate 181 error', error as Error)
      return state
    }
  },
  '182': (state: any) => {
    try {
      // Initialize streamOptions in settings.openAI if not exists
      if (!state.settings.openAI.streamOptions) {
        state.settings.openAI.streamOptions = {
          includeUsage: DEFAULT_STREAM_OPTIONS_INCLUDE_USAGE
        }
      }
      logger.info('migrate 182 success')
      return state
    } catch (error) {
      logger.error('migrate 182 error', error as Error)
      return state
    }
  },
  '183': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'cherryin') {
          provider.apiHost = 'https://open.cherryin.cc'
          provider.anthropicApiHost = 'https://open.cherryin.cc'
        }
      })
      state.llm.providers = moveProvider(state.llm.providers, SystemProviderIds.poe, 10)
      logger.info('migrate 183 success')
      return state
    } catch (error) {
      logger.error('migrate 183 error', error as Error)
      return state
    }
  },
  '184': (state: any) => {
    try {
      // Add exa-mcp (free) web search provider if not exists
      const exaMcpExists = state.websearch.providers.some((p) => p.id === 'exa-mcp')
      if (!exaMcpExists) {
        // Find the index of 'exa' provider to insert after it
        const exaIndex = state.websearch.providers.findIndex((p) => p.id === 'exa')
        const newProvider = {
          id: 'exa-mcp' as const,
          name: 'ExaMCP',
          apiHost: 'https://mcp.exa.ai/mcp'
        }
        if (exaIndex !== -1) {
          state.websearch.providers.splice(exaIndex + 1, 0, newProvider)
        } else {
          state.websearch.providers.push(newProvider)
        }
      }
      logger.info('migrate 184 success')
      return state
    } catch (error) {
      logger.error('migrate 184 error', error as Error)
      return state
    }
  },
  '185': (state: any) => {
    try {
      // Reset toolUseMode to function for default assistant
      if (state.assistants.defaultAssistant.settings?.toolUseMode) {
        state.assistants.defaultAssistant.settings.toolUseMode = 'function'
      }
      // Reset toolUseMode to function for assistants
      state.assistants.assistants.forEach((assistant) => {
        if (assistant.settings?.toolUseMode === 'prompt') {
          if (assistant.model && isMigrationFunctionCallingModel(assistant.model)) {
            assistant.settings.toolUseMode = 'function'
          }
        }
      })
      logger.info('migrate 185 success')
      return state
    } catch (error) {
      logger.error('migrate 185 error', error as Error)
      return state
    }
  },
  '186': (state: any) => {
    try {
      if (state.settings.apiServer) {
        state.settings.apiServer.host = API_SERVER_DEFAULTS.HOST
      }
      if (state.settings.openAI.summaryText === 'undefined') {
        state.settings.openAI.summaryText = undefined
      }
      if (state.settings.openAI.verbosity === 'undefined') {
        state.settings.openAI.verbosity = undefined
      }
      state.llm.providers.forEach((provider) => {
        if (provider.id === SystemProviderIds.ollama) {
          asLegacy(provider).type = 'ollama'
        }
      })
      logger.info('migrate 186 success')
      return state
    } catch (error) {
      logger.error('migrate 186 error', error as Error)
      return state
    }
  },
  '187': (state: any) => {
    try {
      state.assistants.assistants.forEach((assistant) => {
        if (assistant.settings && assistant.settings.reasoning_effort === undefined) {
          assistant.settings.reasoning_effort = 'default'
        }
      })
      addProvider(state, 'mimo')
      logger.info('migrate 187 success')
      return state
    } catch (error) {
      logger.error('migrate 187 error', error as Error)
      return state
    }
  },
  // 1.7.7
  '188': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === SystemProviderIds.openrouter) {
          provider.anthropicApiHost = 'https://openrouter.ai/api'
        }
      })
      logger.info('migrate 188 success')
      return state
    } catch (error) {
      logger.error('migrate 188 error', error as Error)
      return state
    }
  },
  // 1.7.7
  '189': (state: any) => {
    try {
      // Removed memory feature: no main memory DB migration.
      // @ts-ignore
      const memoryLlmApiClient = state?.memory?.memoryConfig?.llmApiClient
      // @ts-ignore
      const memoryEmbeddingApiClient = state?.memory?.memoryConfig?.embedderApiClient

      if (memoryLlmApiClient) {
        state.memory.memoryConfig.llmModel = findModelInState(
          state.llm?.providers ?? [],
          memoryLlmApiClient.model,
          memoryLlmApiClient.provider
        )
        // @ts-ignore
        delete state.memory.memoryConfig.llmApiClient
      }

      if (memoryEmbeddingApiClient) {
        state.memory.memoryConfig.embeddingModel = findModelInState(
          state.llm?.providers ?? [],
          memoryEmbeddingApiClient.model,
          memoryEmbeddingApiClient.provider
        )
        // @ts-ignore
        delete state.memory.memoryConfig.embedderApiClient
      }
      return state
    } catch (error) {
      logger.error('migrate 189 error', error as Error)
      return state
    }
  },
  // 1.7.8
  '190': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === SystemProviderIds.ollama) {
          asLegacy(provider).type = 'ollama'
        }
      })
      logger.info('migrate 190 success')
      return state
    } catch (error) {
      logger.error('migrate 190 error', error as Error)
      return state
    }
  },
  '191': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'tokenflux') {
          provider.apiHost = 'https://api.tokenflux.ai/openai/v1'
          provider.anthropicApiHost = 'https://api.tokenflux.ai/anthropic'
        }
      })
      logger.info('migrate 191 success')
      return state
    } catch (error) {
      logger.error('migrate 191 error', error as Error)
      return state
    }
  },
  '192': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === '302ai') {
          provider.anthropicApiHost = 'https://api.302.ai'
        }
      })
      state.settings.readClipboardAtStartup = false
      logger.info('migrate 192 success')
      return state
    } catch (error) {
      logger.error('migrate 192 error', error as Error)
      return state
    }
  },
  '193': (state: any) => {
    try {
      addPreprocessProviders(state, 'paddleocr')
      logger.info('migrate 193 success')
      return state
    } catch (error) {
      logger.error('migrate 193 error', error as Error)
      return state
    }
  },
  '194': (state: any) => {
    try {
      const GLM_4_5_FLASH_MODEL = 'glm-4.5-flash'
      if (state.llm.defaultModel?.provider === 'cherryai' && state.llm.defaultModel?.id === GLM_4_5_FLASH_MODEL) {
        state.llm.defaultModel = qwenModel
      }
      if (state.llm.quickModel?.provider === 'cherryai' && state.llm.quickModel?.id === GLM_4_5_FLASH_MODEL) {
        state.llm.quickModel = qwenModel
      }
      if (state.llm.translateModel?.provider === 'cherryai' && state.llm.translateModel?.id === GLM_4_5_FLASH_MODEL) {
        state.llm.translateModel = qwenModel
      }
      state.assistants.assistants.forEach((assistant) => {
        if (assistant.model?.provider === 'cherryai' && assistant.model?.id === GLM_4_5_FLASH_MODEL) {
          assistant.model = qwenModel
        }
        if (assistant.defaultModel?.provider === 'cherryai' && assistant.defaultModel?.id === GLM_4_5_FLASH_MODEL) {
          assistant.defaultModel = qwenModel
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 194 error', error as Error)
      return state
    }
  },
  '195': (state: any) => {
    try {
      logger.info('migrate 195 success')
      return state
    } catch (error) {
      logger.error('migrate 195 error', error as Error)
      return state
    }
  },
  '196': (state: any) => {
    try {
      // @ts-ignore legacy paintings state - removed in slimming refactor
      if (state.paintings && !state.paintings.ppio_draw) {
        // @ts-ignore legacy paintings state - removed in slimming refactor
        state.paintings.ppio_draw = []
      }
      // @ts-ignore legacy paintings state - removed in slimming refactor
      if (state.paintings && !state.paintings.ppio_edit) {
        // @ts-ignore legacy paintings state - removed in slimming refactor
        state.paintings.ppio_edit = []
      }
      logger.info('migrate 196 success')
      return state
    } catch (error) {
      logger.error('migrate 196 error', error as Error)
      return state
    }
  },
  '197': (state: any) => {
    try {
      logger.info('migrate 197 success')
      return state
    } catch (error) {
      logger.error('migrate 197 error', error as Error)
      return state
    }
  },
  '198': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'minimax') {
          provider.models = SYSTEM_MODELS['minimax']
          provider.apiHost = 'https://api.minimaxi.com/v1/'
        }
      })
      return state
    } catch (error) {
      logger.error('migrate 198 error', error as Error)
      return state
    }
  },
  '199': (state: any) => {
    try {
      addShortcuts(state, ['select_model'], 'toggle_new_context')
      return state
    } catch (error) {
      logger.error('migrate 199 error', error as Error)
      return state
    }
  },
  '200': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (legacyTypeOf(provider) === 'ollama') {
          provider.anthropicApiHost = provider.apiHost || 'http://localhost:11434'
        }
      })

      // minapp migration removed - no-op for compatibility
      // Add new providers: minimax-global and zai
      addProvider(state, 'minimax-global')
      addProvider(state, 'zai')
      // Update grok provider type to openai-response
      state.llm.providers.forEach((provider) => {
        if (provider.id === SystemProviderIds.grok) {
          provider.type = 'openai-response'
        }
      })

      return state
    } catch (error) {
      logger.error('migrate 200 error', error as Error)
      return state
    }
  },
  '201': (state: any) => {
    try {
      addWebSearchProvider(state, 'querit')
      return state
    } catch (error) {
      logger.error('migrate 201 error', error as Error)
      return state
    }
  },
  '202': (state: any) => {
    try {
      const filesystemServer = state.mcp?.servers?.find((s: any) => s.name === '@cherry/filesystem')
      if (filesystemServer && filesystemServer.disabledAutoApproveTools === undefined) {
        filesystemServer.disabledAutoApproveTools = ['write', 'edit', 'delete']
      }
      return state
    } catch (error) {
      logger.error('migrate 202 error', error as Error)
      return state
    }
  },
  '203': (state: any) => {
    try {
      if (state.settings && state.settings.sidebarIcons) {
        // Remove 'agents' from visible icons if present (agents subsystem removed)
        const visible = state.settings.sidebarIcons.visible as string[]
        const agentsIdx = visible.indexOf('agents')
        if (agentsIdx !== -1) {
          visible.splice(agentsIdx, 1)
        }
        // Also remove from disabled if present
        const disabled = state.settings.sidebarIcons.disabled as string[]
        const disabledAgentsIdx = disabled.indexOf('agents')
        if (disabledAgentsIdx !== -1) {
          disabled.splice(disabledAgentsIdx, 1)
        }
      }

      // Remove 'agents' tab if present
      if (state.tabs) {
        state.tabs.tabs = state.tabs.tabs.filter((tab: { id: string }) => tab.id !== 'agents')
      }

      logger.info('migrate 203 success')
      return state
    } catch (error) {
      logger.error('migrate 203 error', error as Error)
      return state
    }
  },
  '204': (state: any) => {
    try {
      if (state.llm.defaultModel?.provider === 'cherryai') {
        state.llm.defaultModel = qwenModel
      }
      if (state.llm.quickModel?.provider === 'cherryai') {
        state.llm.quickModel = qwenModel
      }
      if (state.llm.translateModel?.provider === 'cherryai') {
        state.llm.translateModel = qwenModel
      }
      state.assistants.assistants.forEach((assistant) => {
        if (assistant.model?.provider === 'cherryai') {
          assistant.model = qwenModel
        }
        if (assistant.defaultModel?.provider === 'cherryai') {
          assistant.defaultModel = qwenModel
        }
      })
      logger.info('migrate 204 success')
      return state
    } catch (error) {
      logger.error('migrate 204 error', error as Error)
      return state
    }
  },
  '205': (state: any) => {
    try {
      localStorage.setItem('onboarding-completed', 'true')

      // Add anthropicApiHost to lmstudio and ollama providers for CodeTools compatibility
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'lmstudio' && !provider.anthropicApiHost) {
          provider.anthropicApiHost = 'http://localhost:1234'
        }
        if (provider.id === 'ollama' && !provider.anthropicApiHost) {
          provider.anthropicApiHost = provider.apiHost || 'http://localhost:11434'
        }
      })

      logger.info('migrate 205 success')
      return state
    } catch (error) {
      logger.error('migrate 205 error', error as Error)
      return state
    }
  },
  '206': (state: any) => {
    try {
      // Historical: reconcile the retired Session-scope tool order with the
      // permission_mode entry. Preserved for persisted state from older
      // versions; the Agent Session scope itself is retired.
      const inputTools = state.inputTools as unknown as {
        sessionToolOrder?: { visible: string[]; hidden: string[] }
      }
      const { sessionToolOrder } = inputTools
      const permissionModeKey = 'permission_mode'
      if (
        sessionToolOrder &&
        !sessionToolOrder?.visible?.includes(permissionModeKey) &&
        !sessionToolOrder?.hidden?.includes(permissionModeKey)
      ) {
        const createSessionIndex = sessionToolOrder.visible.indexOf('create_session')
        if (createSessionIndex !== -1) {
          sessionToolOrder.visible.splice(createSessionIndex + 1, 0, permissionModeKey)
        } else {
          sessionToolOrder.visible.unshift(permissionModeKey)
        }
      }
      logger.info('migrate 206 success')
      return state
    } catch (error) {
      logger.error('migrate 206 error', error as Error)
      return state
    }
  },
  '207': (state: any) => {
    try {
      state.llm.providers.forEach((provider) => {
        if (provider.id === 'stepfun' && !provider.anthropicApiHost) {
          provider.anthropicApiHost = 'https://api.stepfun.com'
        }
      })

      logger.info('migrate 207 success')
      return state
    } catch (error) {
      logger.error('migrate 207 error', error as Error)
      return state
    }
  },
  '208': (state: any) => {
    try {
      state.settings.enableDataCollection = true
      logger.info('migrate 208 success')
      return state
    } catch (error) {
      logger.error('migrate 208 error', error as Error)
      return state
    }
  },
  '209': (state: any) => {
    try {
      // Migrate fixedWindowAnchorIndex (per-assistant, index-based) to fixedWindowAnchor (per-topic, messageId-based)
      // NOTE: this legacy migration operates on the OLD persisted schema
      // (fixedWindowAnchor), which no longer exists on AssistantSettings.
      const migrateAssistant = (assistant: Assistant) => {
        const settings = assistant.settings as any
        if (settings && 'fixedWindowAnchorIndex' in settings) {
          delete settings.fixedWindowAnchorIndex
        }
        if (!settings?.fixedWindowAnchor) {
          if (!assistant.settings) {
            assistant.settings = {}
          }
          ;(assistant.settings as any).fixedWindowAnchor = {}
        }
        return assistant
      }

      state.assistants.defaultAssistant = migrateAssistant(state.assistants.defaultAssistant)
      state.assistants.assistants = state.assistants.assistants.map((assistant) => migrateAssistant(assistant))

      logger.info('migrate 209 success')
      return state
    } catch (error) {
      logger.error('migrate 209 error', error as Error)
      return state
    }
  },
  '210': (state: any) => {
    try {
      // 清除已删除的 slice 残留数据
      delete state.paintings
      delete state.toolPermissions
      delete state.minapps
      delete state.openclaw
      delete state.codeTools
      delete state.selectionStore

      // 清除 runtime 中已删除的字段
      if (state.runtime) {
        delete state.runtime.activeAgentId
        delete state.runtime.activeSessionIdMap
        delete state.runtime.minappShow
        delete state.runtime.openedKeepAliveMinapps
        delete state.runtime.openedOneOffMinapp
        delete state.runtime.currentMinappId
        delete state.runtime.detectedRegion
      }

      // 清除 settings 中已删除的字段
      if (state.settings) {
        delete state.settings.defaultPaintingProvider
        delete state.settings.maxKeepAliveMinapps
        delete state.settings.showOpenedMinappsInSidebar
        delete state.settings.minappsOpenLinkExternal
        delete state.settings.minAppRegion
      }

      logger.info('migrate 210 success')
      return state
    } catch (error) {
      logger.error('migrate 210 error', error as Error)
      return state
    }
  },
  '211': (state: any) => {
    try {
      // Migrate fixedWindowAnchor from string form to ContextWindowAnchor form (group-granularity)
      // NOTE: operates on the OLD persisted schema (fixedWindowAnchor).
      const migrateAssistant = (assistant: Assistant) => {
        const settings = assistant?.settings as { fixedWindowAnchor?: Record<string, unknown> } | undefined
        const anchorMap = settings?.fixedWindowAnchor
        if (!anchorMap) return assistant
        const newMap: Record<string, ContextWindowAnchor | undefined> = {}
        for (const [topicId, value] of Object.entries(anchorMap)) {
          if (value === undefined || value === null) {
            // 未开 fixed —— 保持 undefined（不存键）
            continue
          }
          if (typeof value === 'string') {
            if (value === '') {
              // 旧 sentinel 空字符串 → vacant (legacy, runtime degrades gracefully)
              newMap[topicId] = { kind: 'vacant' } as unknown as ContextWindowAnchor
            } else {
              // 尝试查找该 id 对应的消息，判断是 user 还是 assistant
              const message = state.messages?.entities?.[value]
              if (message?.role === 'assistant' && message?.askId) {
                // 旧锚点设在 assistant 消息上，恢复到其所属的 user 消息
                newMap[topicId] = { kind: 'active', groupKey: message.askId }
              } else {
                // 旧锚点是 user 消息 id（或消息已不存在，运行时兜底会处理）
                newMap[topicId] = { kind: 'active', groupKey: value }
              }
            }
          } else if (typeof value === 'object' && value !== null && 'kind' in value) {
            // 已经是新形态（理论上不会出现，但做幂等保护）—— 保留
            newMap[topicId] = value as ContextWindowAnchor
          }
        }
        if (assistant.settings) {
          ;(assistant.settings as any).fixedWindowAnchor = newMap
        }
        return assistant
      }
      state.assistants.defaultAssistant = migrateAssistant(state.assistants.defaultAssistant)
      state.assistants.assistants = state.assistants.assistants.map((assistant) => migrateAssistant(assistant))
      logger.info('migrate 211 success')
      return state
    } catch (error) {
      logger.error('migrate 211 error', error as Error)
      return state
    }
  },
  '212': (state: any) => {
    try {
      // NOTE: operates on the OLD persisted schema (fixedWindowAnchor,
      // topicContextWindowMode).
      const migrateAssistant = (assistant: Assistant) => {
        const settings = assistant?.settings as
          | {
              fixedWindowAnchor?: Record<string, ContextWindowAnchor | undefined>
              topicContextWindowMode?: Record<string, string>
            }
          | undefined
        const anchorMap = settings?.fixedWindowAnchor
        const modeMap: Record<string, 'fixed' | 'sliding' | undefined> = {}
        if (anchorMap) {
          for (const [topicId, anchor] of Object.entries(anchorMap)) {
            if (anchor !== undefined) {
              modeMap[topicId] = 'fixed'
            }
          }
        }
        if (assistant.settings) {
          ;(assistant.settings as any).topicContextWindowMode = modeMap
        }
        return assistant
      }
      state.assistants.defaultAssistant = migrateAssistant(state.assistants.defaultAssistant)
      state.assistants.assistants = state.assistants.assistants.map((a) => migrateAssistant(a))
      logger.info('migrate 212 success')
      return state
    } catch (error) {
      logger.error('migrate 212 error', error as Error)
      return state
    }
  },
  '213': (state: any) => {
    try {
      // Remove 100 = unlimited sentinel: convert persisted contextCount === 100 → null.
      // All other finite values are left unchanged (they represent conversation turns).
      const SENTINEL = 100
      const migrateAssistant = (assistant: Assistant) => {
        if (assistant.settings && assistant.settings.contextCount === SENTINEL) {
          assistant.settings.contextCount = null
        }
        return assistant
      }
      state.assistants.defaultAssistant = migrateAssistant(state.assistants.defaultAssistant)
      state.assistants.assistants = state.assistants.assistants.map((a) => migrateAssistant(a))
      logger.info('migrate 213 success')
      return state
    } catch (error) {
      logger.error('migrate 213 error', error as Error)
      return state
    }
  },
  '214': (state: any) => {
    try {
      if (state.shortcuts) {
        if (!state.shortcuts.shortcuts.some((s) => s.key === 'toggle_edit_mode')) {
          state.shortcuts.shortcuts.push({
            key: 'toggle_edit_mode',
            shortcut: [isMac ? 'Command' : 'Ctrl', 'E'],
            editable: true,
            enabled: true,
            system: false
          })
        }
      }
      logger.info('migrate 214 success')
      return state
    } catch (error) {
      logger.error('migrate 214 error', error as Error)
      return state
    }
  },
  '215': (state: any) => {
    try {
      if (state.shortcuts) {
        const removedKeys = new Set(['selection_assistant_toggle', 'selection_assistant_select_text'])
        const seen = new Set<string>()
        state.shortcuts.shortcuts = state.shortcuts.shortcuts.filter((s) => {
          if (removedKeys.has(s.key)) return false
          if (seen.has(s.key)) return false
          seen.add(s.key)
          return true
        })

        // Disable mini_window if enabled — keybinding collision with toggle_edit_mode (Cmd/Ctrl+E)
        const miniWindow = state.shortcuts.shortcuts.find((s) => s.key === 'mini_window')
        if (miniWindow && miniWindow.enabled === true) {
          miniWindow.enabled = false
        }
      }
      logger.info('migrate 215 success')
      return state
    } catch (error) {
      logger.error('migrate 215 error', error as Error)
      return state
    }
  },
  '216': (state: any) => {
    try {
      // Single anchor-to-end context window model:
      //  - Rename fixedWindowAnchor → contextWindowAnchor (mode-neutral).
      //  - Retain legacy anchors ONLY for topics effectively fixed under old
      //    semantics: assistant global contextWindowMode === 'fixed' and the
      //    topic override is not 'sliding'. Anchors for effectively sliding
      //    topics are dropped (the default window derivation takes over).
      //  - Remove obsolete contextWindowMode / topicContextWindowMode fields.
      //  - Convert persisted contextCount 0 → 1 (minimum is now 1).
      type LegacyWindowSettings = {
        contextCount?: number | null
        contextWindowMode?: 'fixed' | 'sliding'
        topicContextWindowMode?: Record<string, 'fixed' | 'sliding' | undefined>
        fixedWindowAnchor?: Record<string, ContextWindowAnchor | undefined>
        contextWindowAnchor?: Record<string, ContextWindowAnchor | undefined>
      }
      const migrateAssistant = (assistant: Assistant) => {
        const settings = assistant.settings as LegacyWindowSettings | undefined
        if (!settings) return assistant

        if (settings.contextCount === 0) {
          settings.contextCount = 1
        }

        const globalMode = settings.contextWindowMode
        const legacyAnchorMap = settings.fixedWindowAnchor
        const topicModeMap = settings.topicContextWindowMode
        const newAnchorMap: Record<string, ContextWindowAnchor | undefined> = settings.contextWindowAnchor
          ? { ...settings.contextWindowAnchor }
          : {}

        if (legacyAnchorMap) {
          for (const [topicId, anchor] of Object.entries(legacyAnchorMap)) {
            if (anchor === undefined || anchor === null) continue
            const topicMode = topicModeMap?.[topicId]
            const effectivelyFixed = globalMode === 'fixed' && topicMode !== 'sliding'
            if (effectivelyFixed) {
              newAnchorMap[topicId] = anchor
            }
          }
        }

        settings.contextWindowAnchor = newAnchorMap
        delete settings.contextWindowMode
        delete settings.topicContextWindowMode
        delete settings.fixedWindowAnchor
        return assistant
      }

      state.assistants.defaultAssistant = migrateAssistant(state.assistants.defaultAssistant)
      state.assistants.assistants = state.assistants.assistants.map((assistant) => migrateAssistant(assistant))
      logger.info('migrate 216 success')
      return state
    } catch (error) {
      logger.error('migrate 216 error', error as Error)
      return state
    }
  },
  '217': (state: any) => {
    try {
      // Remove the CherryIN / CherryAI platform:
      //  - Drop providers whose id is `cherryin` or `cherryai`.
      //  - Delete CherryIN OAuth credentials from llm.settings.
      //  - Clear ONLY global / assistant / agent model references owned by the
      //    platform (model.provider === 'cherryin' | 'cherryai'). All other
      //    user-configured model references and providers are preserved.
      //    Cleared slots become explicitly unconfigured (undefined) — the
      //    fresh state contract.
      const PLATFORM_PROVIDER_IDS = ['cherryin', 'cherryai']
      const isPlatformModel = (model?: Model): boolean => !!model && PLATFORM_PROVIDER_IDS.includes(model.provider)
      const clearIfPlatform = (model?: Model): Model | undefined => (isPlatformModel(model) ? undefined : model)

      state.llm.providers = state.llm.providers.filter((provider) => !PLATFORM_PROVIDER_IDS.includes(provider.id))

      if ((state.llm.settings as { cherryIn?: unknown } | undefined)?.cherryIn !== undefined) {
        // @ts-ignore cherryIn was removed from the runtime LlmSettings type
        delete state.llm.settings.cherryIn
      }

      state.llm.defaultModel = clearIfPlatform(state.llm.defaultModel)
      state.llm.topicNamingModel = clearIfPlatform(state.llm.topicNamingModel)
      state.llm.quickModel = clearIfPlatform(state.llm.quickModel)
      state.llm.translateModel = clearIfPlatform(state.llm.translateModel)

      if (state.assistants?.defaultAssistant) {
        state.assistants.defaultAssistant.model = clearIfPlatform(state.assistants.defaultAssistant.model)
        state.assistants.defaultAssistant.defaultModel = clearIfPlatform(state.assistants.defaultAssistant.defaultModel)
      }
      state.assistants.assistants.forEach((assistant) => {
        assistant.model = clearIfPlatform(assistant.model)
        assistant.defaultModel = clearIfPlatform(assistant.defaultModel)
      })

      // Legacy agents slice (pre-172) and presets (agents migrated to presets in 172).
      // @ts-ignore legacy agents slice may exist in old persisted state
      if (state.agents?.agents) {
        // @ts-ignore model/defaultModel are not on the legacy Agent type
        state.agents.agents.forEach((agent: any) => {
          // @ts-ignore legacy field
          agent.model = clearIfPlatform(agent.model)
          // @ts-ignore legacy field
          agent.defaultModel = clearIfPlatform(agent.defaultModel)
        })
      }
      if (state.assistants?.presets) {
        state.assistants.presets.forEach((preset) => {
          // @ts-ignore AssistantPreset does not carry model fields on the runtime type
          preset.model = clearIfPlatform(preset.model)
          // @ts-ignore AssistantPreset does not carry model fields on the runtime type
          preset.defaultModel = clearIfPlatform(preset.defaultModel)
        })
      }

      // Scrub platform-owned persisted MCP branding: the removed
      // CherryAI platform tagged its built-in MCP servers with
      // `provider: 'CherryAI'` and linked their `reference` to
      // `docs.cherry-ai.com`. Only those exact platform-owned values are
      // removed; every other provider/reference value and all other server
      // data are preserved.
      if (state.mcp?.servers) {
        const isCherryAIDocsReference = (reference: unknown): boolean => {
          if (typeof reference !== 'string') return false
          try {
            return new URL(reference).hostname === 'docs.cherry-ai.com'
          } catch {
            // Not a parseable URL — not a CherryAI docs link, keep it.
            return false
          }
        }
        state.mcp.servers = state.mcp.servers.map((server) => {
          const next = { ...server }
          if (next.provider === 'CherryAI') {
            delete next.provider
          }
          if (isCherryAIDocsReference(next.reference)) {
            delete next.reference
          }
          return next
        })
      }

      logger.info('migrate 217 success')
      return state
    } catch (error) {
      logger.error('migrate 217 error', error as Error)
      return state
    }
  },
  '218': (state: any) => {
    try {
      // Quick-settings consolidation.
      // Clean obsolete preference fields removed by the consolidation:
      //  - messageFont (messages always use the system font)
      //  - showInputEstimatedTokens (always enabled, no setting)
      //  - autoTranslateWithSpace (triple-space translation removed)
      //  - mathEngine / mathEnableSingleDollar (fixed KaTeX)
      //  - messageStyle (always bubble)
      //  - codeExecution / codeEditor / codeShowLineNumbers / codeCollapsible /
      //    codeWrappable / codeImageTools / codeFancyBlock
      //    (fixed read-only viewer baseline)
      //  - gridColumns / gridPopoverTrigger / multiModelMessageStyle
      //    (multi-model layout is always fold/tag mode)
      // The per-message `multiModelMessageStyle` field on Message entities is
      // preserved for Cherry Studio import/schema compatibility.
      const settings = state.settings as unknown as Record<string, unknown> | undefined
      if (settings) {
        const removedFields = [
          'messageFont',
          'showInputEstimatedTokens',
          'autoTranslateWithSpace',
          'mathEngine',
          'mathEnableSingleDollar',
          'messageStyle',
          'codeExecution',
          'codeEditor',
          'codeShowLineNumbers',
          'codeCollapsible',
          'codeWrappable',
          'codeImageTools',
          'codeFancyBlock',
          'gridColumns',
          'gridPopoverTrigger',
          'multiModelMessageStyle'
        ] as const
        for (const field of removedFields) {
          delete settings[field]
        }

        // Legacy tri-state navigation → boolean.
        //   none → false (off), buttons / anchor → true (on).
        const legacyNavigation = settings.messageNavigation
        if (typeof legacyNavigation === 'string') {
          settings.messageNavigation = legacyNavigation !== 'none'
        } else if (legacyNavigation === undefined || legacyNavigation === null) {
          settings.messageNavigation = false
        }
      }
      logger.info('migrate 218 success')
      return state
    } catch (error) {
      logger.error('migrate 218 error', error as Error)
      return state
    }
  },
  '219': (state: any) => {
    try {
      // Unified context-anchor domain model:
      //  - Rename the persisted per-topic context-window anchor field
      //    `contextWindowAnchor` → `contextStartOverride` (override
      //    terminology: only an optional USER context start is persisted;
      //    a derived/resolved anchor is projection, never stored).
      //  - Preserve every override map verbatim (no reshaping of entries).
      //  - For both-fields states the target (`contextStartOverride`) wins
      //    per topic; topics present only in the legacy map are filled from
      //    the legacy map.
      //  - Delete the legacy key. When neither field exists the assistant is
      //    left untouched (no empty `contextStartOverride` is created).
      //  - Idempotent: re-running over an already-migrated state is a no-op.
      const migrateAssistant = (assistant: Assistant) => {
        const settings = assistant.settings as
          | {
              contextWindowAnchor?: Record<string, ContextWindowAnchor | undefined>
              contextStartOverride?: Record<string, ContextWindowAnchor | undefined>
            }
          | undefined
        if (!settings) return assistant
        const legacyMap = settings.contextWindowAnchor
        const targetMap = settings.contextStartOverride
        if (!legacyMap && !targetMap) return assistant
        // target wins per topic; legacy fills topics missing from target.
        settings.contextStartOverride = { ...legacyMap, ...targetMap }
        delete settings.contextWindowAnchor
        return assistant
      }

      state.assistants.defaultAssistant = migrateAssistant(state.assistants.defaultAssistant)
      state.assistants.assistants = state.assistants.assistants.map((assistant) => migrateAssistant(assistant))
      logger.info('migrate 219 success')
      return state
    } catch (error) {
      logger.error('migrate 219 error', error as Error)
      return state
    }
  },
  '220': (state: any) => {
    try {
      // Stable context-window anchor model (docs/adr/context-window.md):
      //  - Rename the persisted per-topic context-window anchor field
      //    `contextStartOverride` → `contextWindowAnchor`. The persisted value
      //    is the STABLE topic context start (CW-2), not an override/projection.
      //  - Preserve every anchor map verbatim (no reshaping of entries).
      //  - For both-fields states the target (`contextWindowAnchor`) wins per
      //    topic; topics present only in the legacy map are filled from the
      //    legacy map.
      //  - Delete the legacy key. When neither field exists the assistant is
      //    left untouched (no empty `contextWindowAnchor` is created).
      //  - Idempotent: re-running over an already-migrated state is a no-op.
      //  - Historical migrations 216/219 keep their original semantics; this
      //    migration is the field-evolution counterpart of 219 (inverse
      //    direction) and never reshapes anchor entries.
      const migrateAssistant = (assistant: Assistant) => {
        const settings = assistant.settings as
          | {
              contextWindowAnchor?: Record<string, ContextWindowAnchor | undefined>
              contextStartOverride?: Record<string, ContextWindowAnchor | undefined>
            }
          | undefined
        if (!settings) return assistant
        const legacyMap = settings.contextStartOverride
        const targetMap = settings.contextWindowAnchor
        if (!legacyMap && !targetMap) return assistant
        // target wins per topic; legacy fills topics missing from target.
        settings.contextWindowAnchor = { ...legacyMap, ...targetMap }
        delete settings.contextStartOverride
        return assistant
      }

      state.assistants.defaultAssistant = migrateAssistant(state.assistants.defaultAssistant)
      state.assistants.assistants = state.assistants.assistants.map((assistant) => migrateAssistant(assistant))
      logger.info('migrate 220 success')
      return state
    } catch (error) {
      logger.error('migrate 220 error', error as Error)
      return state
    }
  },
  '221': (state: any) => {
    try {
      // Custom-connection bootstrap (slice 1):
      //  - Fresh state starts with no system providers (see store/llm.ts), so
      //    this migration converts the persisted registry to the same shape:
      //    existing configured OpenAI/Anthropic/Gemini-compatible entries (see
      //    customProviderRegistry) with an effective API key (a string with
      //    non-whitespace content) become ordinary user providers
      //    (isSystem:false) with ids, credentials, hosts, enabled state,
      //    models, and custom logos preserved (logos are keyed by provider id
      //    in ImageStorage, so stable ids preserve them).
      //  - A historical built-in/system entry without an effective key is
      //    dropped even when enabled, referenced, or modified: no-key
      //    built-ins are never retained merely because they are enabled,
      //    referenced, or customized. Ordinary custom providers
      //    (isSystem:false, including local no-key connections) are preserved
      //    verbatim and unchanged.
      //  - Keyed legacy unsupported adapter entries (Bedrock/Vertex/Azure/
      //    Copilot OAuth and other historical types) are retained verbatim
      //    ONLY when a live model slot still references them, so no reference
      //    is orphaned. They are not offered for new creation (see
      //    AddProviderPopup) and a later slice retires their execution.
      //  - Every live model reference to a dropped provider is cleared to
      //    undefined (never repointed) — the same orphan-clearing pattern as
      //    migration 222: llm slots, assistants, presets, legacy agents,
      //    memory, websearch RAG compression models, knowledge bases.
      //    Historical message snapshots are not references and are left
      //    alone, as is the L2 import path.
      //  - Message historical model snapshots and the L2 import path are
      //    untouched by this migration.
      const collectReferencedProviderIds = (): Set<string> => {
        const ids = new Set<string>()
        const collectModel = (model?: Model) => {
          if (model && typeof model.provider === 'string' && model.provider.length > 0) {
            ids.add(model.provider)
          }
        }
        collectModel(state.llm?.defaultModel)
        collectModel(state.llm?.topicNamingModel)
        collectModel(state.llm?.quickModel)
        collectModel(state.llm?.translateModel)
        collectModel(state.assistants?.defaultAssistant?.model)
        collectModel(state.assistants?.defaultAssistant?.defaultModel)
        state.assistants?.assistants?.forEach((assistant) => {
          collectModel(assistant.model)
          collectModel(assistant.defaultModel)
        })
        state.assistants?.presets?.forEach((preset) => {
          // @ts-ignore AssistantPreset does not carry model fields on the runtime type
          collectModel(preset.model)
          // @ts-ignore AssistantPreset does not carry model fields on the runtime type
          collectModel(preset.defaultModel)
        })
        // @ts-ignore legacy agents slice may exist in old persisted state
        state.agents?.agents?.forEach((agent: any) => {
          collectModel(agent.model)
          collectModel(agent.defaultModel)
        })
        collectModel(state.memory?.memoryConfig?.llmModel)
        collectModel(state.memory?.memoryConfig?.embeddingModel)
        collectModel(state.websearch?.compressionConfig?.embeddingModel)
        collectModel(state.websearch?.compressionConfig?.rerankModel)
        state.knowledge?.bases?.forEach((base) => {
          collectModel(base.model)
          collectModel(base.rerankModel)
        })
        return ids
      }

      const referencedIds = collectReferencedProviderIds()
      const providers = Array.isArray(state.llm?.providers) ? state.llm.providers : []
      const nextProviders: Provider[] = []
      const droppedIds = new Set<string>()

      for (const provider of providers) {
        if (!provider || typeof provider.id !== 'string') continue
        if (!provider.isSystem) {
          // Already an ordinary user (custom-connection) provider: keep verbatim.
          nextProviders.push(provider)
          continue
        }
        const hasEffectiveKey = typeof provider.apiKey === 'string' && provider.apiKey.trim().length > 0
        if (!hasEffectiveKey) {
          // No-key historical built-in: dropped even when enabled,
          // referenced, or modified. Orphaned live references are cleared
          // below (never repointed).
          droppedIds.add(provider.id)
          continue
        }
        if (isPreservedCompatibleProtocol(provider.type)) {
          // Keyed compatible entry becomes an ordinary user provider; every
          // other field (credentials, hosts, enabled, models, and all other
          // configuration) is preserved as-is.
          nextProviders.push({ ...provider, isSystem: false })
        } else if (referencedIds.has(provider.id)) {
          // Keyed legacy adapter still backing a live reference: retain
          // verbatim for this slice so the reference is not orphaned. A
          // later slice retires execution for these types.
          nextProviders.push(provider)
        } else {
          // Unreferenced keyed legacy adapter entry — dropped.
          droppedIds.add(provider.id)
        }
      }

      state.llm.providers = nextProviders

      if (droppedIds.size > 0) {
        const clearIfDropped = (model?: Model): Model | undefined => {
          if (model && typeof model.provider === 'string' && droppedIds.has(model.provider)) {
            return undefined
          }
          return model
        }

        if (state.llm) {
          state.llm.defaultModel = clearIfDropped(state.llm.defaultModel)
          state.llm.topicNamingModel = clearIfDropped(state.llm.topicNamingModel)
          state.llm.quickModel = clearIfDropped(state.llm.quickModel)
          state.llm.translateModel = clearIfDropped(state.llm.translateModel)
        }

        if (state.assistants?.defaultAssistant) {
          state.assistants.defaultAssistant.model = clearIfDropped(state.assistants.defaultAssistant.model)
          state.assistants.defaultAssistant.defaultModel = clearIfDropped(
            state.assistants.defaultAssistant.defaultModel
          )
        }
        state.assistants?.assistants?.forEach((assistant) => {
          assistant.model = clearIfDropped(assistant.model)
          assistant.defaultModel = clearIfDropped(assistant.defaultModel)
        })
        state.assistants?.presets?.forEach((preset) => {
          // @ts-ignore AssistantPreset does not carry model fields on the runtime type
          preset.model = clearIfDropped(preset.model)
          // @ts-ignore AssistantPreset does not carry model fields on the runtime type
          preset.defaultModel = clearIfDropped(preset.defaultModel)
        })
        // @ts-ignore legacy agents slice may exist in old persisted state
        state.agents?.agents?.forEach((agent: any) => {
          agent.model = clearIfDropped(agent.model)
          agent.defaultModel = clearIfDropped(agent.defaultModel)
        })

        if (state.memory?.memoryConfig) {
          state.memory.memoryConfig.llmModel = clearIfDropped(state.memory.memoryConfig.llmModel)
          state.memory.memoryConfig.embeddingModel = clearIfDropped(state.memory.memoryConfig.embeddingModel)
        }
        if (state.websearch?.compressionConfig) {
          state.websearch.compressionConfig.embeddingModel = clearIfDropped(
            state.websearch.compressionConfig.embeddingModel
          )
          state.websearch.compressionConfig.rerankModel = clearIfDropped(state.websearch.compressionConfig.rerankModel)
        }
        state.knowledge?.bases?.forEach((base) => {
          base.model = clearIfDropped(base.model)
          base.rerankModel = clearIfDropped(base.rerankModel)
        })
      }

      logger.info('migrate 221 success')
      return state
    } catch (error) {
      logger.error('migrate 221 error', error as Error)
      return state
    }
  },
  '222': (state: any) => {
    try {
      // Active-protocol consolidation (slice 3):
      //  - Approved ProviderType values are openai/openai-response/anthropic/
      //    gemini only. Legacy `ollama`/`new-api`/`mistral` entries speak the
      //    OpenAI-compatible protocol and are folded to `type:'openai'`,
      //    preserving id/name/apiKey/apiHost/models/enabled/custom fields and
      //    all model.provider refs (ids are stable, so refs stay valid).
      //    Before the rewrite only protocol-required host differences are
      //    normalized with the migration-local OpenAI-compatible host helper
      //    (e.g. bare Ollama `http://localhost:11434` -> `.../v1`,
      //    idempotent when a version is already present). Folded `ollama`
      //    hosts additionally shed one trailing `/api` or `/chat` first
      //    (Ollama-native suffixes); mistral/new-api custom paths are never
      //    stripped. Empty/whitespace-only/root-only hosts normalize to '';
      //    credentials are never guessed.
      //  - Folded raw `ollama` entries are local no-key servers: they opt out
      //    of the API-key requirement via `apiOptions.requiresApiKey:false`
      //    while every other apiOptions field is preserved verbatim.
      //    `new-api`/`mistral` folds keep apiOptions verbatim.
      //  - Entries whose type is azure-openai/vertexai/vertex-anthropic/
      //    aws-bedrock/gateway or any other unknown non-approved non-foldable
      //    value are retired (removed from llm.providers).
      //  - Every live model reference to a removed provider is cleared to
      //    undefined (never repointed): llm slots, assistants/presets/legacy
      //    agents, memory, websearch compression, knowledge bases. Historical
      //    message/block snapshots and reasoning-effort map keys are untouched.
      //  - llm.settings.vertexai/awsBedrock and the persisted copilot slice
      //    are deleted. ImageStorage rows are untouched.
      const APPROVED = new Set(['openai', 'openai-response', 'anthropic', 'gemini'])
      const FOLDABLE = new Set(['ollama', 'new-api', 'mistral'])

      const normalizeFoldedHost = (apiHost: unknown, rawType: string): unknown =>
        formatFoldedApiHostLocal(apiHost, rawType)

      const providers = Array.isArray(state.llm?.providers) ? state.llm.providers : []
      const nextProviders: Provider[] = []
      const removedIds = new Set<string>()

      for (const provider of providers) {
        if (!provider || typeof (provider as { id?: unknown }).id !== 'string') continue
        const rawType = legacyTypeOf(provider as unknown as { type: string })
        if (APPROVED.has(rawType)) {
          nextProviders.push(provider)
          continue
        }
        if (FOLDABLE.has(rawType)) {
          const folded = {
            ...(provider as unknown as Record<string, unknown>),
            type: 'openai',
            isSystem: false
          } as unknown as Provider
          // Normalize only the protocol-required base (adds /v1 when missing;
          // ollama-native /api|/chat suffixes shed first, custom paths kept).
          folded.apiHost = normalizeFoldedHost(
            (provider as unknown as { apiHost?: unknown }).apiHost,
            rawType
          ) as string
          if (rawType === 'ollama') {
            const prevOptions = (provider as unknown as { apiOptions?: Record<string, unknown> }).apiOptions
            folded.apiOptions = {
              ...(typeof prevOptions === 'object' && prevOptions !== null ? prevOptions : {}),
              requiresApiKey: false
            } as unknown as Provider['apiOptions']
          }
          nextProviders.push(folded)
          continue
        }
        // Retired: azure-openai/vertexai/vertex-anthropic/aws-bedrock/gateway
        // or any other unknown non-approved non-foldable value.
        removedIds.add(provider.id)
      }

      state.llm.providers = nextProviders

      if (removedIds.size > 0) {
        const clearIfRemoved = (model?: Model): Model | undefined => {
          if (model && typeof model.provider === 'string' && removedIds.has(model.provider)) {
            return undefined
          }
          return model
        }

        if (state.llm) {
          state.llm.defaultModel = clearIfRemoved(state.llm.defaultModel)
          state.llm.topicNamingModel = clearIfRemoved(state.llm.topicNamingModel)
          state.llm.quickModel = clearIfRemoved(state.llm.quickModel)
          state.llm.translateModel = clearIfRemoved(state.llm.translateModel)
        }

        if (state.assistants?.defaultAssistant) {
          state.assistants.defaultAssistant.model = clearIfRemoved(state.assistants.defaultAssistant.model)
          state.assistants.defaultAssistant.defaultModel = clearIfRemoved(
            state.assistants.defaultAssistant.defaultModel
          )
        }
        state.assistants?.assistants?.forEach((assistant) => {
          assistant.model = clearIfRemoved(assistant.model)
          assistant.defaultModel = clearIfRemoved(assistant.defaultModel)
        })
        state.assistants?.presets?.forEach((preset) => {
          // @ts-ignore AssistantPreset does not carry model fields on the runtime type
          preset.model = clearIfRemoved(preset.model)
          // @ts-ignore AssistantPreset does not carry model fields on the runtime type
          preset.defaultModel = clearIfRemoved(preset.defaultModel)
        })
        // @ts-ignore legacy agents slice may exist in old persisted state
        state.agents?.agents?.forEach((agent: any) => {
          agent.model = clearIfRemoved(agent.model)
          agent.defaultModel = clearIfRemoved(agent.defaultModel)
        })

        if (state.memory?.memoryConfig) {
          state.memory.memoryConfig.llmModel = clearIfRemoved(state.memory.memoryConfig.llmModel)
          state.memory.memoryConfig.embeddingModel = clearIfRemoved(state.memory.memoryConfig.embeddingModel)
        }
        if (state.websearch?.compressionConfig) {
          state.websearch.compressionConfig.embeddingModel = clearIfRemoved(
            state.websearch.compressionConfig.embeddingModel
          )
          state.websearch.compressionConfig.rerankModel = clearIfRemoved(state.websearch.compressionConfig.rerankModel)
        }
        state.knowledge?.bases?.forEach((base) => {
          base.model = clearIfRemoved(base.model)
          base.rerankModel = clearIfRemoved(base.rerankModel)
        })
      }

      if (state.llm?.settings) {
        delete state.llm.settings.vertexai
        delete state.llm.settings.awsBedrock
      }
      delete state.copilot

      logger.info('migrate 222 success')
      return state
    } catch (error) {
      logger.error('migrate 222 error', error as Error)
      return state
    }
  },
  '223': (state: any) => {
    try {
      // No-key backfill for states already at 222 (pre-requiresApiKey):
      //  - Only unmistakable legacy local no-key connections opt out via
      //    `apiOptions.requiresApiKey:false`. Conservative exact criteria:
      //    type is exactly `openai`, id is exactly one of
      //    ollama/lmstudio/gpustack, authType is not oauth, apiKey is empty,
      //    requiresApiKey is unset, and apiHost is empty or loopback-local
      //    (localhost/127.0.0.1/0.0.0.0/::1). All other apiOptions fields are
      //    preserved verbatim.
      //  - Arbitrary remote OpenAI-compatible connections (including keyless
      //    custom endpoints with remote hosts or non-legacy ids) are left
      //    untouched and keep requiring a key unless the user opts out in
      //    Provider settings. Historical message snapshots are untouched.
      const LOCAL_LEGACY_NO_KEY_IDS = new Set(['ollama', 'lmstudio', 'gpustack'])
      const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1'])
      const isLocalHost = (host: unknown): boolean => {
        if (typeof host !== 'string') return false
        const trimmed = host.trim()
        // An empty host is intentionally accepted as local (legacy default).
        if (trimmed.length === 0) return true
        const lower = trimmed.toLowerCase()
        // Take the authority: after `://` when a scheme is present, else the
        // whole value (scheme-less `localhost:11434[/v1]` forms). Cut any
        // path/query/fragment so `?next=localhost` never matches.
        const withoutScheme = lower.includes('://') ? lower.slice(lower.indexOf('://') + 3) : lower
        const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? ''
        // Any userinfo (`user@host`) disqualifies: the visible host may be
        // remote while `localhost` hides in credentials.
        if (authority.length === 0 || authority.includes('@')) return false
        let hostname: string
        if (authority.startsWith('[')) {
          // Bracketed IPv6 `[::1]` with optional `:port`; nothing else allowed.
          const bracketEnd = authority.indexOf(']')
          if (bracketEnd < 0) return false
          hostname = authority.slice(1, bracketEnd)
          const rest = authority.slice(bracketEnd + 1)
          if (rest.length > 0 && !/^:\d+$/.test(rest)) return false
        } else if (authority === '::1') {
          hostname = authority
        } else {
          // Single `host:port` split only when no other colon is present, so
          // bare IPv6 variants never partially match.
          const lastColon = authority.lastIndexOf(':')
          if (lastColon >= 0 && /^\d+$/.test(authority.slice(lastColon + 1) ?? '')) {
            const before = authority.slice(0, lastColon)
            hostname = before.includes(':') ? authority : before
          } else {
            hostname = authority
          }
        }
        return LOCAL_HOSTNAMES.has(hostname)
      }
      const providers = Array.isArray(state.llm?.providers) ? state.llm.providers : []
      for (const provider of providers) {
        if (!provider || typeof (provider as { id?: unknown }).id !== 'string') continue
        if ((provider as unknown as { type?: unknown }).type !== 'openai') continue
        if (!LOCAL_LEGACY_NO_KEY_IDS.has(provider.id)) continue
        if ((provider as unknown as { authType?: unknown }).authType === 'oauth') continue
        if (provider.apiOptions?.requiresApiKey !== undefined) continue
        if (typeof provider.apiKey === 'string' && provider.apiKey.trim().length > 0) continue
        if (!isLocalHost((provider as unknown as { apiHost?: unknown }).apiHost)) continue
        provider.apiOptions = {
          ...provider.apiOptions,
          requiresApiKey: false
        }
      }
      logger.info('migrate 223 success')
      return state
    } catch (error) {
      logger.error('migrate 223 error', error as Error)
      return state
    }
  },
  '224': (state: any) => {
    try {
      // Capability-flag carryover for the debranded active runtime (slice 4):
      //  - Generic service-tier carryover: for any provider with a genuinely
      //    configured non-null, non-empty `serviceTier`, set
      //    `apiOptions.isSupportServiceTier=true` only when currently
      //    undefined; preserve explicit false/true and all other apiOptions.
      //    `undefined`, `null` (explicitly off), and empty/whitespace-only
      //    strings are never backfilled. No brand id participates.
      //  - Qwen local soft-switch carryover: for unmistakable migrated local
      //    no-key OpenAI-compatible entries already covered by migration 223's
      //    conservative local criteria (type exactly `openai`, id exactly one
      //    of ollama/lmstudio/gpustack, authType not oauth, empty apiKey,
      //    loopback-local or empty apiHost), set
      //    `apiOptions.isNotSupportEnableThinking=true` only when undefined;
      //    preserve explicit true/false. History-only id criteria are
      //    permitted inside this migration, never in active runtime.
      //  - Touches only `llm.providers[*].apiOptions` (shallow merge).
      //    Models, messages, history snapshots, and provider
      //    ids/types/hosts/keys are never changed. Reads no stock.
      const LOCAL_LEGACY_NO_KEY_IDS_224 = new Set(['ollama', 'lmstudio', 'gpustack'])
      const LOCAL_HOSTNAMES_224 = new Set(['localhost', '127.0.0.1', '0.0.0.0', '::1'])
      const isLocalHost224 = (host: unknown): boolean => {
        if (typeof host !== 'string') return false
        const trimmed = host.trim()
        if (trimmed.length === 0) return true
        const lower = trimmed.toLowerCase()
        const withoutScheme = lower.includes('://') ? lower.slice(lower.indexOf('://') + 3) : lower
        const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? ''
        if (authority.length === 0 || authority.includes('@')) return false
        let hostname: string
        if (authority.startsWith('[')) {
          const bracketEnd = authority.indexOf(']')
          if (bracketEnd < 0) return false
          hostname = authority.slice(1, bracketEnd)
          const rest = authority.slice(bracketEnd + 1)
          if (rest.length > 0 && !/^:\d+$/.test(rest)) return false
        } else if (authority === '::1') {
          hostname = authority
        } else {
          const lastColon = authority.lastIndexOf(':')
          if (lastColon >= 0 && /^\d+$/.test(authority.slice(lastColon + 1) ?? '')) {
            const before = authority.slice(0, lastColon)
            hostname = before.includes(':') ? authority : before
          } else {
            hostname = authority
          }
        }
        return LOCAL_HOSTNAMES_224.has(hostname)
      }
      const providers = Array.isArray(state.llm?.providers) ? state.llm.providers : []
      for (const provider of providers) {
        if (!provider || typeof (provider as { id?: unknown }).id !== 'string') continue
        const apiOptions = (provider as unknown as { apiOptions?: Record<string, unknown> }).apiOptions
        const nextOptions: Record<string, unknown> =
          typeof apiOptions === 'object' && apiOptions !== null ? { ...apiOptions } : {}
        let changed = false
        // 1) serviceTier carryover: genuinely configured non-null, non-empty tier opts in.
        const serviceTier = (provider as unknown as { serviceTier?: unknown }).serviceTier
        const hasConfiguredServiceTier =
          serviceTier !== undefined &&
          serviceTier !== null &&
          (typeof serviceTier !== 'string' || serviceTier.trim().length > 0)
        if (
          hasConfiguredServiceTier &&
          (nextOptions as { isSupportServiceTier?: unknown }).isSupportServiceTier === undefined
        ) {
          ;(nextOptions as { isSupportServiceTier?: unknown }).isSupportServiceTier = true
          changed = true
        }
        // 2) local soft-switch carryover: conservative 223 local criteria.
        const isLocalCandidate =
          (provider as unknown as { type?: unknown }).type === 'openai' &&
          LOCAL_LEGACY_NO_KEY_IDS_224.has(provider.id) &&
          (provider as unknown as { authType?: unknown }).authType !== 'oauth' &&
          !(typeof provider.apiKey === 'string' && provider.apiKey.trim().length > 0) &&
          isLocalHost224((provider as unknown as { apiHost?: unknown }).apiHost)
        if (
          isLocalCandidate &&
          (nextOptions as { isNotSupportEnableThinking?: unknown }).isNotSupportEnableThinking === undefined
        ) {
          ;(nextOptions as { isNotSupportEnableThinking?: unknown }).isNotSupportEnableThinking = true
          changed = true
        }
        if (changed) {
          provider.apiOptions = nextOptions as unknown as Provider['apiOptions']
        }
      }
      logger.info('migrate 224 success')
      return state
    } catch (error) {
      logger.error('migrate 224 error', error as Error)
      return state
    }
  },
  '225': (state: any) => {
    try {
      // Assistant-defaults redesign: replace the persisted
      // `assistants.defaultAssistant` Assistant entity with the pure
      // `assistants.assistantDefaults` configuration (no id/topics/messages).
      // `assistants[]` is never mutated — existing user assistant IDs, names,
      // and topics (including a historical `id='default'` entity) pass
      // through byte/deep-equal unchanged, and no topic authority is written.
      //
      // Migration-local conversion (mirrors the cycle-free
      // `toAssistantDefaults` in `@renderer/services/assistantDefaults`):
      // only allowed config fields are selected, entity fields (`id`,
      // `topics`, `messages`, `content`/`targetLanguage`) are dropped, and
      // malformed/missing legacy values fall back to fresh defaults.
      // Implemented locally so this module stays free of the service-layer
      // import chain, per this file's convention.
      const assistantsState = state.assistants ?? {}
      const legacy = assistantsState.defaultAssistant
      if (assistantsState.assistantDefaults && (legacy === undefined || legacy === null)) {
        // Already migrated (idempotent re-run): keep stored config as-is.
        logger.info('migrate 225 success')
        return state
      }
      const toDefaults225 = (source: unknown): Record<string, unknown> => {
        const freshSettings = { ...(MIGRATION_DEFAULT_ASSISTANT_SETTINGS as Record<string, unknown>) }
        const fresh: Record<string, unknown> = {
          name: (() => {
            try {
              return i18n.t('chat.default.name')
            } catch {
              return 'Default Assistant'
            }
          })(),
          prompt: '',
          type: 'assistant',
          settings: freshSettings
        }
        if (!source || typeof source !== 'object') {
          return fresh
        }
        const record = source as Record<string, unknown>
        const next: Record<string, unknown> = {
          ...fresh,
          name: typeof record.name === 'string' ? record.name : fresh.name,
          prompt: typeof record.prompt === 'string' ? record.prompt : fresh.prompt,
          type: typeof record.type === 'string' ? record.type : fresh.type,
          settings:
            record.settings && typeof record.settings === 'object'
              ? (record.settings as Record<string, unknown>)
              : freshSettings
        }
        for (const key of [
          'emoji',
          'description',
          'model',
          'defaultModel',
          'knowledge_bases',
          'enableUrlContext',
          'enableGenerateImage',
          'knowledgeRecognition',
          'tags'
        ]) {
          if (record[key] !== undefined) {
            next[key] = record[key]
          }
        }
        if (next.emoji !== undefined && typeof next.emoji !== 'string') {
          delete next.emoji
        }
        return next
      }
      assistantsState.assistantDefaults = toDefaults225(legacy)
      delete assistantsState.defaultAssistant
      logger.info('migrate 225 success')
      return state
    } catch (error) {
      logger.error('migrate 225 error', error as Error)
      return state
    }
  },
  '226': (state: any) => {
    try {
      // Terminal scrub for removed MCP / external+provider-native websearch / global memory.
      // - Drops entire persisted slices (no empty shells, no imports of deleted modules).
      // - Strips removed assistant/defaults fields so old imports/rehydration never
      //   reintroduce backend capabilities; retains urlContext/knowledge/generateImage.
      // - Strips removed inputTools ordering keys.
      // - Historic message/block storage formats are untouched: SQLite/Dexie payloads,
      //   existing messages, and compatibility identifiers pass through unchanged.
      // - redux-persist key is unchanged (see store/index.ts).
      const s = state
      if (s && typeof s === 'object') {
        delete s.mcp
        delete s.memory
        delete s.websearch
      }
      const stripAssistant = (a: any) => {
        if (!a || typeof a !== 'object') return
        delete a.enableWebSearch
        delete a.webSearchProviderId
        delete a.mcpMode
        delete a.mcpServers
        delete a.enableMemory
      }
      const assistantsState = state?.assistants
      if (assistantsState && typeof assistantsState === 'object') {
        const list = assistantsState.assistants
        if (Array.isArray(list)) {
          for (const a of list) stripAssistant(a)
        }
        const defaults = assistantsState.assistantDefaults
        if (defaults && typeof defaults === 'object') stripAssistant(defaults)
        const legacyDefault = assistantsState.defaultAssistant
        if (legacyDefault && typeof legacyDefault === 'object') stripAssistant(legacyDefault)
      }
      const toolOrder = state?.inputTools?.toolOrder
      if (toolOrder && typeof toolOrder === 'object') {
        const stripKeys = (arr: unknown): void => {
          if (!Array.isArray(arr)) return
          for (let i = arr.length - 1; i >= 0; i--) {
            if (arr[i] === 'web_search' || arr[i] === 'mcp_tools') arr.splice(i, 1)
          }
        }
        stripKeys(toolOrder.visible)
        stripKeys(toolOrder.hidden)
      }
      logger.info('migrate 226 success')
      return state
    } catch (error) {
      logger.error('migrate 226 error', error as Error)
      return state
    }
  },
  '227': (state: any) => {
    try {
      // Terminal scrub for removed OCR runtime (user-authorized full removal).
      // - Drops the entire persisted `ocr` slice (no empty shell).
      // - Historic migrations (137/138/148/172) may rebuild the legacy shape
      //   in the same full-chain run; this terminal step clears it last.
      // - Retains the 226 scrubs (mcp/memory/websearch slices, assistant
      //   backend fields, inputTools keys) and preprocess/urlContext/
      //   knowledge state. SQLite/Dexie payloads and `persist:cherry-studio`
      //   key are untouched.
      const s = state
      if (s && typeof s === 'object') {
        delete s.ocr
        delete s.mcp
        delete s.memory
        delete s.websearch
      }
      const stripAssistant = (a: any) => {
        if (!a || typeof a !== 'object') return
        delete a.enableWebSearch
        delete a.webSearchProviderId
        delete a.mcpMode
        delete a.mcpServers
        delete a.enableMemory
      }
      const assistantsState = state?.assistants
      if (assistantsState && typeof assistantsState === 'object') {
        const list = assistantsState.assistants
        if (Array.isArray(list)) {
          for (const a of list) stripAssistant(a)
        }
        const defaults = assistantsState.assistantDefaults
        if (defaults && typeof defaults === 'object') stripAssistant(defaults)
        const legacyDefault = assistantsState.defaultAssistant
        if (legacyDefault && typeof legacyDefault === 'object') stripAssistant(legacyDefault)
      }
      const toolOrder = state?.inputTools?.toolOrder
      if (toolOrder && typeof toolOrder === 'object') {
        const stripKeys = (arr: unknown): void => {
          if (!Array.isArray(arr)) return
          for (let i = arr.length - 1; i >= 0; i--) {
            if (arr[i] === 'web_search' || arr[i] === 'mcp_tools') arr.splice(i, 1)
          }
        }
        stripKeys(toolOrder.visible)
        stripKeys(toolOrder.hidden)
      }
      logger.info('migrate 227 success')
      return state
    } catch (error) {
      logger.error('migrate 227 error', error as Error)
      return state
    }
  },
  '228': (state: any) => {
    try {
      // Terminal scrub for the retired export surface and for the removed
      // note-app connection integrations (Notion / Yuque / Joplin / Obsidian /
      // Siyuan; user-authorized full removal).
      // - Deletes only the settings this removal retires: each integration's
      //   credentials/addresses/repository targets/export-reasoning flags and
      //   their notes-app group switch, the whole `exportMenuOptions` container
      //   (the export menu itself is now always available), and the four
      //   retired Markdown switches (dollar-math conversion, quick-model
      //   message-title naming, model name/provider labels).
      // - `markdownExportPath` is carried over into the new `exportPath`
      //   default directory shared by every file export, then removed. Every
      //   unrelated setting is retained; unknown persisted keys are never
      //   touched or created.
      // - `exportIncludeThinking` is written explicitly (default false):
      //   removing a key from `initialState` cannot reach already-persisted
      //   state, because the redux-persist key/`autoMergeLevel1` config
      //   replaces persisted slices wholesale (see store/index.ts).
      // - Chat, assistant, provider, and branch state are not read or written.
      // - No log line carries credential values (presence is not reported
      //   either); only the migration outcome is logged.
      // - Idempotent, and tolerant of missing/empty/null `settings` or
      //   `exportMenuOptions`.
      const s = state
      if (s && typeof s === 'object') {
        const settings = s.settings
        if (settings && typeof settings === 'object') {
          for (const key of [
            'notionDatabaseID',
            'notionApiKey',
            'notionPageNameKey',
            'notionExportReasoning',
            'yuqueToken',
            'yuqueUrl',
            'yuqueRepoId',
            'joplinToken',
            'joplinUrl',
            'joplinExportReasoning',
            'defaultObsidianVault',
            'siyuanApiUrl',
            'siyuanToken',
            'siyuanBoxId',
            'siyuanRootPath'
          ]) {
            delete settings[key]
          }
          // The export menu is now always available, so the per-format
          // toggles and their container are retired together.
          delete settings.exportMenuOptions
          // `markdownExportPath` applied to Markdown only; its value becomes
          // the default directory for every file export (Markdown / JSON /
          // image), so an existing choice is carried over once and removed.
          if (typeof settings.exportPath === 'undefined') {
            settings.exportPath =
              typeof settings.markdownExportPath === 'string' && settings.markdownExportPath
                ? settings.markdownExportPath
                : null
          }
          delete settings.markdownExportPath
          // Retired Markdown export switches.
          delete settings.forceDollarMathInMarkdown
          delete settings.useTopicNamingForMessageTitle
          delete settings.showModelNameInMarkdown
          delete settings.showModelProviderInMarkdown
          // Written explicitly: a persisted slice is replaced wholesale on
          // rehydrate, so `initialState` alone would never reach old rows.
          settings.exportIncludeThinking = false
        }
      }
      // The Nutstore backup integration is retired (user-authorized full
      // removal): its dedicated slice is no longer registered, so a persisted
      // `nutstore` slice is dropped wholesale — token/path/auto-sync/sync
      // state/skip-file/max-backups and anything else it carried.
      // Generic WebDAV / S3 / local backup settings are untouched, so a
      // Nutstore user keeps working through the generic WebDAV backup form.
      // Idempotent and tolerant of a missing slice.
      delete s.nutstore
      logger.info('migrate 228 success')
      return state
    } catch (error) {
      logger.error('migrate 228 error', error as Error)
      return state
    }
  },
  '229': (state: any) => {
    try {
      // The document-preprocess feature is retired (user-authorized full
      // removal): the slice is no longer registered, so the persisted
      // `preprocess` slice is dropped wholesale — provider ids, api keys,
      // hosts, models and the default provider selection all go with it.
      // Legacy knowledge-base/ item fields that only fed that flow are
      // scrubbed too, so old rows carry no provider secrets and no stale
      // preprocessed flags. Ordinary knowledge fields (embedding/ rerank
      // model refs, chunk size/ overlap, threshold, items, uniqueIds) are
      // untouched, and generated markdown files on disk are never deleted.
      // Idempotent and tolerant of a missing/ empty/ null knowledge base list.
      const s = state
      if (s && typeof s === 'object') {
        delete s.preprocess
        const bases = s.knowledge?.bases
        if (Array.isArray(bases)) {
          for (const base of bases) {
            if (!base || typeof base !== 'object') continue
            delete base.preprocessProvider
            const items = base.items
            if (Array.isArray(items)) {
              for (const item of items) {
                if (item && typeof item === 'object') delete item.isPreprocessed
              }
            }
          }
        }
      }
      logger.info('migrate 229 success')
      return state
    } catch (error) {
      logger.error('migrate 229 error', error as Error)
      return state
    }
  },
  '230': (state: any) => {
    try {
      // Notebook feature retired (chat-only base; notes entries removed):
      // strip the 'notes' nav icon from persisted sidebar icon lists.
      // Storage/migration/import compatibility is untouched — only the
      // nav entry is removed, so unknown persisted entries fail closed.
      const icons = state?.settings?.sidebarIcons
      if (icons && typeof icons === 'object') {
        if (Array.isArray(icons.visible)) {
          icons.visible = icons.visible.filter((icon: unknown) => icon !== 'notes')
        }
        if (Array.isArray(icons.disabled)) {
          icons.disabled = icons.disabled.filter((icon: unknown) => icon !== 'notes')
        }
      }
      logger.info('migrate 230 success')
      return state
    } catch (error) {
      logger.error('migrate 230 error', error as Error)
      return state
    }
  },
  '231': (state: any) => {
    try {
      const settings = state?.settings
      if (settings && typeof settings === 'object') {
        if (typeof settings.workspaceSidebarVisible !== 'boolean') {
          const rawVisible = settings.showAssistants ?? settings.showTopics
          settings.workspaceSidebarVisible = typeof rawVisible === 'boolean' ? rawVisible : true
        }
        if (typeof settings.workspaceSidebarCollapsed !== 'boolean') {
          settings.workspaceSidebarCollapsed = false
        }
        if (typeof settings.workspaceSidebarWidth !== 'number') {
          const resolved = resolveWorkspaceSidebarFromLegacy(settings)
          settings.workspaceSidebarWidth = resolved.width
        } else {
          settings.workspaceSidebarWidth = normalizeWorkspaceSidebarWidth(settings.workspaceSidebarWidth)
        }
      }
      logger.info('migrate 231 success')
      return state
    } catch (error) {
      logger.error('migrate 231 error', error as Error)
      return state
    }
  },
  '232': (state: any) => {
    try {
      // Topic-activity decoupling: seed the new `topicActivity.updatedAtByTopic`
      // map from legacy `assistants[].topics[].{id,updatedAt}`. Only missing
      // keys are written (never overwrite), malformed entries are skipped,
      // and the legacy fields are kept untouched in this version.
      // Idempotent and tolerant of missing containers.
      if (!state || typeof state !== 'object') {
        logger.info('migrate 232 success')
        return state
      }
      if (!state.topicActivity || typeof state.topicActivity !== 'object') {
        state.topicActivity = { updatedAtByTopic: {} }
      }
      if (!state.topicActivity.updatedAtByTopic || typeof state.topicActivity.updatedAtByTopic !== 'object') {
        state.topicActivity.updatedAtByTopic = {}
      }
      const byTopic = state.topicActivity.updatedAtByTopic as Record<string, unknown>
      const assistants = state?.assistants?.assistants
      if (Array.isArray(assistants)) {
        for (const assistant of assistants) {
          const topics = assistant?.topics
          if (!Array.isArray(topics)) continue
          for (const topic of topics) {
            if (!topic || typeof topic !== 'object') continue
            const id = (topic as { id?: unknown }).id
            const updatedAt = (topic as { updatedAt?: unknown }).updatedAt
            if (typeof id !== 'string' || id.length === 0) continue
            if (typeof updatedAt !== 'string') continue
            if (!(id in byTopic)) byTopic[id] = updatedAt
          }
        }
      }
      logger.info('migrate 232 success')
      return state
    } catch (error) {
      logger.error('migrate 232 error', error as Error)
      return state
    }
  },
  '233': (state: any) => {
    try {
      // Multi-model answers always render as an expanded tab strip; the
      // compact avatar layout and its toggle setting are removed.
      const settings = state?.settings as Record<string, unknown> | undefined
      if (settings && typeof settings === 'object') {
        delete settings.foldDisplayMode
      }
      logger.info('migrate 233 success')
      return state
    } catch (error) {
      logger.error('migrate 233 error', error as Error)
      return state
    }
  },
  '234': (state: any) => {
    try {
      // Retired accent theme: the custom primary color is no longer read by any
      // surface (neutral monochrome theme tokens replaced it). Drop the legacy
      // persisted field; user font-family settings are left untouched.
      // Idempotent and tolerant of missing containers.
      const userTheme = state?.settings?.userTheme
      if (userTheme && typeof userTheme === 'object') {
        delete userTheme.colorPrimary
      }
      logger.info('migrate 234 success')
      return state
    } catch (error) {
      logger.error('migrate 234 error', error as Error)
      return state
    }
  },
  '235': (state: any) => {
    try {
      // Tray / launch-to-tray / hardware-acceleration preferences are now
      // Main-owned native config; the renderer settings copies are removed.
      // Legacy values are dropped, never sent to Main (the current device's
      // Main values win), and every remaining setting is preserved untouched.
      // Idempotent and tolerant of missing containers.
      const settings = state?.settings
      if (settings && typeof settings === 'object') {
        delete settings.tray
        delete settings.trayOnClose
        delete settings.launchToTray
        delete settings.disableHardwareAcceleration
      }
      logger.info('migrate 235 success')
      return state
    } catch (error) {
      logger.error('migrate 235 error', error as Error)
      return state
    }
  }
}

// 注意：添加新迁移时，记得同时更新 persistReducer
// file://./index.ts

const migrate = createMigrate(migrateConfig as any)

export default migrate
