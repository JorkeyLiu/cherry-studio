# Chat 投影失效契约设计调查（Draft / 提案）

> **状态：Draft / 设计调查提案，不是已批准 ADR。**
> 调查基线：完整 HEAD `4dcdc7459d28cf1c3ac1afcb70190189f538b727`。
> 当前实施状态：Main/shared 生产者与 envelope 契约已闭合；renderer 消费者仍在迁移，
> 因此独立 reference-push 与 deletion broadcast 暂保留。本文不声称性能根因，也不以性能采样作为验收依据。
> 阅读顺序建议：先读第 2 节证据纠错，再读第 8 节当前契约矩阵与桥接删除条件。

## 0. 背景：为什么写这份调查

Chat 页存在三类长期隐患：同样的派生规则在两处各写一遍（改一处漏一处）；
content 变化与 route 结构变化共用一套刷新信号（误刷或漏刷）；
刷新依赖隐含通知（某个副作用“顺带”触发了重读，而不是显式契约）。
本调查只负责把“已证实的问题、证据边界、收敛方向”写清楚，不输出可直接合入的代码，
不替实现阶段做最终 API 抉择（effect 粒度与通道见第 7 节未决事项）。

## 1. 目标与非目标

**目标**：

- 减少重复规则（同一派生语义只定义一次）；
- 消除跨语义失效（content 变化被当作 route 结构变化，或反之）；
- 消除隐含通知依赖（刷新走显式 mutation→effect→consumer 契约，而非副作用顺带触发）。

**非目标**（本次不碰，不做任何设计或修改）：

- `ModelAvatar` memo 优化；
- SendSession / 全局状态机；
- 通用 `RouteProjection` / 全局缓存；
- 401 处理逻辑；
- 排序产品语义（ordering 的产品含义尚未决定，见第 7 节）。

## 2. 证据纠错（必读：先纠偏，再谈设计）

> ⚠️ **以下既往采样结论全部作废，不可作为设计依据，更不可归因到任何修复。**

### 2.1 作废结论清单

- **采样 `drain` 的 `t_wall` 不能当组件运行时刻**：`drain` 探针计的是“排空等待墙钟”，
  不是组件 render / commit 耗时。用它比较“旧 vs 新”属于时钟语义错误，
  由此得出的快慢判断一律无效。
- **撤回“269 窗口”结论**：该窗口是采样器自身调度产物，不是用户可感知的渲染窗口，
  不能用来论证“渲染变快/变慢”。
- **撤回“请求 / 401 偏移”结论**：偏移来自采样起点与网络事件对齐方式不同，
  不是渲染机制差异，更不能指向某个修复。
- **撤回“6→2 轮”与一切 React commit 因果**：轮数是探针触发阈值的人为计数；
  两次新样本的 page `t_perf` 存在多组件入口簇（不是单一 React commit 路径），
  无法建立因果链；n=1 下任何百分比归因都是噪声。

### 2.2 可保留的原始读数（仅记录，不归因）

同探针全样本：旧 305 vs 新 258/261（新总 287/289 减新增 Inputbar 29/28），
MA 87→41/51，Outline 28→5/5。
**采样机制不同且 n=1，不可归因修复**；两次新样本 page `t_perf` 存在多组件入口簇，
  不是 React commit。记录这些数字只是为了避免后人误引，不是证据。

### 2.3 清理状态

所有采样器已清理，仓库运行代码未改变。性能结果独立于机制正确性——
第 5 节的验收不依赖任何耗时数字，只依赖契约覆盖与行为断言。

## 3. 已证实的设计问题及锚点

> 以下行号均在基线 HEAD 下只读核实；链接为相对 markdown 链接。

### A. `topicActivity` 被当作 content 刷新的替身

- [store/index.ts](../../src/renderer/src/store/index.ts)（约 280–288 行）：
  `assistants/updateTopic` 的 metadata 写入带显式 bump，但 topicId 集合不变、diff 为空——
  bump 语义是“metadata 变了”，不是“content 变了”。activity 从来不是 content revision。
