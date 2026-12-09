import { loggerService } from '@logger'
import { DEFAULT_CONTEXTCOUNT, DEFAULT_MAX_TOKENS, DEFAULT_TEMPERATURE } from '@renderer/config/constant'
import { getModelSupportedReasoningEffortOptions } from '@renderer/config/models'
import { isQwenMTModel } from '@renderer/config/models/qwen'
import { UNKNOWN } from '@renderer/config/translate'
import { getStoreProviders } from '@renderer/hooks/useStore'
import i18n from '@renderer/i18n'
import { ensureOrdinaryTopicOwnership } from '@renderer/services/db/topicTrashLifecycle'
import store from '@renderer/store'
import { addAssistant } from '@renderer/store/assistants'
import type {
  Assistant,
  AssistantPreset,
  AssistantSettings,
  Model,
  Provider,
  TranslateAssistant,
  TranslateLanguage
} from '@renderer/types'
import { v4 as uuid } from 'uuid'

import { createEphemeralAssistant, DEFAULT_ASSISTANT_SETTINGS, getDefaultTopic } from './assistantDefaults'
import { findOwningProvider } from './exactProviderResolver'

const logger = loggerService.withContext('AssistantService')

/**
 * Default assistant settings configuration template.
 *
 * **Important**: This defines the DEFAULT VALUES for assistant settings, NOT
 * the current settings of any assistant. The user-configured defaults for new
 * assistants live as pure configuration at
 * `store.getState().assistants.assistantDefaults` (no id/topics/messages).
 *
 * Single source of truth lives in the cycle-free `./assistantDefaults`
 * (parameterBuilder reads defaults from there without importing the
 * store/AssistantService chain); re-exported here for existing consumers.
 */
export { createEphemeralAssistant, DEFAULT_ASSISTANT_SETTINGS, getDefaultTopic } from './assistantDefaults'

/**
 * Creates a default translate assistant.
 *
 * @param targetLanguage - Target language for translation
 * @param text - Text to be translated
 * @param _settings - Optional settings to override default assistant settings
 * @returns Configured translate assistant
 */
export function getDefaultTranslateAssistant(
  targetLanguage: TranslateLanguage,
  text: string,
  _settings?: Partial<AssistantSettings>
): TranslateAssistant {
  const model = getTranslateModel()
  // Non-persisted request-local assistant (no fixed identity, no topics).
  const assistant: Assistant = createEphemeralAssistant()

  if (!model) {
    logger.error('No translate model')
    throw new Error(i18n.t('translate.error.not_configured'))
  }

  if (targetLanguage.langCode === UNKNOWN.langCode) {
    logger.error('Unknown target language', targetLanguage)
    throw new Error('Unknown target language')
  }

  const supportedOptions = getModelSupportedReasoningEffortOptions(model)
  // disable reasoning if it could be disabled, otherwise no configuration
  const reasoningEffort = supportedOptions?.includes('none') ? 'none' : 'default'
  const settings = {
    reasoning_effort: reasoningEffort,
    ..._settings
  } satisfies Partial<AssistantSettings>

  const getTranslateContent = (model: Model, text: string, targetLanguage: TranslateLanguage): string => {
    if (isQwenMTModel(model)) {
      return text // QwenMT models handle raw text directly
    }

    return store
      .getState()
      .settings.translateModelPrompt.replaceAll('{{target_language}}', targetLanguage.value)
      .replaceAll('{{text}}', text)
  }

  const content = getTranslateContent(model, text, targetLanguage)
  const translateAssistant = {
    ...assistant,
    model,
    settings,
    prompt: '',
    targetLanguage,
    content
  } satisfies TranslateAssistant
  return translateAssistant
}

/**
 * Gets the CURRENT user-configured defaults for new assistants (pure
 * configuration: no id/topics/messages). Previously this returned the
 * settings of a persisted `defaultAssistant` entity; that entity no longer
 * exists.
 *
 * @returns Current assistant defaults from store state
 */
export function getAssistantDefaultsSettings() {
  return store.getState().assistants.assistantDefaults.settings
}

export function getDefaultProvider() {
  return getProviderByModel(getDefaultModel())
}

export function getDefaultModel() {
  return store.getState().llm.defaultModel
}

export function getQuickModel() {
  return store.getState().llm.quickModel
}

export function getTranslateModel() {
  return store.getState().llm.translateModel
}

/**
 * Resolves the provider for an assistant's SELECTED model.
 *
 * Exact ownership applies: a stale/deleted owning provider entry yields
 * `undefined` instead of borrowing the default provider entry. The default
 * provider applies only when the assistant carries no selected model — that
 * explicit default is a caller action (`getDefaultProvider()`), not a
 * consequence of a failed lookup.
 */
export function getAssistantProvider(assistant: Assistant): Provider | undefined {
  if (!assistant.model) return getDefaultProvider()
  return getProviderByModel(assistant.model)
}

