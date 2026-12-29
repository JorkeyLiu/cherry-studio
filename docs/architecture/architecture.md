# Cherry Chat Architecture Reference — Implemented Reality

> **Scope**: This document describes **implemented architecture only** — what exists in the codebase today. It does not describe target architecture, planned evolution, or unimplemented design decisions. For the architecture evolution program (target qualities, phased evolution, debt registry), see [`architecture-evolution-program.md`](../archived/architecture-evolution-program.md).

This is the detailed architecture reference for the Cherry Chat codebase. The top-level [AGENTS.md](../../AGENTS.md) guide is the always-on repository contract and keeps the awareness-level rules; this document carries the full detailed tables (services, directories, Redux slices, AI Core layering, database, IPC, multi-window, tracing, tech stack, retained local compatibility).

Governance is owned by the canonical decision documents, not restated as canonical here: the [Application Identity ADR](../adr/cherry-chat-application-identity.md) (Cherry Chat identity, compatibility boundary, updater/release freeze, platform scope), the [SQLite migration governance](../archived/sqlite-migration.md) (SQLite chat authority), the [Context window governance](../adr/context-window.md) (stable topic context anchor, allowed anchor transitions, compatibility repair, persistence boundary), the [Projection Completeness and Authority Intents](../adr/projection-completeness-authority.md) (loaded projection semantics, typed completeness capabilities, stable-ID navigation/mutation, caller-local complete reads, request-local execution overlay), the [Topic Branches ADR](../adr/topic-branches.md) (true-branch single-entity/owner/reference, effective-route resolution, owner-only mutation with butterfly effect and missing-anchor fail-closed), the [Chat Viewport Position](../adr/chat-viewport-position.md) (chat viewport position: route-local stable viewport, page reactivation, same-route in-place continuity, streaming reading/follow and intent priority, restore intent/ownership lifecycle, snapshot/default positioning, divider stable completion, atomic visibility), and the [Keyboard Focus & Tab Navigation ADR](../adr/keyboard-focus-interaction.md) (Tab navigation default deny with explicit allow scope, navigation vs Tab text function, input-island focus intent, IME and evidence boundaries). The personal multi-device sync experiment and its governance documents were retired and removed from the repository; no synchronization capability is part of the current implementation. This reference links those documents instead of duplicating their decision tables.

## Contents

