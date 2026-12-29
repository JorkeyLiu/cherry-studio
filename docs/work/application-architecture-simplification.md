# 应用架构简化计划（Application Architecture Simplification）

> **状态**：活跃计划（`docs/work/`）。本文不是 ADR；条目状态以回填证据为准，未回填的按待验证处理。A0 核实完成；A1、A2、A3 已实施，并已在组合分支以代码 `dd7bed5eb8`（Node v24.11.1 / pnpm 10.27.0）完成最终验证（§4）。A5–A7 仍为候选。A4 首批四项已完成（§3 边界与验证记录）；A4 后续清单项未处理，不宣称全部完成。
> **与 S 系列的关系**：本文与 [应用运行时演进蓝图](application-runtime-evolution-blueprint.md) 的 S0–S5 分开编号、分开证据。本文不继承、不关闭、不重开 S0–S5 的任何结论；S 系列残余项只作为本文核实问题的输入，不作为本文结论。
> **治理边界**：持久语义由 ADR 唯一治理（见蓝图 §2 链接的投影完备性、上下文窗口、视口定位、分支治理）。本文与 ADR 冲突时以 ADR 为准；任一条目需要改动 ADR 语义时先停止，回治理决策流程。
> **纪律**：先核实、后决定；每项写明可消除职责、保护边界与停止条件；不新增全局框架、不新增产品语义、不预设达标线。

## 1. 目的与非目标

目的：识别应用层中可消除的重复职责与倒置依赖，逐项核实后再决定是否收敛。

非目标：不另建第二套状态源或调度框架；不改变 Main 权威、投影完备性、上下文锚点、视口与分支的既有语义；不以本文关闭任何 S 系列条目。

## 2. 条目总览

| 条目 | 性质 | 可消除职责（候选，以核实为准） | 保护边界 | 停止条件 |
|---|---|---|---|---|
| A0 | 前置核实（已完成） | 不消除任何职责；结论：跨窗 action 同步生产链无生产接收方依赖（闲置链），A1 可在该结论范围内退休整链 | 不为核实而改动生产窗口结构；仅测试专用接收不计入生产清单 | 发现第二个生产接收窗口，或发送方/接收方无法完整枚举 → 停止，不进入 A1（未触发） |
| A1 | 退休 Redux StoreSync（已实施并验证，`ad1bf6abea`） | 已消除：Renderer `StoreSyncService` 中间件广播与白名单、Main `StoreSyncService` 转发、preload/shared 中仅服务于 Redux 同步的通道（本地 joint 同 dispatch 原子安装取代二次跟发+广播） | 本地原子性与失效语义不变；Main `ReduxService` 保留；非 Redux 同步的独立窗口通信保留 | A0 未证唯一生产接收窗口；或退休后出现本地失效丢失、跨窗状态不一致的可复现证据；或生产接收方依赖白名单广播的 action 类型 → 停止，不以新的轮询/重同步机制替代（组合最终验证未触发） |
| A2 | 收敛 pluginEngine 重复生命周期（已实施并验证，`f962f9c778`） | 已消除：三路径重复的请求生命周期编排收敛为单一 `executeRequestLifecycle`（公共生命周期三变一），仅经执行 body closure 与递归重入 closure 表达路径差异 | 三路径差异保留：图像路径不应用 middlewares 的既有差异；流式路径的字符串模型解析后 `context.model` 更新与流式句柄直传 `transformResult`、`onRequestEnd` 时机（流式为流开始响应时触发）；插件顺序与上下文配置不变 | 收敛须抹平任一路径的语义差异；或插件顺序、模型解析、上下文配置出现可观察差异；或相关测试变红且无法归因 → 停止（组合最终验证未触发） |
| A3 | Main retry attempt 权威有效性（已实施并验证，`46f8797874`） | 基线结论保留（见 §3）：六入口转发 `resendAttemptId` 但基线 Main 未做权威判定；实施后旧执行迟写不再取得写入资格 | Main 成功接受同一回复最新执行后，旧执行失去写入与显示资格、尽力取消、不报错；不改变普通编辑/翻译与其他消息并行；失败的新重试不作取代；已 ack 行不撤销；权威状态为连接 TEMP 表，非永久迁移 | 实施越出下述策略边界或出现旧执行仍可写入/显示的可复现证据 → 停止并重开（组合最终验证未触发） |
| A4 | 配置归属核实；四项原生配置首批收敛至 Main（首批完成） | 配置模块反向 import 假说已由代码证伪（见 §3）；四项 `tray`/`trayOnClose`/`launchToTray`/`disableHardwareAcceleration` 已改为 Main-owned：Renderer 副本移除，单键更新经校验与联动规则落 Main，原生行为只读 Main 键 | 本机 Main 既有键优先；旧备份/旧持久化中的四项 Redux 副本仅忽略/移除；默认值、原生生效时机、OS 登录项、L3 格式与其他偏好不变 | 四项之外的后续项未完成，不得宣称全部收敛；任一后续项须改变加载时机/默认值语义或形成新循环依赖 → 停止 |
| A5 | 知识库文件资源恢复 | 候选：与既有恢复机制重复的恢复扫描/手写恢复逻辑（以核实清单为准） | 文件与索引一致性；不删除用户文件；恢复失败 fail-closed，不静默跳过 | 恢复路径须删除或重建用户文件，或权威数据源不明确 → 停止 |
| A6 | 知识库文件资源所有权 | 候选：多头所有权（多处可删除/清理同一文件资源）中多余的一方 | 单一所有者；删除须核对引用；所有权转移不得伴随未核实的机制替换 | 所有权收敛须数据迁移，或与 A5 恢复语义冲突 → 停止，先定所有权再谈恢复 |
| A7 | 提交与投影交接（仅候选） | 暂不主张可消除任何职责；仅登记为候选观察项 | Main ack、publication 与投影完备性 ADR 边界不变 | 观察结论若要求改动 ADR 语义 → 立即停止，不立项 |