/**
 * Resolves the configured provider entry that exactly owns `model`.
 *
 * Contract: only `provider.id === model.provider` is an ownership verdict
 * (`findOwningProvider`). Disabled entries still own their models; admission
 * is decided elsewhere. A missing/unknown owning entry returns `undefined`
 * and never substitutes another — e.g. the default model's — provider entry,
 * so stale models fail explicitly before any provider/API invocation. Choosing
 * a default model stays an explicit caller action (`getDefaultModel()` /
 * `getDefaultProvider()`), never an implicit fallback of this lookup.
 */
export function getProviderByModel(model?: Model): Provider | undefined {
  return findOwningProvider(model, getStoreProviders()) ?? undefined
}

export function getProviderByModelId(modelId?: string) {
  const providers = getStoreProviders()
  const _modelId = modelId || getDefaultModel()?.id
  return providers.find((p) => p.models.find((m) => m.id === _modelId)) as Provider
}

/**
 * Retrieves and normalizes assistant settings with special transformation handling.
 *
 * **Special Transformations:**
 * 1. **Context Count**: `null` means unlimited; `undefined` falls back to `DEFAULT_CONTEXTCOUNT`; finite numbers are preserved as-is
 * 2. **Max Tokens**: Only returns a value when `enableMaxTokens` is true, otherwise returns `undefined`
 * 3. **Max Tokens Validation**: Ensures maxTokens > 0, falls back to `DEFAULT_MAX_TOKENS` if invalid
 * 4. **Fallback Defaults**: Applies system defaults for all undefined/missing settings
 *
 * @param assistant - The assistant instance to extract settings from
 * @returns Normalized assistant settings with all transformations applied
 */
export const getAssistantSettings = (assistant: Assistant): AssistantSettings => {
  const rawContextCount = assistant?.settings?.contextCount
  const contextCount = rawContextCount === undefined ? DEFAULT_CONTEXTCOUNT : rawContextCount
  const getAssistantMaxTokens = () => {
    if (assistant.settings?.enableMaxTokens) {
      const maxTokens = assistant.settings.maxTokens
      if (typeof maxTokens === 'number') {
        return maxTokens > 0 ? maxTokens : DEFAULT_MAX_TOKENS
      }
      return DEFAULT_MAX_TOKENS
    }
    return undefined
  }

  return {
    contextCount,
    temperature: assistant?.settings?.temperature ?? DEFAULT_TEMPERATURE,
    enableTemperature: assistant?.settings?.enableTemperature ?? DEFAULT_ASSISTANT_SETTINGS.enableTemperature,
    topP: assistant?.settings?.topP ?? DEFAULT_ASSISTANT_SETTINGS.topP,
    enableTopP: assistant?.settings?.enableTopP ?? DEFAULT_ASSISTANT_SETTINGS.enableTopP,
    enableMaxTokens: assistant?.settings?.enableMaxTokens ?? DEFAULT_ASSISTANT_SETTINGS.enableMaxTokens,
    maxTokens: getAssistantMaxTokens(),
    streamOutput: assistant?.settings?.streamOutput ?? DEFAULT_ASSISTANT_SETTINGS.streamOutput,
    toolUseMode: assistant?.settings?.toolUseMode ?? DEFAULT_ASSISTANT_SETTINGS.toolUseMode,
    maxToolCalls: assistant?.settings?.maxToolCalls ?? DEFAULT_ASSISTANT_SETTINGS.maxToolCalls,
    enableMaxToolCalls: assistant?.settings?.enableMaxToolCalls ?? DEFAULT_ASSISTANT_SETTINGS.enableMaxToolCalls,
    defaultModel: assistant?.defaultModel ?? DEFAULT_ASSISTANT_SETTINGS.defaultModel,
    reasoning_effort: assistant?.settings?.reasoning_effort ?? DEFAULT_ASSISTANT_SETTINGS.reasoning_effort,
    customParameters: assistant?.settings?.customParameters ?? DEFAULT_ASSISTANT_SETTINGS.customParameters,
    contextWindowAnchor: assistant?.settings?.contextWindowAnchor ?? DEFAULT_ASSISTANT_SETTINGS.contextWindowAnchor
  }
}

export function getAssistantById(id: string) {
  const assistants = store.getState().assistants.assistants
  return assistants.find((a) => a.id === id)
}

export async function createAssistantFromAgent(agent: AssistantPreset) {
  const assistantId = uuid()
  const topic = getDefaultTopic(assistantId)

  const assistant: Assistant = {
    ...agent,
    id: assistantId,
    name: agent.name,
    emoji: agent.emoji,
    topics: [topic],
    model: agent.defaultModel,
    type: 'assistant',
    settings: agent.settings || DEFAULT_ASSISTANT_SETTINGS
  }

  // The default topic must exist in SQLite with its
  // assistantId before the assistant (and topic) is exposed in Redux.
  await ensureOrdinaryTopicOwnership(topic.id, assistantId, topic.name, topic.isAutoNamingEligible === true)

  store.dispatch(addAssistant(assistant))

  window.toast.success(i18n.t('message.assistant.added.content'))

  return assistant
}