- 直接调用者全为 rename / pin / auto-name 路径（Chat 约 241 行、Topics 约 202/323 行、
  `useTopic` 约 220 行），没有一条是 content revision。
- 下游却有人把它当 content 信号消费：导航
  [ConversationNavigation](../../src/renderer/src/pages/home/Messages/ConversationNavigation.tsx)
  （约 294 / 311–327 行）、[useRouteScopedSegments](../../src/renderer/src/hooks/useRouteScopedSegments.ts)
  （约 454–461 行）因 activity 变化重读——metadata 写入触发了内容重读，这就是跨语义失效。
- `MESSAGE_COMPLETE` 是**单 assistant 的 terminal post-persist、first-terminal-wins**
  （见 baseCallbacks 约 440/747/798 行），不是 queue completion。
  把它当“整轮完成、可全量刷新”的触发器是语义错配：多 assistant 场景下首个 terminal
  就会提前触发全量动作，而真正的 queue 完成语义无人表达。

### B. authority effect 覆盖面很窄，不能直接移除旧触发

- 仅 Main 侧 [ChatDbAggregateService](../../src/main/services/chatDb/ChatDbAggregateService.ts)
  的 `append`（约 7470 行）、`updateMessageAndBlocks`（约 8181 行）发出 authority effect，
  对应 `AppendMessageResponse` / `UpdateMessageAndBlocksResponse` 类型。
- renderer 侧 authorityInvalidation（约 39–54 行）消费后 bump closure；
  **其他 mutation 靠 `updatedAt` / middleware / reference / catalog 路径**，
  `routeSegments` 没有 closure 订阅——effect 与非 effect 两套刷新路径并存。
- 因此旧触发（activity / MESSAGE_COMPLETE 桥接）今天仍是部分消费者的唯一刷新来源——
  coverage 补齐前删除它们会直接丢刷新。**不要先砍触发**（见第 5 节顺序）。
- 另：`setTurnFolds` 在 datasource（约 854 行）实际是 touch 语义；
  nav 注释（约 174–176 行）已过期，不要按注释字面理解。
  且**不要把所有 block 内容变化等同 route 结构变化**（content delta ≠ structure delta）：
  block 文本更新通常不改变 route  membership / 顺序，按结构失效处理就是误刷。

### C. `useTopicSegments` 全量选择导致跨 topic 误失效

- [useTopicSegments](../../src/renderer/src/hooks/useTopicSegments.ts)（约 32–44 行）
  做 whole-map selection；[topicSegment.ts](../../src/renderer/src/store/topicSegment.ts)
  `addSegment(B)`（约 43–57 行，`resortTopic` 重建数组）导致 A 的数组引用重建；
  Messages 的 renderPlan 依赖该引用，于是 B 写入触发 A 重算——典型的隐含通知依赖。
- root reducer 的 identical-replace no-op 守卫**已经存在**，
  它只能挡“完全没变”的写入，挡不住“别家变化换了我家引用”。
  不能把 no-op 守卫当新方案；正确修法是 per-topic structural sharing（见第 4 节第 4 条）：
  A 不随 B 变化换引用，A 真实变化必须换。

### D. branch 纯派生规则两处等价重复

- depth 64 / cycle / missing-parent / reverse 规则在
  [topicBranch](../../src/renderer/src/store/topicBranch.ts)（约 329–346 行）与
  [useBranchTree](../../src/renderer/src/pages/home/Messages/useBranchTree.ts)
  （约 64–80 行）等价重复；children grouping / comparator 也重复。
- 但 selected / displayed route、clipboard 能力边界不同——收敛目标是**统一纯规则**
  （hook / selectors 共享，实现不依赖 React），**不共享全部投影/缓存**，
  不新增第二个 branch cache / 权威。统一的是规则函数，不是数据层。

### E. viewport：已有 Commands 边界，只收尾不扩张

- rows 已迁移到 Commands；TopicContent 仍全量但仅 `requestTopRoute`（约 72/183 行）——
  这是当前已确认的消费边界，本次只收尾到 Commands，不再扩张。
- Messages 确实读 phase / connection，不能简单全部改 commands；
  controller 仅 getters、无 subscribe——**不预先承诺新的 selector 订阅层**，
  观察机制的进一步调整需独立证据（另起调查，不在本提案内消化）。