## 3. 逐项说明

### A0 前置核实：唯一生产接收窗口

核实对象：Redux StoreSync 广播（`src/renderer/src/services/StoreSyncService.ts` 中间件 + 白名单、`src/main/services/StoreSyncService.ts` 转发、preload `storeSync` 通道）在生产构建中的全部接收窗口与全部发送方（白名单 action 的生产发送点）。产出清单后才允许进入 A1 的决定。

**结论（已回填）**：核实未发现第二个生产接收窗口，跨窗 action 同步链无生产接收方依赖（闲置链）；A0 停止条件未触发，允许进入 A1。该核实结论已由 `ad1bf6abea` 的实现与记录（`docs/work/chat-lightweight-design.md` §79）承载：catalog 安装收敛为本地 joint 同 dispatch 原子安装，不再二次跟发与跨窗广播。

### A1 退休 Redux StoreSync

候选消除范围以 A0 清单为限。明确保留：本地 store 更新的原子性与既有失效语义（驻留失效、删除失效等本地路径，不随跨窗同步退休）；Main `ReduxService` 及其非 StoreSync 的生产用途；独立窗口之间非 Redux 同步的专用通信通道。任何“退休后用新机制补齐同步”的替代设计不在本条目内，需另行决策。

**结论（已实施并验证）**：`ad1bf6abea`（`refactor(store): retire unused cross-window action sync`）已删除跨窗口 action 同步生产链（Main 服务、preload 对象、shared 通道、renderer 服务/中间件），并已普通签署 merge（`4c04adc7b7`）入本组合分支；组合最终验证（代码 `dd7bed5eb8`，§4）通过，停止条件未触发。

### A2 收敛 pluginEngine 重复生命周期

实现位置：`packages/aiCore/src/core/runtime/pluginEngine.ts` 与 `executor.ts` 的三条执行路径。收敛对象仅限三路重复的生命周期编排（插件装配、模型解析插件、上下文配置插件的重复注册与执行前后钩子）；三条路径的差异（流式增量与中止、文本一次返回、图像参数与产出）是保护对象，不在收敛范围内。

**结论（已实施并验证）**：`f962f9c778`（`refactor(ai-core): share plugin request lifecycle`）已将三路径公共生命周期收敛为单一 `executeRequestLifecycle`，每条路径仅经执行 body closure 与递归重入 closure 表达自身差异，公共入口三变一。保留的路径差异：图像路径不应用 middlewares（原有差异，明确保留）；流式路径字符串模型解析成功后更新 `context.model`、流式句柄不 await 直传 `transformResult`、`onRequestEnd` 在流开始响应时触发的既有时机。该提交已普通签署 merge（`44b0f15945`，测试跟进 `d8c7cf9493` 经 `8cf31ad25f` 合入）入本组合分支；组合最终验证（§4，含 aiCore lane）通过，停止条件未触发。

### A3 核实 Main retry attempt 权威有效性边界