- [Top-Level Layout](#top-level-layout)
- [Key Path Aliases](#key-path-aliases)
- [Main Process (`src/main/`)](#main-process-srcmain)
- [Renderer Process (`src/renderer/src/`)](#renderer-process-srcrenderersrc)
- [Redux Store (`src/renderer/src/store/`)](#redux-store-srcrenderersrcstore)
- [Database Layer](#database-layer)
- [IPC Communication](#ipc-communication)
- [AI Core (`packages/aiCore/`)](#ai-core-packagesaicore)
- [Multi-Window Architecture](#multi-window-architecture)
- [Logging](#logging)
- [Tracing (OpenTelemetry)](#tracing-opentelemetry)
- [Tech Stack](#tech-stack)
- [Retained Local Compatibility Boundary](#retained-local-compatibility-boundary)

## Top-Level Layout

```
src/
  main/          # Node.js backend (Electron main process)
  renderer/      # React UI (Electron renderer process)
  preload/       # Secure IPC bridge (contextBridge)
packages/
  aiCore/        # @cherrystudio/ai-core — AI SDK v6 provider abstraction (provider extension registry + runtime executor)
  shared/        # Cross-process types, constants, IPC channel definitions
  mcp-trace/     # Generic OpenTelemetry tracing (retained; package name is historical)
  extension-table-plus/  # TipTap table extension
```

## Key Path Aliases

| Alias | Resolves To |
|---|---|
| `@main` | `src/main/` |
| `@renderer` | `src/renderer/src/` |
| `@shared` | `packages/shared/` |
| `@types` | `src/renderer/src/types/` |
| `@logger` | `src/main/services/LoggerService` (main) / `src/renderer/src/services/LoggerService` (renderer) |
| `@mcp-trace/trace-core` | `packages/mcp-trace/trace-core/` |
| `@cherrystudio/ai-core` | `packages/aiCore/src/` |

## Main Process (`src/main/`)

Node.js backend services. Key services:

| Service | Responsibility |
|---|---|
| `WindowService` | Electron window lifecycle management |
| `KnowledgeService` | RAG / knowledge base (via `@cherrystudio/embedjs`) |
| `AnthropicService` | Anthropic API integration |
| `LoggerService` | Winston-based structured logging (daily rotate) |
| `BackupManager` | Data backup/restore (WebDAV, S3, Nutstore) |
| `ChatDbService` | SQLite chat database (`Data/chat.db`) connection lifecycle, schema migrations, integrity checks, and maintenance coordination — see `src/main/services/chatDb/` |
| `ChatDbAggregateService` | Command-oriented typed access to the chat database (topics, messages, blocks, topic_segments, file references); the `ChatDb_*` IPC channels map 1:1 onto its capabilities. Also owns resend-attempt authority: Main-accepted latest execution per message wins (connection-scoped TEMP authority tables, no persistent migration); superseded executions lose write/display rights without error |
| `ApiServerService` | Express HTTP API server (Swagger docs at `/api-docs`) |
| `AppUpdater` | electron-updater auto-update (frozen; see the Application Identity ADR) |
| `ShortcutService` | Global keyboard shortcuts |
| `ThemeService` | System theme detection/application |
| `CopilotService` | GitHub Copilot OAuth integration |
| `PythonService` | Pyodide WASM Python runtime |
| `NodeTraceService` | OpenTelemetry trace export |

## Renderer Process (`src/renderer/src/`)

React 19 + Redux Toolkit SPA. Key structure:

```
aiCore/          # Legacy AI pipeline (deprecated, migrating to packages/aiCore)
components/      # Shared UI components (Ant Design 5 + styled-components + TailwindCSS v4)
databases/       # Dexie (IndexedDB) — files catalog, settings, knowledge notes, translation history/languages, quick phrases
hooks/           # React hooks (useAssistant, useChatContext, useModel, etc.)
pages/           # Route pages (home eager; files/notes/knowledge/settings/launchpad lazy-loaded as separate chunks — see route loading below)
services/        # Frontend services (ApiService, ModelService, etc.) consuming the preload window.api typed surface
store/           # Redux Toolkit slices
types/           # TypeScript type definitions
workers/         # Web Workers
windows/         # Multi-window entry points (mini, trace viewer)
```

Route loading (implemented 2026-08-30, renderer-only; task-dialog overlay since chat-only base; settings-only Activity keep-alive pilot added later): `HomePage` eager and always mounted and visible; `FilesPage`/`KnowledgePage`/`SettingsPage` lazy-loaded as separate production chunks via `React.lazy`/`Suspense` and rendered inside a centered in-app modal task dialog (`TaskDialog`) above the visible chat base — never as full-page routes, and the chat base is never hidden or unmounted. The pilot keeps the Settings overlay resident behind a host `Activity` (state/DOM survive hidden periods, effects stop); Files/Knowledge retain the route-mounted dialog's destroy-on-hide semantics. Tagged chunk-load failures show explicit retry/Home recovery inside the dialog, untagged render errors bubble to the global boundary — no Main/preload/shared IPC/SQLite/Dexie/identity/sync governance crossing. Dialog close navigates explicitly to `/`; legacy `/launchpad` entries redirect to `/`; the notebook page and its nav entries are removed (storage/migration compatibility preserved).

### Keyboard and focus policy

A single central policy module (`src/renderer/src/nativeKeyboardDefaultPolicy.ts`) owns application keyboard/focus semantics. Non-Tab keys keep the capture observer plus one-shot bubble finalizer: an unconsumed native default is suppressed, while IME composition, modifier combinations, and editing targets are preserved. Plain Tab is handled at capture: the module resolves the nearest owner from `composedPath()`, and when the same element is both a navigation member and a feature owner, navigation is resolved first. Navigation scopes are declared in the DOM by `data-tab-nav-group="name"` together with `data-tab-nav-member` (members in DOM order, cycling only among eligible members of the same scope, never across scopes). Tab features are registered rather than merely declared: `registerTabFeature(element, feature, handler)` sets `data-tab-feature="name"` and records the handler in a WeakMap, returning a cleanup that unregisters the handler and removes the attribute. The feature dispatcher synchronously calls the registered handler once and then, in `finally`, calls `event.preventDefault()`: default deny is enforced by the dispatcher, not by preventing first and letting the original component handle the event. A feature with no registered handler is denied and its handler is never called. Original React Tab handlers are migrated into this registry to avoid duplicate handling. Undeclared positions get no business Tab semantics; `Ctrl/Meta/Alt+Tab` and IME composition are not taken over. The main renderer root (`App.tsx`) installs the policy once; the trace window installs it with `{ pointerFocusRelease: false }`, so no trace pointer release is added. Navigation initially declares only the message editor find/replace scope (each inline/expanded copy independent). Feature access points are distinct from navigation declarations and currently are: `code-indent`, registered by the `CodeEditorImpl` public wrapper on `view.contentDOM` in `onCreateEditor` (direct `indentMore`/`indentLess`, preserving the real wrapper's existing Tab indent and cleaned up on unmount); `snippet-completion`, registered by the expanded Inputbar; and `shortcut-recording`, registered by the ShortcutSettings editing input. The CodeMirror wrapper (`@uiw/react-codemirror`) does default `indentWithTab: true`; the native handler does not indent again because the event is already prevented. The same module owns pointer-focus release in the main window: a pointer-landed non-editable control releases focus after click handling settles, including once an Ant Design overlay host closes, while keyboard focus, editable targets, programmatic focus, the input-island root, and focus inside an open overlay are never touched and the click itself is never cancelled. Tab admission (default deny with explicit allow scope), navigation-vs-Tab-text-function separation, and input-island focus handoff are governed by the [Keyboard Focus & Tab Navigation ADR](../adr/keyboard-focus-interaction.md); this section records implementation locations only.

### Chat layout operation protocol (`src/renderer/src/pages/home/`)

One logical height episode owns one layout operation, stepped synchronously through caller-supplied ports — no timers, no rAF, no observers inside the step. The semantic footprint (`stepLayoutOperation` in `Messages/layoutOperation.ts`) advances only on real size revisions; the visual footprint (`stepLayoutVisualFrame`, fed by per-frame `useLayoutEpisodeFrame` callbacks) settles fractional per-frame heights under the SAME operation the semantic revision opened, and the close absorbs the exact terminal residual once. `LayoutCoordinator` owns operation truth (operationId + routeKey + declare sequence); each layout surface keeps one caller-local cursor via `createLayoutOperationBinding(reason)`, which binds the semantic and visual steps on that cursor and never touches a clock or `scrollTop` — all scroll compensation stays with the keeper, the sole compensation owner. The `reason`/begin token is opaque caller provenance (downstream never branches on it): the generic layer takes it as a non-empty parameter and owns no origin identity, while each consumer adapter owns its token — e.g. the composer adapter (`Messages/composerOverlayGeometry.ts`) injects `COMPOSER_OVERLAY_SETTLE_REASON` via `createComposerOverlayBinding()` / `stepComposerOverlayOperation`, used by `Chat.tsx`. A second consumer only needs its own reason constant plus a binding from the same factory; it shares no state with the composer slot.

Concurrent layout (same surface = same slot): when several participants animate one slot at once, the visual footprint is aggregated per participant — one frame per participant merged by the slot's own placement rule (vertical sums heights, horizontal sums widths, overlay takes max/max) — while the viewport still consumes a single geometry and a single operation. A registered participant with no frame yet falls back to its latest semantic measure so a joining animator never jump-cuts the aggregate; visuals never touch the semantic snapshot, revisions, or operation ids. The group operation identity comes from the slot's semantic operationId: two sources transitioning share exactly one operation, one source going idle keeps the episode open with no end, and only the last idle terminal-settles (the visual-to-semantic convergence under that same operation) and ends it once. Unregister drops that participant's frame and recomputes from the survivors; re-registration never reuses a stale frame; stale frames after unregister, and residual frames after a route or user-intent cancel, settle nothing.

## Redux Store (`src/renderer/src/store/`)

Slices (redux-persist enabled; `residentRegistry` is non-persisted — see below):

| Slice | State |
|---|---|
| `assistants` | AI assistant configurations (including the default `contextCount` and the per-topic context-window anchor — see [Context window governance](../adr/context-window.md)) |
| `settings` | App-wide settings |
| `llm` | LLM provider/model configs |
| `messageBlock` | Message block rendering state (block entities may cover a broader cache than the loaded message projection; block presence never proves message completeness — see [Projection Completeness and Authority Intents](../adr/projection-completeness-authority.md)) |
| `messages` | Ordinary topic message projection — loaded ID lists per topic (`messageIdsByTopic`) with entity dictionary; completeness is always `'loaded-projection'` (resident/loaded vs explicit-empty vs unloaded are distinct); never the whole topic — see [Projection Completeness and Authority Intents](../adr/projection-completeness-authority.md). Route-switch scroll position (per-route stable viewport session, restore lifecycle, divider completion including explicit continuation, atomic visibility; the chat base stays mounted and visible — secondary tasks are centered in-app modal dialogs, never a hidden Activity workspace on the chat side, so opening/closing a task is not a page deactivation: the Settings overlay is a host-Activity keep-alive pilot while Files/Knowledge keep dialog destroy-on-hide semantics; it saves no snapshot and creates no cross-route restore intent, while the provider-owned overlay handoff suspends the in-flight activation on open and re-arms the same validated-continuation/read pipeline on close) and same-route in-place continuity plus streaming reading/follow intent priority is owned by [Chat Viewport Position](../adr/chat-viewport-position.md), not by this slice. Implementation mapping (locations only, no call chains): renderer Messages viewport is a normal document-flow column (oldest-first DOM top→bottom) under the single `flowScrollGeometry` positive-coordinate primitive (top/oldest 0, bottom/newest max(0, sh - ch)); legacy Main saved-position records are coordinate-gated by `normalizeSaved` (tagged flow-v1 numerics intact, foreign-space numerics dropped, identity anchor + bottom classification preserved, anchorless foreign numbers fall through to bottom/latest); viewport controller/context plus interaction region keeper (duties still history/follow/restore/nav) and intent/streaming helpers with the DPR residual threshold retained; the route viewport provider owns the task-dialog open/close activation handoff and carries the single location/task signal (`isTaskDialogPath`), supplied once by `HomePage`, with no page-local pathname checks inside the conversation tree; contract-level regression in the conversation scroll-intent/streaming/edit-region/fold-region E2E specs with focused component suites alongside. Major-page navigation is no longer a page change: the chat base never deactivates, and a task-dialog roundtrip returns to the same chat route's stable position with first-visible correctness (revalidated on close through the existing lanes, zero writes while the retained viewport is valid), and retained-projection validation stays presentation-only. |
| `knowledge` | Knowledge base entries |
| `shortcuts` | Keyboard shortcuts |
| `tabs` | Tab management |
| `residentRegistry` | Renderer-local non-persisted per-topic completeness (`chatData`, `segments`, `residentTopic = chatData && segments`) and monotonic `applicabilityGeneration`; staged joint publication of latest-window chat-data plus segments via one dispatch (`resident/jointPublishComplete`) — lifecycle foundation with B-01..B-05 retention enforcement implemented renderer-local per `archived/architecture-evolution-program.md` §6.5; Phase 4 closed 2026-08-29 |

### Configuration ownership (native vs renderer)

Native (device-local) configuration for `tray`/`trayOnClose`/`launchToTray`/`disableHardwareAcceleration` is Main-owned in electron-store via `ConfigManager` (`src/main/services/ConfigManager.ts`); `ConfigManager` does not import `ReduxService` — Main services import it. The wire contract is the shared snapshot types in `packages/shared/config/nativeConfig.ts` over the two `NativeConfig_Get`/`NativeConfig_Update` channels (`packages/shared/IpcChannel.ts`), exposed as `window.api.nativeConfig.get/update` (`src/preload/index.ts`) and handled in `src/main/ipc.ts`, both returning the full Main-confirmed snapshot. `getNativeConfig()` is read-only (existing getters, all default `false`); `updateNativeConfig()` validates the single-key change, applies the linked tray rules (enabling either child enables `tray`; disabling `tray` clears both children), batch-persists only changed keys, notifies tray subscribers only on an actual `tray` change after a successful write, and returns the re-read snapshot; the generic setter rejects native keys. Renderer copies of the four keys are removed from `SettingsState`; the settings page reads/writes only through the page-local `useNativeConfig` projection, presents nothing before a successful Main read, and replaces UI state solely with Main-confirmed snapshots. Compatibility: redux-persist v235 migration plus `settingsPersistTransform` strip the four legacy copies on upgrade/persist/rehydrate, never sending them to Main, so a restored old backup cannot override the current machine's Main keys; the L3 backup/restore itself copies and replaces only IndexedDB, Local Storage, and Data and never touches electron-store. Defaults, native effect timing (hardware-acceleration read before app-ready in `src/main/index.ts`, so changes still apply next launch; tray keys read at runtime/startup as before), OS login items, and the L3 format are unchanged, and no other preferences are covered by this native-config boundary. Language and theme remain dual (Main services read the native copies, renderer copies drive the UI; `ThemeProvider` syncs theme over IPC). `launchOnBoot` has no native key — its only persisted copy is the renderer setting, and the effective act is the OS login item written by `AppService` over IPC. API Server settings, LLM providers, and knowledge bases remain renderer Redux state that Main reads back through `ReduxService` (`src/main/apiServer/config.ts`, `apiServer/utils`, knowledge route handlers); they are not covered by this boundary, and nothing in this section alters the ADR-governed chat authority, projection completeness, context-window, branch, model-metadata, or identity semantics.



### SQLite (authoritative for ordinary chat)

- `Data/chat.db` lives in the main process, written through `ChatDbAggregateService` (Drizzle ORM + better-sqlite3). Main SQLite is the sole authority for complete topic messages, deterministic `sort_order`->`id` order, answer-group membership/order, mutation scope, Segment membership/catalog, and context closure derivation — see [Projection Completeness and Authority Intents](../adr/projection-completeness-authority.md). Branch routing and owner-only mutation (single entity, permanent owner, read-only ancestor references, butterfly effect, missing-anchor fail-closed) are owned by [Topic Branches ADR](../adr/topic-branches.md).
- The renderer never holds a SQLite connection — it accesses chat data via typed IPC (`api.*` wrappers) through `SqliteMessageDataSource` (`src/renderer/src/services/db/SqliteMessageDataSource.ts`).
  Ordinary Redux message state is only a loaded projection (`completeness: 'loaded-projection'`); typed completeness reads (`'window'`, `'answer-group'`, `'context-closure'`, `'whole-topic'`, `'naming-context'`, `'topic-activity'`) are caller-local,
  short-lived capabilities whose complete messages/blocks never enter ordinary Redux. Window-outside navigation uses stable message ID + `around` reads with atomic merge;
  Main mutations resolve stable-ID authority intents transactionally while the renderer commits only the loaded intersection;
  resend/regenerate executes under a request-local overlay that survives renderer eviction (Redux is an optional mirror).
- See `src/main/services/chatDb/` (connection lifecycle, migrations, repositories). Governance: [SQLite migration governance](../archived/sqlite-migration.md).
- Sync (retired — the experimental personal multi-device sync capability and its service, IPC, relay, and UI surfaces were removed): a fresh database no longer creates any sync tables. In a database created by an earlier version, the retired sync tables, rows, and journal entries are inert and left untouched, and read-only backup validation optionally tolerates the retired sync migration keys (`005`–`014`) so those files remain readable. `sync_outbox`/`sync_applied`/`sync_state`/`sync_entity_clock` (`005_sync_metadata`), `sync_field_clock`/`sync_conflict_log` (`006_sync_field_merge`), and the later sync tables (`008_sync_channel_reset`, `009_sync_membership_clock`, `010_sync_parent_order_frame`, `011_sync_parent_order_frame_parent_id_unbounded`, `012_sync_frame_high_water`, `013_sync_stable_replace_register`, `014_sync_*`) are named here as historical compatibility facts only; Main-owned better-sqlite3 remains the local chat authority.

### IndexedDB (Dexie)

`src/renderer/src/databases/index.ts`:

- **Live tables**: `files` (catalog), `settings`, `knowledge_notes`, `translate_history`, `translate_languages`, `quick_phrases`
- **Exceptions (retained local compatibility, not ordinary runtime chat authority)**:
  - `topics` / `message_blocks` — message-block UI and retained legacy renderer-side structures (not an active agents subsystem)
  - `topic_segments` — retained legacy local schema
- Schema is versioned with upgrade functions (`upgradeToV5`, `upgradeToV7`, `upgradeToV8`).

## IPC Communication

- Channel constants defined in `packages/shared/IpcChannel.ts` — the shared contract.
- Renderer → Main: `ipcRenderer.invoke(IpcChannel.XXX, ...args)` via `api.*` wrappers in `src/preload/index.ts`.
- Main → Renderer: `webContents.send(channel, data)`.
- Tracing: `tracedInvoke()` in preload attaches OpenTelemetry span context to IPC calls.
- Typed API surface exposed via `contextBridge` as `window.api`.
- Data-access contract R-02..R-06 (Phase 5) implemented via S6.1-S6.3: windowed reads R-02/R-03 (`chatdb:fetch-messages-window`), authority-aware answer-group/branch/insert/search-hit (R-05/R-04), context closure R-06 with typed completeness, stable-ID anchoring, deterministic `sort_order`->`id`, viewport/context separation, generation applicability-only; Main SQLite remains authoritative; coordinated IPC contract preserved; Phase 5 closed 2026-08-29 (outcome/residual-risk). Current completeness/authority semantics are owned by [Projection Completeness and Authority Intents](../adr/projection-completeness-authority.md): Main window-read metadata vs renderer viewport `MessageWindow` vs local latest-window completeness stay distinct; whole-topic/context-closure/answer-group/naming/activity reads are caller-local and short-lived; request-local execution overlay (not Redux) owns resend/regenerate execution.
- Sync MVP (2026-09-03, `cef4689726` plus audited hardening; capability since retired and removed): the manual sync channels (`sync:get-config` / `set-config` / `get-status` / `sync:sync`, typed via `packages/shared/IpcChannel.ts` plus preload `window.api.sync`) and the accompanying service/IPC/relay/UI surfaces were experimental and are no longer present in the current implementation.

## AI Core (`packages/aiCore/`)

Model metadata (model-centric reference vs canonical vs display, enrichment-only, upstream-final) is governed by [Model Metadata Governance](../adr/model-metadata.md); this section describes implementation locations only. Canonical facts come from `models.json` and reference serving facts from `api.json` inside `snapshot.providers[canonicalLab]` (display-only, never the user connection; cost/limits/effort merge into the Edit Model effective view with source marking). App provider entries are user-defined connections, never built-in supplier identities; requests send the user `Model.id` lazily with metadata never gating or rewriting. Owning-provider source mapping remains only for connection logos and request-lane serving suggestions. See the governance doc for the decision table and lookup contracts.

The `@cherrystudio/ai-core` package abstracts AI SDK providers and runtime execution. Built on Vercel AI SDK v6 (`ai`):

```
src/core/
  providers/    # Provider extension registry — ProviderExtension / ExtensionRegistry (core/),
                # built-in extensions (core/initialization.ts), types (types/)
  runtime/      # RuntimeExecutor + createExecutor factory, plugin engine
  plugins/      # Built-in plugins
  options/      # Request option preparation
  models/       # Model types
  errors/       # Error types
```

- Built-in extensions registered via `extensionRegistry.registerAll(coreExtensions)` in `core/providers/core/initialization.ts`: Anthropic, Azure, DeepSeek, Google, OpenAI/OpenAI-compatible, OpenRouter, xAI; further backends are contributed through `extensionRegistry.register()`.
- `createExecutor` / `createOpenAICompatibleExecutor` (`core/runtime/`) build a `RuntimeExecutor` with optional plugin composition.
- Custom fork of the openai package: `@cherrystudio/openai` (aliased as `openai`).

## Multi-Window Architecture

The renderer builds multiple HTML entry points (inputs declared in `electron.vite.config.ts`):

- `index.html` — Main application window
- `traceWindow.html` — trace viewer (`src/renderer/src/trace/`)

## Logging

```typescript
import { loggerService } from "@logger";
const logger = loggerService.withContext("moduleName");
// Renderer only: loggerService.initWindowSource('windowName') first
logger.info("message", CONTEXT);
logger.warn("message");
logger.error("message", error);
```

- Backend: Winston with daily log rotation into `userData/logs/`.
- Never use `console.log` — always use `loggerService`.
- See [AGENTS.md](../../AGENTS.md) for the developer guide.

## Tracing (OpenTelemetry)

- `packages/mcp-trace/` provides trace-core and trace-node/trace-web adapters.
- The active path: `NodeTraceService` exports spans through `FunctionSpanExporter` into `SpanCacheService` (trace viewer window) via `CacheBatchSpanProcessor`.
- OTLP HTTP export (trace-node/trace-web) is optional and used only when an endpoint is configured.
- IPC calls can carry span context via `tracedInvoke()`.

## Tech Stack

| Layer | Technologies |
|---|---|
| Runtime | Electron 41, Node ≥24.11.1 |
| Frontend | React 19, TypeScript (~5.8) |
| UI | Ant Design 5.27, styled-components 6, TailwindCSS v4 |
| State | Redux Toolkit, redux-persist, Dexie (IndexedDB) |
| Rich Text | TipTap 3.2 (with Yjs collaboration) |
| AI SDK | Vercel AI SDK v6 (`ai`), `@cherrystudio/ai-core` |
| Build | electron-vite 5 with rolldown-vite 7 (experimental) |
| Test | Vitest 3 (unit), Playwright (E2E) |
| Lint/Format | ESLint 9, oxlint, Biome 2 |
| DB (main) | Drizzle ORM + better-sqlite3 (SQLite) — see `src/main/services/chatDb/` |
| DB (renderer) | Dexie (IndexedDB) |
| Logging | Winston + winston-daily-rotate-file |
| Tracing | OpenTelemetry |
| i18n | i18next + react-i18next |

## Retained Local Compatibility Boundary

The following identifiers are retained local formats, persistence keys, schemas, or profile guards — not target application identity. They protect existing local data and same-application backup/restore; governance is defined by the [Application Identity ADR](../adr/cherry-chat-application-identity.md). Current implementation locations are listed here only.

- Dexie database name `CherryStudio` (`src/renderer/src/databases/index.ts`).
- redux-persist key `persist:cherry-studio` (`src/renderer/src/store/index.ts`).
- Existing local SQLite/Dexie schema literals, including the same-application backup/restore archive schema.
- Protected default profile names `Cherry Studio` / `CherryStudio` — the startup guard rejects these as Cherry Studio default profiles (per the Application Identity ADR).
- `cherrystudio://` deep-link format — legacy functional format reference, not a registered target scheme.
