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
import type { PayloadAction } from '@reduxjs/toolkit'
import { createSlice } from '@reduxjs/toolkit'
import { DEFAULT_STREAM_OPTIONS_INCLUDE_USAGE, isMac, LATEST_PRIVACY_POLICY_VERSION } from '@renderer/config/constant'
import { TRANSLATE_PROMPT } from '@renderer/config/prompts'
import { DEFAULT_SIDEBAR_ICONS } from '@renderer/config/sidebar'
import type {
  ApiServerConfig,
  AssistantsSortType,
  CodeStyleVarious,
  LanguageVarious,
  OpenAIServiceTier,
  S3Config,
  SidebarIcon,
  TranslateLanguageCode
} from '@renderer/types'
import { ThemeMode } from '@renderer/types'
import type {
  OpenAICompletionsStreamOptions,
  OpenAIReasoningSummary,
  OpenAIVerbosity
} from '@renderer/types/aiCoreTypes'
import { API_SERVER_DEFAULTS, UpgradeChannel } from '@shared/config/constant'
import { normalizeLanguage } from '@shared/config/languages'
import { createTransform } from 'redux-persist'
import { v4 as uuid } from 'uuid'

export type SendMessageShortcut = 'Enter' | 'Shift+Enter' | 'Ctrl+Enter' | 'Command+Enter' | 'Alt+Enter'

// Canonical resizable sidebar width bounds (single source of truth — do not
// scatter width literals elsewhere; import these instead).
// Both home sidebars share one 220px minimum: the topic header carries
// 新建话题 plus three 28px icon slots beside a flexible add button, and the
// left assistants pane is unified to the same floor. Default and maximum are
// shared as well.
export const SIDEBAR_DEFAULT_WIDTH = 275
export const SIDEBAR_MAX_WIDTH = 600
export const SIDEBAR_MIN_WIDTH = 220

/** Normalize any home sidebar width (persisted load or resize dispatch). */
export const normalizeSidebarWidth = (width: unknown): number => {
  if (typeof width !== 'number' || !Number.isFinite(width)) return SIDEBAR_DEFAULT_WIDTH
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, width))
}

// Unified workspace sidebar: the single left panel replacing the former
// assistants + topics dual panels. Expanded width shares the canonical
// 220–600 clamp; the default is ~300px. Collapse is fully hidden — there is
// no narrow rail in production.
export const WORKSPACE_SIDEBAR_DEFAULT_WIDTH = 300
/** @deprecated the narrow quick rail is removed (collapse hides the panel).
 *  Inert persisted-compat constant; production budgets no longer count 64px. */
export const WORKSPACE_SIDEBAR_RAIL_WIDTH = 64

/** Normalize the unified workspace sidebar expanded width. */
export const normalizeWorkspaceSidebarWidth = (width: unknown): number => {
  if (typeof width !== 'number' || !Number.isFinite(width)) return WORKSPACE_SIDEBAR_DEFAULT_WIDTH
  return Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, width))
}

/** Legacy dual-panel persisted fields mapped onto the unified workspace state. */
export interface LegacySidebarPersist {
  showAssistants?: unknown
  showTopics?: unknown
  assistantsWidth?: unknown
  topicListWidth?: unknown
}

/**
 * One-shot legacy mapping for persisted dual-panel state (assistantsWidth /
 * showAssistants preferred, topicListWidth / showTopics as fallback). Used
 * by the persist migration; the legacy fields themselves stay inert.
 */
export function resolveWorkspaceSidebarFromLegacy(persisted: LegacySidebarPersist): {
  visible: boolean
  width: number
} {
  const rawVisible = persisted?.showAssistants ?? persisted?.showTopics
  const visible = typeof rawVisible === 'boolean' ? rawVisible : true
  const rawWidth = persisted?.assistantsWidth ?? persisted?.topicListWidth
  return { visible, width: normalizeWorkspaceSidebarWidth(rawWidth) }
}

// Re-export for backward compatibility
export { DEFAULT_SIDEBAR_ICONS }

export type AssistantIconType = 'model' | 'emoji' | 'none'

export type UserTheme = {
  userFontFamily: string
  userCodeFontFamily: string
}