核实问题：Main 侧对同消息 retry/resend 的迟写是否存在权威 attempt 有效性判定，该判定位于哪一层、由何种标识（attempt id / 代际）表达、Renderer 侧是否存在仅重复本地判定的部分。核实阶段只定边界不改 fence；边界与策略定案后实施见下两段。

**基线证据（已核实，非待实施）**：转发 `resendAttemptId` 至 Main 的六个 ChatDb 写入口——`AppendMessage`、`UpdateMessage`、`UpdateMessageAndBlocks`、`UpdateBlocks`、`UpdateSingleBlock`、`BulkAddBlocks`（`src/main/services/chatDb/ipc.ts` 转发，`ChatDbAggregateService` 对应方法签名接收该标识）——在基线可实际复现同一消息旧执行迟写触达持久层；核对三个聚合方法（`appendMessage` / `updateMessage` / `updateMessageAndBlocks`）`options.resendAttemptId` 仅出现在签名，方法体未读取该标识做任何有效性判定，shared 合同层 `validateResendAttemptId` 仅作形状校验。即基线 Main 未 fail-closed 强制 attempt 有效性，先前文档中“Main fail-closed（resendAttempt）已落地”的表述属错误假设（时间边界修正见 `chat-lightweight-design.md` §80）。

**实施结论（已实施并验证）**：`46f8797874`（`fix(chat): make latest accepted retry authoritative`，经 `a98f6315ee` 合入）已落地上述策略：Main 在接受执行时登记 attempt 权威（`registerResendAttempt`，单调 revision），`assertResendAttemptCurrent` 在六入口写入前校验当前性；Main 成功接受同一回复的最新执行后，旧执行失去写入与显示资格、尽力取消、不报错；不改变普通编辑/翻译、其他消息并行；失败的新重试不作取代。权威状态存于连接级 TEMP 表（`temp_chat_resend_attempt_authority` 等，随连接消失），非永久迁移、无 schema 变更。Renderer 经执行镜像联动显示资格；组合最终验证含 `s64-semantic-resend` 真实连续重试的 DOM/Redux/SQLite 核对（§4）。

### A4 配置归属核实：四项原生配置（首批完成）

**“仅 import”假说纠正（以代码为准）**：`src/main/services/ConfigManager.ts:17-26,28-47` 只导入 shared 常量/语言归一化与原生配置类型、`@types`、electron、`electron-store` 与 `uuid`；`ConfigKeys` 枚举在 `:28-47`，无 `ReduxService` import，配置模块本身不反向依赖服务层。实际方向为服务→配置（`WindowService`/`TrayService`/`ThemeService`/`ipc`/`main/index.ts` 等导入 `configManager`）。真实反向依赖在另一侧：Main 经 `ReduxService` 回读 Renderer Redux——API Server 配置读 `state.settings`（`src/main/apiServer/config.ts:19-34`，缺 `apiKey` 时还反向 dispatch 回写）、提供商列表读 `state.llm.providers`（`src/main/apiServer/utils/index.ts:25`、`src/main/apiServer/routes/knowledge/handlers.ts:133`）、知识库读 `state.knowledge.bases`（同文件 `:44` 等）。仅按 import 边判定归属会误判，故归属以逐项源码为准（见下）。