## 4. 核心建议（技术方向，尚待实施）

1. **先闭合 mutation-effect→consumer coverage，再删代用触发**。
   沿用现有 Main authority affected-topic 集合（含 transitive reference targets；
   它是 conservative superset，不是 revision）。**不新增 contentVersion / SendSession**。
   对缺口按消费者实际能力需求规划 effect 扩展；保留 trusted streaming mirror /
   read-only hydration 豁免——没有必要让每个结构 consumer 响应每个 block delta。
2. **分类表**（实施时先写，见第 5 节）：行 = append / terminal aggregate update /
   plain message update / block-only / segment catalog+membership / select+reorder /
   fold / delete / branch / reference / topic metadata；每行列所需消费者
   （closure / nav / route structure / order）及当前来源、覆盖 known / unknown。
   **ordering 只记“决策未知”，不能断言“未 note 必错”**。
3. **coverage 齐备后逐消费者迁移**，从 topic activity / MESSAGE_COMPLETE 脱钩；
   未覆盖前保留桥接并明确删除条件，无隐藏长期 dual-write。
   配套不变量：失败不发布、malformed effect 保守失效、reference-target 扩展、
   route / generation 防 stale、accepted 投影重验保留。
4. **per-topic selector structural sharing**：A 不随 B 变化换引用；A 真实变化必须换。
   不改变 catalog、accepted、retained、viewport、outline 的能力界限——
   修的是引用稳定性，不是能力归属。
5. **单一 branch 纯派生规则**：hook / selectors 共享，实现不依赖 React；
   不新增第二 branch cache / 权威。
6. **viewport 只完成现有 Commands 消费边界**，观察机制进一步调整需独立证据。

## 5. 迁移顺序与验收

**顺序**：先写 mutation×consumer 回归矩阵补 coverage → 再消费迁移与删除伪触发；
独立规则收敛（D）与 topic selector（C）可并行实施。**不要先砍触发**。

**测试必须保护**（每条都是回归断言，不是性能断言）：

- pure metadata（rename / pin）不触发内容读取；
- 受影响 topic / reference target 刷新；
- 失败零信号（mutation 失败不发布任何 effect）；
- read hydration / stream mirror 不误失效；
- same-topic true changes invalidate / other-topic stable / no-op stable；
- branch depth / cycle / missing-parent / order 一致；
- Commands-only 不随 version 重 render。
- 401 / cancel / route switch 等运行证据需**同一页时钟、保留 Network timestamp**。

## 6. 完备性链接（只引用，不修改治理决定）

- [projection-completeness-authority](../adr/projection-completeness-authority.md)：
  Main 唯一持久权威，loaded ≠ whole。
- [topic-branches](../adr/topic-branches.md)：稳定 ID、mutable fail-closed。
- [chat-viewport-position](../adr/chat-viewport-position.md)：viewport 不同状态保留。
- [context-window](../adr/context-window.md)：sync 只稳定持久检查点。
- 本提案不改变上述任一治理决定；实现时若发现冲突，停下并回 Nexus 裁决，
  不在实现侧自行 reinterpret。

## 7. 未决事项与下一步

- plain reorder 的 route 结构覆盖需核查（分类表里先标 unknown）；
  ordering delete / select / reorder 产品语义尚未决定，实现前需产品裁决。
- effect 扩展粒度 / 通道要到实现设计再定；现有数据不证明耗时因果，
  不得用性能数字驱动契约取舍。
- **下一步无需再采 n 轮**——缺的是设计 coverage，不是采样轮数；
  先补矩阵，再谈触发删除。

## 8. 当前 Main/shared 生产契约（实施记录）

### 8.1 Envelope 与豁免边界

- 成功 mutation 的投影信号只放在 envelope `effects`；`value.contextInvalidation` 已从
  append/update legacy ACK 移除，不在生产或测试中永久双携。
- effect set 只有 `scope: 'topics'` 与非空、去重、排序后的 `topicIds`，没有 revision。
  source topic 回显在 value 中时，shared validator 要求它出现在每个 set 中。