export interface SettingsState {
  /** @deprecated dual-panel navigation is unified into the single workspace
   *  sidebar. Inert persisted field kept for historical data compatibility;
   *  the persist migration maps it onto `workspaceSidebarVisible`. */
  showAssistants: boolean
  /** @deprecated dual-panel navigation is unified into the single workspace
   *  sidebar. Inert persisted field kept for historical data compatibility;
   *  the persist migration maps it onto `workspaceSidebarVisible`. */
  showTopics: boolean
  /** Unified workspace sidebar visibility (the single left panel). */
  workspaceSidebarVisible: boolean
  /** @deprecated collapse is fully hidden (no narrow rail). Inert persisted
   *  field kept for historical data compatibility; production no longer reads it. */
  workspaceSidebarCollapsed: boolean
  /** Unified workspace sidebar expanded width (resizable). */
  workspaceSidebarWidth: number
  /** @deprecated the tag-based assistant view switching is removed;
   *  the assistant list always renders in list form. Inert persisted field
   *  kept for historical data compatibility. */
  assistantsTabSortType: AssistantsSortType
  sendMessageShortcut: SendMessageShortcut
  language: LanguageVarious
  targetLanguage: TranslateLanguageCode
  proxyMode: 'system' | 'custom' | 'none'
  proxyUrl?: string
  proxyBypassRules?: string
  userName: string
  userId: string
  /** @deprecated The show-prompt control is removed from the UI and the Prompt
   *  always renders. Inert persisted field kept for historical data
   *  compatibility; current runtime no longer honors it. */
  showPrompt: boolean
  showMessageDivider: boolean
  launchOnBoot: boolean
  theme: ThemeMode
  userTheme: UserTheme
  windowStyle: 'transparent' | 'opaque'
  fontSize: number
  /** @deprecated fixed product behavior — topics always render on the right.
   *  Inert persisted field kept for historical data compatibility;
   *  current runtime no longer honors it. */
  topicPosition: 'left' | 'right'
  /** @deprecated topic time is always shown. Inert persisted field kept for
   *  historical data compatibility. */
  showTopicTime: boolean
  /** @deprecated pinned topics always sort to the top. Inert persisted field
   *  kept for historical data compatibility. */
  pinTopicsToTop: boolean
  /** @deprecated assistant avatars always use Emoji. Inert persisted field kept
   *  for historical data compatibility. */
  assistantIconType: AssistantIconType
  pasteLongTextAsFile: boolean
  pasteLongTextThreshold: number
  /** @deprecated auto-switch to topic sidebar was tied to the removed
   *  left-topic layout. Inert persisted field kept for historical data
   *  compatibility. */
  clickAssistantToShowTopic: boolean
  autoCheckUpdate: boolean
  testPlan: boolean
  testChannel: UpgradeChannel
  renderInputMessageAsMarkdown: boolean
  /** @deprecated code blocks use a fixed read-only viewer baseline; code
   *  execution and the editable CodeMirror capability are removed. Inert
   *  persisted fields kept for historical data compatibility; migration 218
   *  removes them from persisted state. */
  codePreview: {
    themeLight: CodeStyleVarious
    themeDark: CodeStyleVarious
  }
  codeViewer: {
    themeLight: CodeStyleVarious
    themeDark: CodeStyleVarious
  }
  /** @deprecated conversation navigation is a boolean off/on toggle. The
   *  legacy tri-state is migrated to boolean in migration 218. */
  messageNavigation: boolean
  // 数据目录设置
  skipBackupFile: boolean
  // webdav 配置 host, user, pass, path
  webdavHost: string
  webdavUser: string
  webdavPass: string
  webdavPath: string
  webdavAutoSync: boolean
  webdavSyncInterval: number
  webdavMaxBackups: number
  webdavSkipBackupFile: boolean
  webdavDisableStream: boolean
  translateModelPrompt: string
  showTranslateConfirm: boolean
  enableTopicNaming: boolean
  customCss: string
  topicNamingPrompt: string
  // 消息操作确认设置
  confirmDeleteMessage: boolean
  confirmRegenerateMessage: boolean
  // Sidebar icons
  sidebarIcons: {
    visible: SidebarIcon[]
    disabled: SidebarIcon[]
  }
  /** @deprecated Quick Assistant removed. Inert persisted fields kept for
   *  historical data compatibility; no runtime consumer remains. */
  enableQuickAssistant: boolean
  clickTrayToShowQuickAssistant: boolean
  /** @deprecated multi-model answer layout is always fold/tag mode. The
   *  per-message `multiModelMessageStyle` field remains on the Message schema
   *  for Cherry Studio import compatibility; this settings-level default is
   *  removed (migration 218). */
  readClipboardAtStartup: boolean
  /**
   * Default target directory for EVERY file export (Markdown / JSON / image).
   * `null` means the native save dialog picks the location per export.
   */
  exportPath: string | null
  /**
   * Whether Markdown file exports include the assistant reasoning section.
   * Document-level default only: JSON export payloads are never filtered by it.
   */
  exportIncludeThinking: boolean
  thoughtAutoCollapse: boolean
  excludeCitationsInExport: boolean
  standardizeCitationsInExport: boolean
  /** This state is actaully default assistant preset */
  defaultAgent: string | null
  // 订阅的助手地址
  agentssubscribeUrl: string | null
  // 隐私设置
  privacyPolicyVersion?: string
  enableDataCollection: boolean
  enableSpellCheck: boolean
  spellCheckLanguages: string[]
  injectContextTimestamp: boolean
  /**
   * Media-context switch (global, default ON). When ON, historical
   * image/audio/video attachments stay part of the outbound request; when OFF
   * those historical payloads are omitted from the request only. The current
   * triggering turn's media is always sent, and persisted messages/history UI
   * are never touched. A missing persisted key means ON.
   */
  includeHistoryMediaContext: boolean
  /**
   * Disable image compression (global, default OFF — compression is enabled).
   *
   * OFF (default): a newly attached file is prepared in the draft right away
   * — uploaded and, for a static PNG/JPEG/BMP, re-encoded to WebP — and the
   * send waits for that work to finish.
   *
   * ON: nothing happens when a file enters the draft; the send uploads the
   * source bytes verbatim (no early upload, no compression).
   *
   * A missing persisted key means OFF: compression is enabled, the behavior
   * of a fresh install and of an install that selected compression before the
   * switch was inverted.
   */
  disableImageCompression: boolean
  // 使用系统标题栏 (仅Linux)
  useSystemTitleBar: boolean
  // OpenAI
  openAI: {
    // TODO: it's a bad naming. rename it to reasoningSummary in v2.
    summaryText: OpenAIReasoningSummary
    /** @deprecated 现在该设置迁移到Provider对象中 */
    serviceTier: OpenAIServiceTier
    verbosity: OpenAIVerbosity
    streamOptions: {
      includeUsage: OpenAICompletionsStreamOptions['include_usage']
    }
  }
  // Notification
  notification: {
    assistant: boolean
    backup: boolean
    knowledge: boolean
  }
  // Local backup settings
  localBackupDir: string
  localBackupAutoSync: boolean
  localBackupSyncInterval: number
  localBackupMaxBackups: number
  localBackupSkipBackupFile: boolean
  s3: S3Config
  // Developer mode
  enableDeveloperMode: boolean
  /** @deprecated navigation always renders on the left. Inert persisted field
   *  kept for historical data compatibility. */
  navbarPosition: 'left' | 'top'
  // API Server
  apiServer: ApiServerConfig
  showMessageOutline: boolean
  /** @deprecated per-message heading outline retired; the persisted
   *  `showMessageOutline` key stays inert for data compatibility. */
  // Sidebar widths (resizable)
  /** @deprecated dual-panel widths are unified into `workspaceSidebarWidth`.
   *  Inert persisted fields kept for historical data compatibility. */
  assistantsWidth: number
  /** @deprecated dual-panel widths are unified into `workspaceSidebarWidth`.
   *  Inert persisted fields kept for historical data compatibility. */
  topicListWidth: number
}