**API 与联动（当前源码）**：共享线类型在 `packages/shared/config/nativeConfig.ts:14-37`（`NativeConfig` 全量快照、`NativeConfigKey`、`nativeConfigKeys`、`NativeConfigUpdate` 单键请求，JSON-only）；通道仅 `NativeConfig_Get/Update`（`IpcChannel.ts:70-71`，旧四通道 `App_SetLaunchToTray/App_SetTray/App_SetTrayOnClose/App_SetDisableHardwareAcceleration` 已移除），Main 处理器（`src/main/ipc.ts:213-218`）与 preload `window.api.nativeConfig.get/update`（`src/preload/index.ts:386-390`）均返回 Main 确认的完整快照。`ConfigManager.getNativeConfig()`（`:195-202`）只读不写：经既有 getter（`getLaunchToTray :99-101`、`getTray :103-105`、`getTrayOnClose :107-109`、`getDisableHardwareAcceleration :186-188`，缺省均 `false`）组装，存量组合原样返回。`updateNativeConfig()`（`:212-236`）先经 `parseNativeConfigUpdate`（`:56-72`）校验（拒非对象/数组、缺失或额外字段、未知键、非 boolean，不过持久化不触碰），再应用联动规则：启用子项 `trayOnClose`/`launchToTray` → `tray=true`；关闭 `tray` → 两子项清零；仅对实际变化键做一次批量 `store.set(partial)`，成功且 `tray` 实际变化时才通知托盘订阅者，持久化错误原样向上抛且不通知；返回重读的持久化快照。通用 `set()`（`:270-275`）对原生键（含 `key.` 前缀）抛错，禁止绕过该边界。四项 Renderer 副本已从 `SettingsState`/初值/reducer 移除（`src/renderer/src/store/settings.ts` 对应字段已删）；`useSettings` 只保留 `setLaunch(launchOnBoot)`（`:48-51`），不再写四项——先前四键经 `useSettings` 双写仅为已移除的历史形态，本文不再作现在时描述。设置页改由页面局部投影 `useNativeConfig`（`src/renderer/src/pages/settings/useNativeConfig.ts:20-92`）读取：Main `get()` 成功前 `config` 为 `null`（控件禁用、重试入口），写入串行化且仅从确认快照发出，界面只被 Main 返回确认快照替换，联动由 Main 决定不于 Renderer 复算；`disableHardwareAcceleration` 仅在确认写入成功后触发重启确认路径（`GeneralSettings.tsx` 中 `updateNativeConfigValue`/`renderNativeConfigSwitch`）。

**兼容（旧备份/旧持久化）**：本机 Main 既有键优先。redux-persist 升至 version 235（`src/renderer/src/store/index.ts:562-563`）：迁移 `'235'`（`src/renderer/src/store/migrate.ts:5008-5028`）删除 `settings` 中四项旧副本、绝不发送给 Main、其余设置不动，幂等且容忍缺失容器；`settingsPersistTransform`（`settings.ts:310-338`，白名单 `settings`， persist 与 rehydrate 双向剥离，`index.ts:69,563` 接线）兜底绕过迁移的同版本/未来 payload。代码事实：L3 直备份只复制 IndexedDB、Local Storage 与 Data（`BackupManager.ts:888`），启动恢复只替换 `*.restore` 对应目录（`:559-561,648,655`），不触 electron-store——旧备份即使带回旧 Redux payload，四项也会被迁移/transform 剥离，本机 Main 键不被覆盖；新机无原生键时按缺省 `false` 生效。不变项：缺省值、原生生效时机（`disableHardwareAcceleration` 在 `main/index.ts:64-66` 于 app 就绪前读取、仅下次启动生效，故确认弹窗仍提示重启；`launchToTray` 在 `:152-155` 读取；`tray`/`trayOnClose` 运行时读取）、OS 登录项、L3 格式、其他偏好。

**范围与限制（保留）**：本批仅四项（首批完成）；四项以外的后续项未完成、不宣称收敛，后续清单仅登记已知归属。【验证记录简记】`CI=1 pnpm test` exit 0（14214 pass、72 skipped）、`pnpm build` exit 0；`pnpm test:e2e tests/e2e/specs/settings/{tray-settings-local-wins,removed-capabilities}.spec.ts` 五项通过（含 v234 冲突同 profile 重启场景）。未覆盖边界：非真实 L3 全流程恢复、OS 登录项与硬件加速 relaunch 未实测；单测覆盖更新成功/失败路径。评审结论：本项只收拢 device-local 原生配置读写边界并移除 Renderer 镜像，未改变投影完备性、上下文窗口、分支、模型元数据与应用身份等 ADR 的持久语义——普通聊天仍以 Main SQLite 为权威、Redux 仍是投影/配置面、提供商仍是 user-defined connections（本批未迁移 `llm`），与既有 ADR 无冲突。

**A4 后续配置归属清单（简明，以代码为准，本批不处理）**：