- `contentMirror?: boolean` 是请求显式选项；只有严格 `true` 可豁免。豁免规则只有一个
  来源 `packages/shared/chatDb/contentMirror.ts`：正值允许表 block type（`main_text` /
  `thinking`）、closed key set（`content`/`status`/`thinking_millsec`/`citationReferences`）、
  非 terminal status、无 `type` 变更。renderer 只有知道 block type 的 BlockManager
  增量调用点可以选举；streamDiag / 负载形状一律不推断。tool/citation/image/file 的
  参数或附件增量、terminal、结构 key 全部走普通写（持久化并 stamp effects）。
  shared 对 update-single-block 的 mirror patch 执行上述 request gate；Main 在写事务内
  再对 update-blocks / update-single-block 的 pre/post row 校验：已存在、不 reparent、
  不重排、不重建、type 不变且命中同一正值允许表、pre/post 均非 terminal，且除允许的
  streaming 字段外所有 scalar/overflow 字段不变。失败抛错并回滚，success envelope
  不含 effects。`false` 与省略都走普通 stamping。
- intermediate stream frame 不产生 structure；普通 block 内容写始终产生 closure，
  仅 file/image preview 相关写追加 navigation。block add/delete 不修改 segment membership。
- `captureAffectedTopicIds` 在事务前读取 source 的 live transitive reference closure；
  读取失败转成 mutation failure，零写入、零 effects。唯一新增 reference 关系的
  `createReferencedTopic` 将新 target 作为 extra 加入 pre-commit union。mirror 写不携带
  effects，因此显式跳过这次 pre-tx union（不因 reference 读失败而失败）；in-tx mirror
  gate 仍必须执行，非法请求零写入。普通写保持上述 fail-closed 语义。
  source 删除后 relation 仍保留（`source_topic_id` 不是 FK），因此 hard-delete 后
  IPC 仍可解析并通知既有 target。
- 所有 covered channel 由 shared result validator 强制 required/allowed sets；
  request-dependent optional-sets 的普通/豁免子路径由 Main focused tests 固定。

### 8.2 Mutation×consumer matrix（40 个 effectful channel）

`C` = closure，`N` = navigation，`S` = structure；`required` 表示成功必须有 effects，
`optional-sets` 仅允许下表注明的精确豁免子路径省略 effects。