/**
 * Legacy Main-owned native-config copies (`tray`, `trayOnClose`,
 * `launchToTray`, `disableHardwareAcceleration`) are stripped on both persist
 * and rehydrate, so a same-version or future-version payload that still
 * carries them cannot resurrect the removed renderer fields. The versioned
 * migration handles the normal upgrade path; this transform is the
 * belt-and-braces sanitize for payloads that bypass migration.
 */
const LEGACY_NATIVE_CONFIG_SETTINGS_KEYS = [
  'tray',
  'trayOnClose',
  'launchToTray',
  'disableHardwareAcceleration'
] as const

function stripLegacyNativeConfigKeys(settings: SettingsState): SettingsState {
  if (!settings || typeof settings !== 'object') return settings
  const next = { ...settings }
  for (const key of LEGACY_NATIVE_CONFIG_SETTINGS_KEYS) {
    Reflect.deleteProperty(next, key)
  }
  return next
}

export const settingsPersistTransform = createTransform<SettingsState, SettingsState>(
  (inboundState) => stripLegacyNativeConfigKeys(inboundState),
  (outboundState) => stripLegacyNativeConfigKeys(outboundState),
  { whitelist: ['settings'] }
)

export const initialState: SettingsState = {
  showAssistants: true,
  showTopics: true,
  workspaceSidebarVisible: true,
  workspaceSidebarCollapsed: false,
  workspaceSidebarWidth: WORKSPACE_SIDEBAR_DEFAULT_WIDTH,
  assistantsTabSortType: 'list',
  sendMessageShortcut: 'Enter',
  language: normalizeLanguage(navigator.language),
  targetLanguage: 'en-us',
  proxyMode: 'system',
  proxyUrl: undefined,
  proxyBypassRules: undefined,
  userName: '',
  userId: uuid(),
  showPrompt: true,
  showMessageDivider: true,
  launchOnBoot: false,
  theme: ThemeMode.system,
  userTheme: {
    userFontFamily: '',
    userCodeFontFamily: ''
  },
  windowStyle: isMac ? 'transparent' : 'opaque',
  fontSize: 14,
  topicPosition: 'left',
  showTopicTime: false,
  pinTopicsToTop: false,
  assistantIconType: 'emoji',
  pasteLongTextAsFile: false,
  pasteLongTextThreshold: 1500,
  clickAssistantToShowTopic: true,
  autoCheckUpdate: true,
  testPlan: false,
  testChannel: UpgradeChannel.LATEST,
  renderInputMessageAsMarkdown: false,
  /** @deprecated use codeViewer instead */
  codePreview: {
    themeLight: 'auto',
    themeDark: 'auto'
  },
  codeViewer: {
    themeLight: 'auto',
    themeDark: 'auto'
  },
  // Message style is always bubble, math is fixed to KaTeX, code blocks use
  // the fixed read-only viewer baseline. The former configurable fields are
  // removed (migration 218).
  messageNavigation: false,
  skipBackupFile: false,
  webdavHost: '',
  webdavUser: '',
  webdavPass: '',
  webdavPath: '/cherry-chat',
  webdavAutoSync: false,
  webdavSyncInterval: 0,
  webdavMaxBackups: 0,
  webdavSkipBackupFile: false,
  webdavDisableStream: false,
  translateModelPrompt: TRANSLATE_PROMPT,
  showTranslateConfirm: true,
  enableTopicNaming: true,
  customCss: '',
  topicNamingPrompt: '',
  sidebarIcons: {
    visible: DEFAULT_SIDEBAR_ICONS,
    disabled: []
  },
  enableQuickAssistant: false,
  clickTrayToShowQuickAssistant: false,
  readClipboardAtStartup: true,
  exportPath: null,
  exportIncludeThinking: false,
  thoughtAutoCollapse: true,
  excludeCitationsInExport: false,
  standardizeCitationsInExport: false,
  defaultAgent: null,
  agentssubscribeUrl: '',
  privacyPolicyVersion: LATEST_PRIVACY_POLICY_VERSION,
  enableDataCollection: true,
  enableSpellCheck: false,
  spellCheckLanguages: [],
  injectContextTimestamp: false,
  // Default ON: historical media stays part of the request context.
  includeHistoryMediaContext: true,
  // Default OFF: image compression stays enabled. Turning the switch on
  // uploads the source bytes unchanged at send time instead.
  disableImageCompression: false,
  // 消息操作确认设置
  confirmDeleteMessage: true,
  confirmRegenerateMessage: true,
  // 使用系统标题栏 (仅Linux)
  useSystemTitleBar: false,
  // OpenAI
  openAI: {
    summaryText: 'auto',
    serviceTier: 'auto',
    verbosity: undefined,
    streamOptions: {
      includeUsage: DEFAULT_STREAM_OPTIONS_INCLUDE_USAGE
    }
  },
  notification: {
    assistant: false,
    backup: false,
    knowledge: false
  },
  // Local backup settings
  localBackupDir: '',
  localBackupAutoSync: false,
  localBackupSyncInterval: 0,
  localBackupMaxBackups: 0,
  localBackupSkipBackupFile: false,
  s3: {
    endpoint: '',
    region: '',
    bucket: '',
    accessKeyId: '',
    secretAccessKey: '',
    root: '',
    autoSync: false,
    syncInterval: 0,
    maxBackups: 0,
    skipBackupFile: false
  },

  // Developer mode
  enableDeveloperMode: false,
  // UI
  navbarPosition: 'top',
  // API Server
  apiServer: {
    enabled: false,
    host: API_SERVER_DEFAULTS.HOST,
    port: API_SERVER_DEFAULTS.PORT,
    apiKey: `cs-sk-${uuid()}`
  },
  showMessageOutline: false,
  assistantsWidth: SIDEBAR_DEFAULT_WIDTH,
  topicListWidth: SIDEBAR_DEFAULT_WIDTH
}