| 项 | 当前归属（代码事实） | 后续要点 |
|---|---|---|
| 语言 `language` | 双写双读：Renderer `settings.language`（初值 `navigator.language`，`settings.ts:348`）与 Main `ConfigKeys.Language`（缺省 `app.getLocale()`，`ConfigManager.ts:82-89`）；Main 侧 locales/托盘/菜单/更新器读原生副本，Renderer 设置页双写（`GeneralSettings.tsx:117-123`） | 待决定权威副本与备份恢复行为，不在本批 |
| 主题 `theme` | 双写双读：Renderer `settings.theme`（缺省 `system`，`settings.ts:358`）与 Main `ConfigKeys.Theme`（缺省 `system`，`ConfigManager.ts:91-97`）；`ThemeService` 读原生副本，`ThemeProvider` 经 `window.api.setTheme` 同步 | 同上，待后续核实 |
| 其余原生配置 | `ConfigKeys` 其余键（`ZoomFactor`/`shortcuts`/`autoUpdate`/`testPlan`/`testChannel`/`enableDataCollection`/`useSystemTitleBar`/`proxy`/`enableDeveloperMode`/`clientId`/`gitBashPath` 等，`ConfigManager.ts:28-47`）以 Main electron-store 为原生读写点；其中 `autoUpdate`/`testPlan`/`testChannel`/`useSystemTitleBar`/`enableDeveloperMode` 在 Renderer `settings` 亦有副本并经 `useSettings.ts` 镜像双写（非四项，仍为现行形态，见各 setter 行号） | 逐项区分原生键与镜像副本，不预设接口 |
| `launchOnBoot` | 无 `ConfigKeys`：唯一持久副本在 Renderer `settings.launchOnBoot`（`useSettings.ts:48-51` 只写该键），Main 仅经 IPC 调 `AppService` 写 OS 登录项（`app.setLoginItemSettings`，Linux 为 autostart 文件，`AppService.ts:25-29`） | 备份恢复不重放该调用；恢复语义待单独决策 |
| API Server / 提供商 / 知识库 | Renderer Redux 为存量源：`settings.apiServer`、`llm.providers`、`knowledge.bases`，Main 经 `ReduxService.select` 读取（见上段行号） | 属下方反向依赖，本批不迁移 |
| `ReduxService` 反向依赖 | `ApiServerService.ts:14,41` 与 `apiServer/` 多处导入 `reduxService` 回读/回写 Renderer 状态；`ConfigManager` 不在该链上 | 方向与归属待后续核实，不在本批消除 |

### A5 知识库文件资源恢复

核实对象：知识库服务（`src/main/services/KnowledgeService.ts` 及 API server knowledge 路由）的文件资源在进程重启、失败中断后的恢复路径与权威数据源。可消除的仅限与既有恢复机制重复的逻辑；恢复不得以删除用户文件为路径。

### A6 知识库文件资源所有权

核实对象：知识库文件资源的创建、引用、删除、清理责任分布。可消除的仅限多头所有权中的多余方；收敛目标为单一所有者，删除语义须能核对引用。所有权未定时不进入 A5 的恢复收敛。

### A7 提交与投影交接（仅候选）

本条目仅登记：提交（Main ack / publication）与投影交接环节是否存在可收敛的重复职责，须由后续实际观测决定。本文不为其主张任何可消除职责，不预设方法与结论；一旦观察触及 ADR 语义边界即停止。

## 4. 证据与回填纪律

- 每项先核实再决定；未回填核实结果的条目按待验证处理，不改写目标为结果。
- 核实证据沿用仓库既有边界：不记录内容级数据（消息内容、prompt、密钥、路径、原始请求对象）；诊断经 `loggerService`。
- 任一项的停止条件触发时，在该项记录触发证据与停留状态，不以其他条目进展掩盖，不自动重开。
- **组合最终验证记录（A0–A3，代码 `dd7bed5eb8`，Node v24.11.1 / pnpm 10.27.0）**：`pnpm build` 与 `pnpm typecheck:e2e` exit 0；`CI=1 pnpm test` exit 0（14171 passed、72 skipped，7 lanes）；`pnpm test:e2e` 两次运行均完整 exit 0，共 18 项——13 项（`streaming-responsiveness`、`topic-activation-interactive`、`topic-deletion-invalidation`、`topic-auto-naming`）+ 5 项（`ordinary-chat`、`s64-semantic-resend`），含同一助手真实连续重试的 DOM/Redux/SQLite 核对（生产构建、隔离 profile、mock 提供方）。结论只认完整退出码，不以闪退中断记录作通过依据。`s64` 自动命名资格为测试种子调整（`dd7bed5eb8`），未放宽计数断言。

## 5. 不做事项与开放问题

- 不做：在无新证据时扩大已实施条目（A0–A3）的范围、合并三条 plugin 路径的语义差异、改变配置加载时机、迁移知识库文件所有权或恢复路径。
- 开放：A5–A7 仍为候选，须逐项核实后再决定是否立项；A4 首批四项已完成，后续清单项未处理、不宣称全部完成，其余配置归属按 §3 清单逐项核实；A5/A6 顺序以所有权核实结果为准。