| Channel | C | N | S | Mode / 事实 |
| --- | --- | --- | --- | --- |
| `chatdb:append-message` | ✓ | ✓ | ✓ | required；新增 message membership |
| `chatdb:update-message-and-blocks` | ✓ | ✓ | — | required；message patch 去除 branchId/sortOrder，block 增删不访问 segment catalog/membership |
| `chatdb:update-message` | ✓ | ✓ | — | optional-sets；usageCondition / empty-patch 无 effects |
| `chatdb:update-blocks` | ✓ | △ | — | optional-sets；mirror=true 且 Main gate 通过时无 effects；file/image 写有 N |
| `chatdb:update-single-block` | ✓ | △ | — | optional-sets；mirror=true 且 Main gate 通过或 missing-row no-op 无 effects |
| `chatdb:bulk-add-blocks` | ✓ | △ | — | optional-sets；空批次无 effects；attachment 批次有 N |
| `chatdb:delete-blocks` | ✓ | △ | — | optional-sets；全部 missing 无 effects；删除 attachment 有 N |
| `chatdb:select-answer-message` | ✓ | ✓ | — | required |
| `chatdb:select-useful-answer` | ✓ | ✓ | — | required |
| `chatdb:set-turn-folds` | ✓ | ✓ | — | required；fold 是 touch 语义，不是新 revision |
| `chatdb:delete-message` | ✓ | ✓ | ✓ | required |
| `chatdb:delete-messages` | ✓ | ✓ | ✓ | required |
| `chatdb:delete-messages-with-segments` | ✓ | ✓ | ✓ | required |
| `chatdb:delete-messages-with-dependents` | ✓ | ✓ | ✓ | required |
| `chatdb:reorder-messages` | ✓ | ✓ | ✓ | required；只失效投影，不改变 ordering 产品语义 |
| `chatdb:reorder-answer-group` | ✓ | ✓ | ✓ | required；只失效投影，不改变 ordering 产品语义 |
| `chatdb:upsert-segment` | — | — | ✓ | required；source-only，不扩展 foreign reference |
| `chatdb:update-segment-metadata` | — | — | ✓ | required；source-only |
| `chatdb:delete-segment` | — | — | ✓ | optional-sets；missing-row no-op 无 effects |
| `chatdb:replace-segment-membership` | — | — | ✓ | optional-sets；missing-row 失败零 effects，真实成功有 S |
| `chatdb:branch-messages-to-topic` | ✓ | ✓ | ✓ | required |
| `chatdb:create-branch` | — | — | ✓ | required |
| `chatdb:rename-branch` | — | — | ✓ | required |
| `chatdb:delete-branch` | ✓ | ✓ | ✓ | required |
| `chatdb:move-selected-turns-to-new-branch` | ✓ | ✓ | ✓ | required |
| `chatdb:replay-branch-operation` | ✓ | ✓ | ✓ | required |
| `chatdb:create-referenced-topic` | ✓ | ✓ | ✓ | required；source + 新 target + 既有 transitive targets |
| `chatdb:soft-delete-topic` | ✓ | ✓ | ✓ | required；source route 未删，source 项是保守 superset；target 的 live foreign prefix 变为 missing |
| `chatdb:restore-topic` | ✓ | ✓ | ✓ | required |
| `chatdb:insert-messages-after-anchor` | ✓ | ✓ | ✓ | required |
| `chatdb:insert-message-groups` | ✓ | ✓ | ✓ | required |
| `chatdb:clone-messages-to-topic` | ✓ | ✓ | ✓ | required |
| `chatdb:paste-messages-to-topic` | ✓ | ✓ | ✓ | required |
| `chatdb:reset-messages-for-resend` | ✓ | ✓ | — | required |
| `chatdb:resend-user-messages` | ✓ | ✓ | — | required |
| `chatdb:regenerate-assistant-message` | ✓ | ✓ | — | required |
| `chatdb:paste-clipboard-tree` | ✓ | ✓ | ✓ | required |
| `chatdb:replay-clipboard-tree` | ✓ | ✓ | ✓ | required |
| `chatdb:delete-clipboard-tree` | ✓ | ✓ | ✓ | required |
| `chatdb:import-topic-data` | ✓ | ✓ | ✓ | required |

`△` 表示条件 navigation：只有 file/image attachment/preview 状态参与的普通 block 写才追加。
上述矩阵不改变 sidebar ordering、catalog 或 accepted projection 的产品语义。

### 8.3 明确不 stamp 的写入与保留桥接

- `updateTopicMetadata` 只 patch topic 行（name/pinned/prompt/manual-name flag），
  不写 message/block/segment/reference，因此不发 C/N/S。现有独立 reference metadata push
  仅在实际存在 target 且字段读取受影响时保留；不能由标题推断 navigation snapshot 需重读。
- `hardDeleteTopic` / `purgeExpiredTopics` / `emptyTrashTopics` /
  `resetAssistantTopics` 保留 authoritative deletion broadcast；它们不发 envelope effects。
- `transferTopicOwnership` 只改 assistant 归属并返回 null；调用方按已知 topic 更新两侧
  assistant 列表，没有 chat route/content effect。`ensureTopic` 是空 topic bootstrap；
  fetch/search/list 等只读入口不 stamp。
- **reference-push 删除条件**：renderer 所有 history-reference / closure / navigation /
  structure 消费者已切换为 envelope effects，且现有 reference-target（含 transitive 与
  hard-delete source）用例证明无刷新缺口后，才删除 `REFERENCE_SOURCE_INVALIDATION_CHANNELS`
  与 `ChatDb_HistoryReferenceInvalidated` 发送路径。当前 renderer 未闭合，故本阶段保留。
- **deletion broadcast 删除条件**：renderer 的 topic 删除/trash/reset 列表与打开的 route
  全部改由显式 mutation result/effect 驱动，并有跨 window 回归证据后才可移除；当前保留。