const settingsSlice = createSlice({
  name: 'settings',
  initialState,
  reducers: {
    /** @deprecated legacy alias: drives the unified workspace visibility. */
    setShowAssistants: (state, action: PayloadAction<boolean>) => {
      state.showAssistants = action.payload
      state.workspaceSidebarVisible = action.payload
    },
    /** @deprecated legacy alias: toggles the unified workspace visibility. */
    toggleShowAssistants: (state) => {
      state.workspaceSidebarVisible = !state.workspaceSidebarVisible
      state.showAssistants = state.workspaceSidebarVisible
    },
    /** @deprecated legacy alias: drives the unified workspace visibility. */
    setShowTopics: (state, action: PayloadAction<boolean>) => {
      state.showTopics = action.payload
      state.workspaceSidebarVisible = action.payload
    },
    /** @deprecated legacy alias: toggles the unified workspace visibility. */
    toggleShowTopics: (state) => {
      state.workspaceSidebarVisible = !state.workspaceSidebarVisible
      state.showTopics = state.workspaceSidebarVisible
    },
    setWorkspaceSidebarVisible: (state, action: PayloadAction<boolean>) => {
      state.workspaceSidebarVisible = action.payload
    },
    toggleWorkspaceSidebarVisible: (state) => {
      state.workspaceSidebarVisible = !state.workspaceSidebarVisible
    },
    /** @deprecated collapse is fully hidden; kept writing the persisted field for compat. */
    setWorkspaceSidebarCollapsed: (state, action: PayloadAction<boolean>) => {
      state.workspaceSidebarCollapsed = action.payload
    },
    /** @deprecated collapse is fully hidden; kept toggling the persisted field for compat. */
    toggleWorkspaceSidebarCollapsed: (state) => {
      state.workspaceSidebarCollapsed = !state.workspaceSidebarCollapsed
    },
    setSendMessageShortcut: (state, action: PayloadAction<SendMessageShortcut>) => {
      state.sendMessageShortcut = action.payload
    },
    setLanguage: (state, action: PayloadAction<LanguageVarious>) => {
      state.language = action.payload
    },
    setTargetLanguage: (state, action: PayloadAction<TranslateLanguageCode>) => {
      state.targetLanguage = action.payload
    },
    setProxyMode: (state, action: PayloadAction<'system' | 'custom' | 'none'>) => {
      state.proxyMode = action.payload
    },
    setProxyUrl: (state, action: PayloadAction<string | undefined>) => {
      state.proxyUrl = action.payload
    },
    setProxyBypassRules: (state, action: PayloadAction<string | undefined>) => {
      state.proxyBypassRules = action.payload
    },
    setUserName: (state, action: PayloadAction<string>) => {
      state.userName = action.payload
    },
    setShowPrompt: (state, action: PayloadAction<boolean>) => {
      state.showPrompt = action.payload
    },
    setShowMessageDivider: (state, action: PayloadAction<boolean>) => {
      state.showMessageDivider = action.payload
    },
    setLaunchOnBoot: (state, action: PayloadAction<boolean>) => {
      state.launchOnBoot = action.payload
    },
    setTheme: (state, action: PayloadAction<ThemeMode>) => {
      state.theme = action.payload
    },
    setCustomCss: (state, action: PayloadAction<string>) => {
      state.customCss = action.payload
    },
    setFontSize: (state, action: PayloadAction<number>) => {
      state.fontSize = action.payload
    },
    setWindowStyle: (state, action: PayloadAction<'transparent' | 'opaque'>) => {
      state.windowStyle = action.payload
    },
    setPasteLongTextAsFile: (state, action: PayloadAction<boolean>) => {
      state.pasteLongTextAsFile = action.payload
    },
    setAutoCheckUpdate: (state, action: PayloadAction<boolean>) => {
      state.autoCheckUpdate = action.payload
    },
    setTestPlan: (state, action: PayloadAction<boolean>) => {
      state.testPlan = action.payload
    },
    setTestChannel: (state, action: PayloadAction<UpgradeChannel>) => {
      state.testChannel = action.payload
    },
    setRenderInputMessageAsMarkdown: (state, action: PayloadAction<boolean>) => {
      state.renderInputMessageAsMarkdown = action.payload
    },
    setClickAssistantToShowTopic: (state, action: PayloadAction<boolean>) => {
      state.clickAssistantToShowTopic = action.payload
    },
    setSkipBackupFile: (state, action: PayloadAction<boolean>) => {
      state.skipBackupFile = action.payload
    },
    setWebdavHost: (state, action: PayloadAction<string>) => {
      state.webdavHost = action.payload
    },
    setWebdavUser: (state, action: PayloadAction<string>) => {
      state.webdavUser = action.payload
    },
    setWebdavPass: (state, action: PayloadAction<string>) => {
      state.webdavPass = action.payload
    },
    setWebdavPath: (state, action: PayloadAction<string>) => {
      state.webdavPath = action.payload
    },
    setWebdavAutoSync: (state, action: PayloadAction<boolean>) => {
      state.webdavAutoSync = action.payload
    },
    setWebdavSyncInterval: (state, action: PayloadAction<number>) => {
      state.webdavSyncInterval = action.payload
    },
    setWebdavMaxBackups: (state, action: PayloadAction<number>) => {
      state.webdavMaxBackups = action.payload
    },
    setWebdavSkipBackupFile: (state, action: PayloadAction<boolean>) => {
      state.webdavSkipBackupFile = action.payload
    },
    setWebdavDisableStream: (state, action: PayloadAction<boolean>) => {
      state.webdavDisableStream = action.payload
    },
    setCodeViewer: (state, action: PayloadAction<{ themeLight?: string; themeDark?: string }>) => {
      if (action.payload.themeLight !== undefined) {
        state.codeViewer.themeLight = action.payload.themeLight
      }
      if (action.payload.themeDark !== undefined) {
        state.codeViewer.themeDark = action.payload.themeDark
      }
    },
    setTranslateModelPrompt: (state, action: PayloadAction<string>) => {
      state.translateModelPrompt = action.payload
    },
    setShowTranslateConfirm: (state, action: PayloadAction<boolean>) => {
      state.showTranslateConfirm = action.payload
    },
    setEnableTopicNaming: (state, action: PayloadAction<boolean>) => {
      state.enableTopicNaming = action.payload
    },
    setPasteLongTextThreshold: (state, action: PayloadAction<number>) => {
      state.pasteLongTextThreshold = action.payload
    },
    setTopicNamingPrompt: (state, action: PayloadAction<string>) => {
      state.topicNamingPrompt = action.payload
    },
    setSidebarIcons: (state, action: PayloadAction<{ visible?: SidebarIcon[]; disabled?: SidebarIcon[] }>) => {
      if (action.payload.visible) {
        state.sidebarIcons.visible = action.payload.visible
      }
      if (action.payload.disabled) {
        state.sidebarIcons.disabled = action.payload.disabled
      }
    },
    setExportPath: (state, action: PayloadAction<string | null>) => {
      state.exportPath = action.payload
    },
    setExportIncludeThinking: (state, action: PayloadAction<boolean>) => {
      state.exportIncludeThinking = action.payload
    },
    setThoughtAutoCollapse: (state, action: PayloadAction<boolean>) => {
      state.thoughtAutoCollapse = action.payload
    },
    setExcludeCitationsInExport: (state, action: PayloadAction<boolean>) => {
      state.excludeCitationsInExport = action.payload
    },
    setStandardizeCitationsInExport: (state, action: PayloadAction<boolean>) => {
      state.standardizeCitationsInExport = action.payload
    },
    setMessageNavigation: (state, action: PayloadAction<boolean>) => {
      state.messageNavigation = action.payload
    },
    setDefaultAgent: (state, action: PayloadAction<string>) => {
      state.defaultAgent = action.payload
    },
    setAgentssubscribeUrl: (state, action: PayloadAction<string>) => {
      state.agentssubscribeUrl = action.payload
    },
    setEnableDataCollection: (state, action: PayloadAction<boolean>) => {
      state.enableDataCollection = action.payload
    },
    setPrivacyPolicyVersion: (state, action: PayloadAction<string>) => {
      state.privacyPolicyVersion = action.payload
    },
    setEnableSpellCheck: (state, action: PayloadAction<boolean>) => {
      state.enableSpellCheck = action.payload
    },
    setSpellCheckLanguages: (state, action: PayloadAction<string[]>) => {
      state.spellCheckLanguages = action.payload
    },
    setInjectContextTimestamp: (state, action: PayloadAction<boolean>) => {
      state.injectContextTimestamp = action.payload
    },
    setIncludeHistoryMediaContext: (state, action: PayloadAction<boolean>) => {
      state.includeHistoryMediaContext = action.payload
    },
    setDisableImageCompression: (state, action: PayloadAction<boolean>) => {
      state.disableImageCompression = action.payload
    },
    setConfirmDeleteMessage: (state, action: PayloadAction<boolean>) => {
      state.confirmDeleteMessage = action.payload
    },
    setConfirmRegenerateMessage: (state, action: PayloadAction<boolean>) => {
      state.confirmRegenerateMessage = action.payload
    },
    setUseSystemTitleBar: (state, action: PayloadAction<boolean>) => {
      state.useSystemTitleBar = action.payload
    },
    setOpenAISummaryText: (state, action: PayloadAction<OpenAIReasoningSummary>) => {
      state.openAI.summaryText = action.payload
    },
    setOpenAIVerbosity: (state, action: PayloadAction<OpenAIVerbosity>) => {
      state.openAI.verbosity = action.payload
    },
    setOpenAIStreamOptionsIncludeUsage: (
      state,
      action: PayloadAction<OpenAICompletionsStreamOptions['include_usage']>
    ) => {
      state.openAI.streamOptions.includeUsage = action.payload
    },
    setNotificationSettings: (state, action: PayloadAction<SettingsState['notification']>) => {
      state.notification = action.payload
    },
    // Local backup settings
    setLocalBackupDir: (state, action: PayloadAction<string>) => {
      state.localBackupDir = action.payload
    },
    setLocalBackupAutoSync: (state, action: PayloadAction<boolean>) => {
      state.localBackupAutoSync = action.payload
    },
    setLocalBackupSyncInterval: (state, action: PayloadAction<number>) => {
      state.localBackupSyncInterval = action.payload
    },
    setLocalBackupMaxBackups: (state, action: PayloadAction<number>) => {
      state.localBackupMaxBackups = action.payload
    },
    setLocalBackupSkipBackupFile: (state, action: PayloadAction<boolean>) => {
      state.localBackupSkipBackupFile = action.payload
    },
    setS3: (state, action: PayloadAction<S3Config>) => {
      state.s3 = action.payload
    },
    setS3Partial: (state, action: PayloadAction<Partial<S3Config>>) => {
      state.s3 = { ...state.s3, ...action.payload }
    },
    setEnableDeveloperMode: (state, action: PayloadAction<boolean>) => {
      state.enableDeveloperMode = action.payload
    },
    // API Server actions
    setApiServerEnabled: (state, action: PayloadAction<boolean>) => {
      state.apiServer = {
        ...state.apiServer,
        enabled: action.payload
      }
    },
    setApiServerPort: (state, action: PayloadAction<number>) => {
      state.apiServer = {
        ...state.apiServer,
        port: action.payload
      }
    },
    setApiServerApiKey: (state, action: PayloadAction<string>) => {
      state.apiServer = {
        ...state.apiServer,
        apiKey: action.payload
      }
    },
    setShowMessageOutline: (state, action: PayloadAction<boolean>) => {
      state.showMessageOutline = action.payload
    },
    /** @deprecated inert width: dual-panel widths are unified. */
    setAssistantsWidth: (state, action: PayloadAction<number>) => {
      state.assistantsWidth = normalizeSidebarWidth(action.payload)
    },
    /** @deprecated inert width: dual-panel widths are unified. */
    setTopicListWidth: (state, action: PayloadAction<number>) => {
      state.topicListWidth = normalizeSidebarWidth(action.payload)
    },
    setWorkspaceSidebarWidth: (state, action: PayloadAction<number>) => {
      state.workspaceSidebarWidth = normalizeWorkspaceSidebarWidth(action.payload)
    }
  }
})

export const {
  setShowAssistants,
  toggleShowAssistants,
  setShowTopics,
  toggleShowTopics,
  setSendMessageShortcut,
  setLanguage,
  setTargetLanguage,
  setProxyMode,
  setProxyUrl,
  setProxyBypassRules,
  setUserName,
  setShowPrompt,
  setShowMessageDivider,
  setLaunchOnBoot,
  setTheme,
  setFontSize,
  setWindowStyle,
  setPasteLongTextAsFile,
  setAutoCheckUpdate,
  setTestPlan,
  setTestChannel,
  setRenderInputMessageAsMarkdown,
  setClickAssistantToShowTopic,
  setSkipBackupFile,
  setWebdavHost,
  setWebdavUser,
  setWebdavPass,
  setWebdavPath,
  setWebdavAutoSync,
  setWebdavSyncInterval,
  setWebdavMaxBackups,
  setWebdavSkipBackupFile,
  setWebdavDisableStream,
  setCodeViewer,
  setTranslateModelPrompt,
  setShowTranslateConfirm,
  setEnableTopicNaming,
  setPasteLongTextThreshold,
  setCustomCss,
  setTopicNamingPrompt,
  setSidebarIcons,
  setExportPath,
  setExportIncludeThinking,
  setThoughtAutoCollapse,
  setExcludeCitationsInExport,
  setStandardizeCitationsInExport,
  setMessageNavigation,
  setDefaultAgent,
  setAgentssubscribeUrl,
  setEnableDataCollection,
  setPrivacyPolicyVersion,
  setEnableSpellCheck,
  setSpellCheckLanguages,
  setInjectContextTimestamp,
  setIncludeHistoryMediaContext,
  setDisableImageCompression,
  setConfirmDeleteMessage,
  setConfirmRegenerateMessage,
  setUseSystemTitleBar,
  setOpenAISummaryText,
  setOpenAIVerbosity,
  setOpenAIStreamOptionsIncludeUsage,
  setNotificationSettings,
  // Local backup settings
  setLocalBackupDir,
  setLocalBackupAutoSync,
  setLocalBackupSyncInterval,
  setLocalBackupMaxBackups,
  setLocalBackupSkipBackupFile,
  setS3,
  setS3Partial,
  setEnableDeveloperMode,
  setAssistantsWidth,
  setTopicListWidth,
  setWorkspaceSidebarVisible,
  toggleWorkspaceSidebarVisible,
  setWorkspaceSidebarCollapsed,
  toggleWorkspaceSidebarCollapsed,
  setWorkspaceSidebarWidth,
  setShowMessageOutline,
  // API Server actions
  setApiServerEnabled,
  setApiServerPort,
  setApiServerApiKey
} = settingsSlice.actions

export default settingsSlice.reducer

/**
 * Whether the user opted out of image compression.
 *
 * Only an explicit `true` disables compression: a missing value (a persisted
 * state written before this opt-out switch existed) keeps the default OFF,
 * i.e. compression remains enabled.
 */
export const selectDisableImageCompression = (state: { settings: SettingsState }): boolean =>
  state.settings.disableImageCompression === true
