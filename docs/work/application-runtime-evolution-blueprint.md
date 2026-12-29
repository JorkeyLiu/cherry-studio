# 应用运行时演进蓝图（Application Runtime Evolution Blueprint）

> **状态**：活跃工作蓝图（`docs/work/`）。本文不是 ADR，不构成已实现、已验证或发布承诺。首个垂直切片（发送，§5）已本地实现，并完成范围受限的验证（§5.4、§7 S0 行）；S1 出队守卫（§6 S1 行、§7 S1 行）已实现，并完成最终构建、`ui:observe` 隔离观测与相关 E2E 的范围受限验证，确认前窗口仍未覆盖；S2 流式（§6 S2 行、§7 S2 行）已完成当前规模下的基线观测与一处覆盖层供应收敛，标记为初步收敛/继续开放，不按全局关闭处理；S3 取消（§6 S3 行、§7 S3 行）在流式中停止的普通执行路径上已完成当前结果观测与 loading 所有权收敛，标记为初步收敛/继续开放，不按全局关闭处理；S5 长已加载历史（§6 S5 行、§7 S5 行）首轮成立、非根治，标记为首轮成立/继续开放，不按全局关闭处理，后续焦点回到原始偶发发送长尾，按真实复现证据决定，不承诺下一轮或新增治理；整个演进计划未完成。不宣称全部质量门禁通过，不宣称性能提升；未回填实测结果（§7）的条目一律按待验证处理。
> **治理边界**：持久语义由 §2 链接的 ADR 唯一治理。本文与 ADR 冲突时以 ADR 为准，先修订本文或另行治理决策，不在实现中静默改义。
> **纪律**：不新增全局框架、不新增产品语义、不预设性能阈值或达标线；先观测、后决定隔离与优化范围。

## 1. 产品目标

应用运行时演进的产品目标，是让聊天主路径在长会话、多 topic 与后台执行下仍满足四点：

- **权威可见且不假冒**：用户确认发送后，只有 Main 已确认写入（ack）的消息才以“已发送”状态进入该路由的已加载投影；ack 前不得渲染预 ack 气泡冒充已发送。
- **草稿不丢失、不重复消费**：发送期间的新输入属于下一条组合，必须保留；失败时原草稿完整保留在输入区。
- **切换不串扰**：topic/路由切换、流式增长、取消与后台执行不得把写入、草稿清理或视口恢复错投到另一路由。
- **工作量有界**：发送与渲染的新增工作只触及已加载窗口/交集，不以全量 topic 扫描或全量投影重建为前提。

非目标：不另建第二套聊天权威或状态源；不改变 accepted、失败 fail-closed、上下文锚点、视口恢复与分支权限的既有语义；不在本蓝图内决定新进程模型或全局调度框架。

## 2. 治理依据（链接）

| 域 | 权威文档 | 本文的使用方式 |
|---|---|---|
| Main 权威与投影完备性 | [投影完备性与权威意图](../adr/projection-completeness-authority.md) | Main SQLite 是唯一聊天权威；Renderer Redux 消息状态只是已加载投影；窗口/完备性能力不可互换 |
| 上下文窗口 | [上下文窗口治理](../adr/context-window.md) | 稳定锚点语义、锚点建立与持久化边界由该 ADR 治理；本文不重定义 |
| 聊天视口定位 | [聊天视口定位](../adr/chat-viewport-position.md) | 路由稳定视口、恢复所有权、流式跟随/阅读语义由该 ADR 治理；本文只引用其判定 |
| 分支路由 | [Topic Branches](../adr/topic-branches.md) | 发送的 route pin 寻址与变更权限归属由该 ADR 治理 |
| 已实现现状 | [架构详表](../architecture/architecture.md) | 实现位置与现有机制的说明入口 |

## 3. 执行模型与所有权

| 层 | 所有者 | 职责 | 不拥有 |
|---|---|---|---|
| 持久聊天权威 | Main（SQLite，经共享 IPC 契约与 preload 暴露） | 消息/块写入、顺序、ack 回执、上下文闭包派生 | Renderer 的草稿与视口 |
| 跨进程契约 | `packages/shared` + preload + Main 处理器 | 类型化通道；两侧协同变更 | 任何一侧单方面改变语义 |
| 已加载投影 | Renderer Redux | 当前路由窗口的渲染投影；只应用已加载交集 | 完整 topic 权威 |
| 输入区 | Inputbar（Renderer） | 草稿文本/附件与 revision、在途发送守卫、发送快照（topic/路由/assistant/内容在首个 await 前同步捕获） | 权威写入结果 |
| 发送编排 | `messageThunk.sendMessage`（Renderer） | 显式 per-send 上下文与 route pin；用户 append → publication → assistant stub → 入队 admission 的串行编排 | 全局“当前发送”槽位、流式完成 |
| AI 任务 | topic 队列 + aiCore（按 pin 路由执行请求） | admission 后的请求执行与流式产出 | 草稿消费、守卫释放时机 |
| 视口 | Renderer 视口控制器 | 路由稳定视口与同路由在位交互连续性 | 聊天权威与上下文锚点 |

所有权原则：每条发送携带自己显式创建的上下文与路由快照，跨 topic 并发不共享、不覆盖；publication 的路由/代际货币性由编排层判定，迟到结果按 ADR 规则 fail-closed 或被投影过滤，不回写其他路由。

## 4. 有界计算、隔离决策与诊断边界

- **有界计算**：窗口读取、已加载交集、调用者本地一次性读取均按 §2 ADR 的能力边界执行；发送路径不得新增全量扫描依赖。具体数值上界沿用现有窗口与诊断机制，本文不另定数字达标线。
- **隔离只由证据决定**：是否需要更强的任务/队列/进程隔离，必须由 §6 场景的实际观测支持（出现可复现串扰或失界才进入决策），不预设全局框架，不因单次印象直接立项。
- **诊断隐私（沿用既有边界，不扩展）**：发送诊断只允许不透明关联 id、append 序号、阶段名、耗时、成功/失败、非敏感计数与布尔值；禁止记录消息内容、prompt、密钥、路径与原始请求对象。发射须有界（沿用现有每进程/每阶段上限机制），经 `loggerService` 转发。任何新观测点必须先满足此边界，否则不采集。
- **无虚构指标**：本文不宣称任何耗时、占比或提升幅度；§6 的方法只规定观测什么，不预设通过阈值。

## 5. 首个垂直切片：发送

### 5.1 六个阶段必须区分

| 阶段 | 定义 | 权威状态 |
|---|---|---|
| 输入接受 | Inputbar 同步捕获快照并取得在途守卫（本地动作，尚无任何权威写入） | 仅本地草稿 |
| Main ack | Main 确认用户行已写入并回执，编排层按稳定身份校验回执 | 用户行已权威落库 |
| Publication | ack 结果被发布进当前路由的已加载投影（可因路由切换而被过滤，此时行仍在权威侧） | 投影可见性，独立于落库 |
| 在视口帧机会 | publication 所在的路由正被展示、且存在可绘制该行的一帧；后台/已切走路由没有此机会 | 渲染机会，不是写入结果 |
| 草稿消费 | 用户行 milestone（有效 ack + publication 尝试后、锚点/stub 前）按 revision 未变更条件清空已发送文本/附件（失败准备的附件按既有规则留存） | 本地草稿状态变化 |
| Assistant admission | assistant stub 获 ack 并入 topic 队列；编排在此返回，不等待队列空闲或流完成 | AI 任务已受理 |

### 5.2 变更前耦合：初始观察（pre-change 静态观察，已由实现取代）

以下仅为变更前的静态代码阅读观察，不含任何计时或渲染测量，不得据此宣称耗时结论，也不得据此描述当前行为；现行行为见 §5.3（已对照当前源码核验）。

- （变更前）`Inputbar.tsx` 的 `sendMessage`：守卫在速率限制 await 之前取得，`finally` 中在 thunk 报告 admission 后释放；快照在首个 await 前同步捕获；`dispatch(_sendMessage(...))` 返回后才按 `handover.accepted` 与 revision 未变更条件清空草稿。即变更前草稿消费与 admission 返回点耦合。
- （变更前）`messageThunk.ts` 的 `sendMessage`：用户 append 的 ack 经稳定身份校验后 publication；随后才进行锚点建立（仅无锚点路由）、assistant stub append 与 `queue.add`，最后返回 `accepted`（成功路径）。assistant stub 未 ack 时返回 `accepted: true`——已接受的用户行不被撤销，该分支须原样保留。

### 5.3 已实现（本地）：草稿消费前移至用户行 milestone

- **通知点**：`messageThunk.sendMessage` 新增 operation-scoped 的 `onUserRowAccepted` 通知，在用户 append 的 Main ack 经稳定身份校验、且其 publication 已尝试之后同步触发一次，位于锚点建立、assistant stub 与队列 admission 之前（publication 被过期路由过滤时，已 ack 行仍属权威）。通知仅为 UI 通知，其异常由 thunk contained，不中断锚点/stub/队列业务，也不改变返回的 `accepted` 结果。
- **草稿消费**：Inputbar 在该通知中仅消费自快照后未变更的字段（文本与附件分别按既有 revision 规则判定；期间输入或附件变更保留为下一条组合，失败准备的附件按既有规则留存）。该通知是本次发送唯一的草稿清空点，handover 返回后不再清空。
- **守卫**：在途守卫仍由 `runSend` 持有至 admission（不跨越流式），消费不提前放行并发发送，背靠背发送串行语义不变。
- **同 topic 收起**：输入岛收起仍在 admission 时刻、且仅限发送 topic 未切换时执行；若草稿在 ack 前或 ack 后有编辑，则不收起，保留下一条组合。
- **不引入 preack 气泡、不引入新语义**：ack 前不以已发送样式渲染；ack 失败/无效时草稿完整保留、fail-closed；route pin、publication 货币性、stub 未 ack 不撤销用户行等既有语义不变。

### 5.4 范围受限验证与局限

已完成的验证（仅覆盖本切片，不外推）：

- 回归测试：`Inputbar.sendDraft`、`messageThunk.sendHandover`（含受控延迟用例）。
- 最终 fresh build 后以 Electron `ui:observe` 观测普通与延迟两种路径：用户气泡与视口相交的首个 rAF 时草稿已空、assistant 尚不存在，终态已持久化；输入在用户行投影前合成编辑（synthetic edit）时组合草稿保留，焦点与展开状态保持，且可信空格可正常插入。
- 既有 E2E `ordinary-chat`、`streaming-responsiveness` 共 4 项通过。
- 上游决策观测（非正式基准）：基线 `7c0d263b94` 修复前路由相关 4 失败、修复后路由 20 通过（修正此前与基线不一致的表述）；`e884a80863` pinned production build、`pnpm ui:observe` 可见独立窗 mock，页内 `keydown→Redux→目标用户DOM→首次 rAF 矩形与消息视口相交`（非屏显）6 例：短 8/10、长 100/104、大库存 2000 仅载 100、并发写后台 topic 载 102；分段约 24–50/25–35/2–6ms，总 56–81ms。隐藏窗 IO+rAF 额外等待不采信，并发派键前延迟不计真实输入/数据库；简单行 Node 纯函数见 window reconcile 随已加载量增长，但不证明普通会话原因；短样本 profiler 无稳定热点。据此暂不引入 worker、调度器或重写增量投影。

局限（不得外推）：上游时序不能称为提升、根因、正式基准或消除长尾；rAF 观测不是物理上屏时刻，也不等于 ack 时刻；无量化收益主张；不证明任何间歇性根因已消除；本切片的确定性隔离契约不需要扩展 E2E 资产；一次性观察脚本不作为持久回归资产引用。

## 6. 后续跨功能场景（逐个决策、主张、方法与停止条件）

每个场景必须先回答“待决定”问题；主张被证伪即停止该方向并在 §7 记录，不以更多场景掩盖失败。所有观测沿用 §4 诊断隐私与有界要求，不记录内容级数据。

| 场景 | 待决定 | 主张（待证伪） | 方法 | 停止条件 | 护栏 |
|---|---|---|---|---|---|
| S0 发送切片（已本地实现，范围受限验证） | 草稿消费点前移至用户 append 成功后的判定（§5.3/§5.4） | 前移后草稿不丢失、不重复消费；守卫与 admission 语义不变；失败保留草稿 | 回归测试（含受控延迟）+ fresh build 后 Electron `ui:observe`（普通与延迟）+ 既有 E2E `ordinary-chat`、`streaming-responsiveness` 共 4 项 | 出现丢失、重复消费、并发提前放行或失败草稿被清任一即重开，记录证伪 | 无 preack 气泡；不改变 `accepted` 语义；局限见 §5.4 |
| S1 topic 切换（出队守卫已本地实现，范围受限验证） | route pin 与草稿归属在切换中的判定；窗口读何时可证已过期、何时仍须保留 | 在途发送不写错路由；新 topic 草稿不受清理波及；迟到 publication 不串路由。出队守卫（已证实的结构性决策，范围受限）：同话题 FIFO 排队读在出队、发出 fetch 前判定——A1 在途、A2/A3 排队时仅 A1/A3 发出请求，A2 不发出而非响应后在发布时丢弃；跳过不计 staged/响应丢弃诊断；只以不可逆信号（每话题请求序号、删除代际、每次切换都推进的路由代际，bootstrap 另加常驻适用代际）跳过，不按可逆的 `currentTopicId`/当前路由粗暴取消（A→B→A 且无更新读仍可发出）；已发出的在途读不取消、响应后守卫不变；仅覆盖经该 FIFO 的三项窗口读路径（bootstrap 自身读、adopted restore 失败回退读、route 窗口读），并按真实产出该响应的请求做 kind-strict 校验，不覆盖直接导航等其他入口。不宣称提速或根治 | `messageThunk.dequeueGuard` 11 项回归（含 A1/A2/A3、ABA、删除代际、回退校验）通过；最终 `pnpm build` 后 `pnpm ui:observe` 隔离场景（真实快速点击、确认后助手慢流跨话题回访与草稿保护）两段均通过；`pnpm test:e2e` 的 `topic-activation-interactive` 与 `streaming-responsiveness` 共 3/3 通过（含 hover 修正后冷启动与驻留两路），均 exit 0（情景限用户消息已确认、助手已开始回复，不涵盖确认前窗口） | 任一错投、错清即停；回到 ADR 路由/投影规则定位。确认前窗口仍未验证，不外推至该窗口 | 快照在首个 await 前捕获；切换不改变 topic 身份；跳过不新增诊断计数口径 |
| S2 流式（初步收敛/继续开放，当前规模已观测） | 流式期间投影、执行覆盖与视口跟随的边界；是否需要改变既有调度/节拍/视口语义 | 保留既有 scheduler/cadence/viewport 语义不变。实现决策：唯一生产覆盖层供应者（`messageThunk` 的 `registerExecutionOverlay`）由完整 execution snapshot 改为 `{ blocks: getOrderedBlocks() }`——registry 的 capture 只消费 `blocks`，完整 snapshot 每次 capture 还深拷贝无人消费的 message/orderedIds，而其 blocks 本就是同一批冻结引用。真实 resend 回归在回退代码上为红（capture 时 1 次 snapshot）、在最终代码上为绿（0 次），且订阅者确实收到 delta 并捕获到更新后的 block 内容。不宣称提速量或根因 | 基线观测：同一 15,848 字符/265 chunk 的合成回答，分别以正常 90ms 与高频 20ms 两种速率流式送达；真实滚轮阅读 settle 后继续增长时中心锚点漂移为 0、增长期间锚点稳定（无被动视口劫持）；流式期间键入的草稿保留且原样发送；后台 topic 完成后内容精确、回切时正确渲染。既有 E2E `streaming-responsiveness` 已硬化：离开前等待已提交的非底部 route snapshot 与锚点稳定一致，回切后以稳定轮询等待锚点收敛而非一次性探针 | 视口被被动增长劫持或下一条草稿受损即停（当前规模未见）。原始一次性探针曾报 20,503px 漂移：变更后工作树与干净基线均以精确锚定恢复通过，判定为探针时序（读到了恢复进行中的中间几何），非视口漂移证据 | 以视口 ADR 判定，不以新持久化暂停模式表达；本轮为当前结果观测，非性能基准。残余缺口：不对用户间歇性回显卡顿作绝对根因声明；本阶段未跑完整 renderer 套件；无 paint 时间测量；未在全部条件下形式化覆盖跨 topic 流式中途路由切换。S2 据此标初步收敛/继续开放，不全局关闭 |
| S3 取消（初步收敛/继续开放，仅流式中停止的普通执行路径） | admission 前/后与流式中取消各自的状态归属 | 取消不撤销已 ack 用户行；普通执行的 topic loading 只由 queue-idle 收尾所有者在队列真正排空后释放，同步 stop 与执行 catch 不得提前清零；无悬空守卫/loading。实现决策：`finishTopicLoading` 在 `waitForTopicQueue` 返回后于 idle 边界复核队列 `size+pending`，非零则继续等待；`pauseMessages` 只中止 streaming askId、不再同步 dispatch `setTopicLoading false`；`fetchAndProcessAssistantResponseImpl` 的 catch 不再 dispatch `loading:false`（只经 `onError` 收尾）；per-execution abort 回调以具名引用注册，并在 finally 中（terminal join 后）由 `removeAbortController` 按身份注销，幂等且不误删同 askId 的第二个注册。不宣称提速或性能证明 | 基线真实 Electron（`9b72d90073`）：慢合成流停止后主块 `paused`、仅部分前缀、无后续增长（~2s）、同 topic 立即普通发送成功，独立的已停止消息 regenerate 亦成功；观察到消息行层级 assistant status 为 `success` 而主块为 `paused`。最终代码以真实同 topic 并发队列任务回归证明第一项 settle 不能在第二项仍运行时清 loading；完整 renderer 套件 3474 项通过（为该定向回归的超集）、fresh build、完整 `streaming-responsiveness` E2E 3/3、typecheck 与 lint 均通过（见 §7 S3 行）。本节为当前结果观测，非性能证明 | 已 ack 行被撤销或守卫/loading 悬空即停（当前观测未见）。残余开放项使 S3 不关闭：admission 前无取消（附件/限流/ack/stub 阶段与排队中的同组兄弟任务）；同消息 resend 的迟写未由 Main 强制（carrier 转发之外仍需独立的权威 attempt fence）；channel 路径未覆盖；消息行 status 语义须另行治理/契约决策；provider/tool 取消路径可能仍需覆盖 | 取消不改写 publication 货币性规则；不撤销已 ack 用户行（未观察到、亦未引入回滚）。本节为当前结果观测，不作性能证明 |
| S4 后台执行（初步收敛/继续开放，队列回收与后台回切覆盖已本地验证） | 非当前路由任务持续执行与回切恢复方式 | 后台 topic 继续执行；回切时以 Main 权威恢复投影，不以驻留投影冒充完整 topic。实现决策：per-topic 队列按实例身份回收、惰性创建，空闲后不再常驻；`finishTopicLoading` 的 idle 边界复核含 S3 收尾的非创建式同步复查，不因复查本身新建队列。真实并发队列回归证明回收不误删在途/排队任务。此队列回收仅为执行基础设施收敛，不宣称解决回显长尾或完成 Main 隔离 | 扩展已有 `streaming-responsiveness` E2E：B 激活时 A 仍生成、B 照常发送、A 后台完成后再回切，核对驻留边界与代际不变；真实 LRU 驱逐后回切完整性与终态配对恢复，退出后以 SQLite 核对。代际是失效栅栏而非读取计数：复用同代或推进新代皆合法，本次最终观测为 1→2→3，不宣称 IPC 次数或同代分支完整走通 | 回切投影与权威不一致或任务被切走饿死即停（本次未见）。残余：回显长尾与 Main 隔离未主张已解决；暂不做 Worker/全局调度；overlay `routeVersions` 仍保留，不在此收敛 | 投影完备性标签不因回切而升级 |
| S5 长已加载历史（首轮成立/继续开放，非根治） | 长窗口下发送与渲染新增工作的有界性；驻留计量缓存何时可信、窗口追加何时可复用既有分组结果 | 新增用户行只影响已加载交集，分页边界与视口稳定不变。实现决策一（计量）：真实可淘汰话题在 enforce 时以计算时捕获的弱引用依赖核对当前投影（消息/块/段及孤儿块的 id 列表与实体身份，弱引用不保留载荷），块孤儿索引每不可变块表只建一次、跨话题共享；话题 A 改块后，话题 B 的 canonicalize 由 1 次变为 0 次，命中仍逐项核验实体而非只看代际；核验失败重算精确字节、计算失败的哨兵不作命中（fail-closed），精确计量、共享与 LRU/TTL 均不变。实现决策二（窗口）：窗口停靠最新端、无保留行且新投影为不可变前缀纯追加时，reconcile 以严格身份核对前缀、复用既有分组规则，只重建展示尾部与新增行——生产参数 `atPhysicalBottom: true` 的用户/助手两步构造行数由 61/62 降为 11/12；仍保留线性前缀核对，持行、分页目标、send-bottom 导航等情形仍回退完整派生，不在此主张内。不宣称根治或性能提升 | canonicalize 计数回归（A 改块、B 1→0 且字节精确、孤儿块与替换实体 fail-closed 重算）；窗口用户/助手两步构造行数对照（61/62→11/12）；`pnpm ui:observe` 合成 90 条经滚轮加载 40 条、发送后 40→42 条，前缀与较早分页边界保持，短回复贴底、长回复依视口 ADR `VIEWPORT-17` 停在可用顶线，两种基线与改后表现相同；`pnpm build`、Renderer 9705 项、相关 E2E 10 项通过（其中基线自动命名重复计数已实证为一对话一摘要，仅改已命名 seed、保留单请求断言不加过滤） | 出现全量重建迹象、分页边界漂移、或计量命中却字节不精确/fail-closed 失效任一即停并记录范围（本次未见）。残余：线性前缀核对仍在；send-bottom 导航等回退路径未纳入；`ui:observe` 为定性观测，不承诺所有帧或实际 UI 提速。S5 据此标首轮成立/继续开放，不全局关闭 | 不以序号位置推导权威顺序；缓存命中仍核验实体身份；不改变精确计量、fail-closed、共享与 LRU/TTL 语义 |

**下一决策焦点**：回到原始偶发发送长尾，按真实复现证据决定，不承诺下一轮或新增治理。S5 长已加载历史首轮成立（§6/§7 S5 行）但非根治，继续开放，不全局关闭。S4 后台执行在队列回收与后台回切覆盖范围内初步收敛（§6/§7 S4 行），但回显长尾未主张已解决、Main 隔离未完成，Worker/全局调度暂不做、overlay `routeVersions` 仍保留，故 S4 继续开放，不全局关闭。S3 取消在流式中停止的普通执行路径上初步收敛（§6/§7 S3 行），但残余开放项（admission 前取消、channel 路径、消息行 status 语义、provider/tool 取消路径）使 S3 继续开放，不全局关闭；其中「同消息 resend 迟写的权威 attempt fence」子项已由 application-simplification A3 实施并验证（Main 连接 TEMP 权威、latest accepted wins），不再列入残余。S2 流式在当前规模下初步收敛（基线观测与覆盖层供应收敛见 §6/§7 S2 行），但残余缺口（无完整 renderer 套件、无 paint 时间测量、跨 topic 流式中途切换未在全部条件下形式化覆盖、间歇性回显卡顿无绝对根因声明）使 S2 继续开放，不全局关闭。S1 出队守卫保留（范围受限，见 §7 S1 行）；确认前窗口仍未验证，不据此关闭 S1。S0 若用户复现，须先区分按键前、草稿、气泡、助手四点再按需重开。S0–S5 均首轮但未全关闭，不因任一首轮观测关闭。

## 7. 实测结果回填（预留）

每次实际运行场景后只回填该行；未运行保持“待验证”，不得把目标改写为结果。

| 场景 | 日期/构建 | 观测方法 | 实际结果 | 结论（保留 / 修正 / 放弃目标） |
|---|---|---|---|---|
| S0 发送切片 | 基线 `7c0d263b94`（修复前路由 4 失败→修复后 20 通过）；`e884a80863` pinned production build | 回归/E2E 4 项（§5.4）+ `pnpm ui:observe` 可见独立窗 mock：页内 `keydown→Redux→目标用户DOM→首次 rAF 矩形与消息视口相交`（非屏显）6 例 | 短 8/10、长 100/104、大库存 2000 仅载 100、并发写后台 topic 载 102；分段约 24–50/25–35/2–6ms，总 56–81ms。隐藏窗额外等待与派键前延迟不采信；reconcile 随已加载量增长仅为纯函数观察，短样本 profiler 无稳定热点 | 保留切片；非正式基准，不称提升/根因/消除长尾。暂不引入 worker、调度器、重写增量投影；S0 按需重开，S1–S5 开放 |
| S1 topic 切换 | 最终 `pnpm build`（exit 0） | `messageThunk.dequeueGuard` 11 项回归 + 最终构建后 `pnpm ui:observe` 隔离场景：真实快速点击、确认后助手慢流跨话题回访、草稿保护（两段均通过；情景限用户消息已确认且助手已开始回复，不涵盖确认前窗口）+ `pnpm test:e2e` 的 `topic-activation-interactive`、`streaming-responsiveness` 共 3/3（exit 0，含 hover 修正后冷启动与驻留两路） | 同话题排队 A1/A2/A3 仅 A1/A3 发出请求，A2 出队跳过不发 fetch、不计 staged/响应丢弃；只以不可逆信号判定，不按可逆 `currentTopicId` 取消；三项窗口读路径经共用出队守卫并按真实产出该响应的请求校验；在途 IPC 不取消；未覆盖直接导航等其他入口 | 保留出队守卫（范围受限）；不称提速或根治；确认前窗口待验证，S1 不关闭，下一焦点 S2 |
| S2 流式 | 当前规模：同一 15,848 字符/265 chunk 合成回答（正常 90ms 与高频 20ms 两种速率）下的当前结果观测，非性能基准 | 基线观测（两种速率）+ 真实滚轮阅读/草稿保留/后台完成隔离观测 + 硬化后的既有 E2E `streaming-responsiveness` + 真实 resend 覆盖层回归（回退代码红、最终代码绿） | 真实滚轮阅读 settle 后，继续增长期间中心锚点漂移为 0、锚点稳定，无被动视口劫持；流式期间键入的草稿保留且原样发送；后台 topic 完成后内容精确，回切时渲染正确。E2E 硬化：离开前等待已提交的非底部 route snapshot 与实时阅读位置一致（稳定 3 个样本），回切后稳定轮询至锚点在 12px 容差内收敛并连续稳定；原始一次性探针的 20,503px 失败在变更后工作树与干净基线均以精确锚定恢复通过，判定为探针时序（恢复进行中读到中间几何），非真实漂移。实现：保留 scheduler/cadence/viewport 语义；唯一生产覆盖层供应者由完整 snapshot 改为 `{ blocks: getOrderedBlocks() }`，因 registry 只消费 blocks，完整 snapshot 的 message/orderedIds 深拷贝无人消费；resend 回归回退时 capture 计 1 次 snapshot（红）、最终 0 次（绿） | 保留该供应收敛（范围受限）；标初步收敛/继续开放，不全局关闭。不作间歇性回显卡顿的绝对根因声明；本阶段无完整 renderer 套件证据；无 paint 时间测量；跨 topic 流式中途路由切换未在全部条件下形式化覆盖。下一焦点 S3 |
| S3 取消 | 基线 `9b72d90073` 真实 Electron 当前结果观测；最终 fresh build 上的完整验证（见“实际结果”） | 定向回归：真实同 topic 并发队列任务（真实队列并发承载两项执行，第一项 settle 时第二项仍运行）；完整 renderer 套件 3474 项通过（为定向回归的超集）；完整 `streaming-responsiveness` E2E 3/3；typecheck 与 lint | 基线（`9b72d90073` 真实 Electron）：慢合成流停止后主块 `paused`、仅部分前缀、~2s 无增长、同 topic 立即普通发送成功，独立的已停止消息 regenerate 成功；消息行层级 assistant status 观察为 `success` 而主块为 `paused`。实现：queue-idle 为普通执行 loading 的唯一释放所有者，idle 边界复核 `size+pending`；stop 同步路径与执行 catch 不再同步 dispatch `loading:false`；per-execution abort 回调在 finally 按身份注销（幂等、不误删同 askId 第二个注册）。真实并发队列回归证明第一项 settle 不能在第二项运行时清 loading/fulfilled。未观察到、亦未引入已 ack 用户行回滚 | 保留该 loading 所有权收敛（范围受限）；标初步收敛/继续开放，不全局关闭；本节明确为当前结果观测，非性能证明。残余开放：admission 前无取消（附件/限流/ack/stub 与排队同组兄弟）、同消息 resend 迟写未由 Main 强制（须独立权威 attempt fence）、channel 路径未覆盖、消息行 status 语义待治理/契约决策、provider/tool 取消路径可能待覆盖。下一焦点 S4 |
| S4 后台执行 | `46e3726f05`，Node v24.11.1 / pnpm 10.27.0 | `pnpm build`、`pnpm test:renderer`（798 文件 / 9689 项）、`pnpm test:e2e tests/e2e/specs/conversation/streaming-responsiveness.spec.ts`（5/5）均 exit 0；队列回收含真实并发回归 | 队列按实例回收、惰性创建；S3 收尾的 idle 边界复核为非创建式同步复查。扩展 E2E 覆盖 B 激活时 A 仍生成、B 发送、A 后台完成再回切，驻留边界与代际不变；真实 LRU 驱逐后完整性与终态配对恢复，退出后 SQLite 核对。代际为失效栅栏不是读取计数，复用同代或新代皆合法，本次最终观测 1→2→3，不宣称 IPC 次数或同代分支完整走通 | 保留队列回收与后台回切覆盖（范围受限）；标初步收敛/继续开放，不全局关闭。明确不主张已解决回显长尾或完成 Main 隔离；暂不做 Worker/全局调度；overlay `routeVersions` 仍保留。后续焦点见 §6 |
| S5 长已加载历史 | 未提交工作树（S5 本轮改动）；`pnpm build` 通过 | canonicalize 计数回归；窗口用户/助手两步构造行数对照（生产参数 `atPhysicalBottom: true`）；`pnpm ui:observe` 合成 90 条（滚轮加载与发送）；Renderer 套件与相关 E2E（`send-history-responsiveness` 等） | 计量：真实可淘汰话题以弱引用依赖（id 列表 + 消息/块/段/孤儿块实体身份）核对缓存，块孤儿索引每不可变块表共享一次；A 改块后 B 的 canonicalize 1→0，精确计量、fail-closed（核验失败重算、失败哨兵不作命中）、共享与 LRU/TTL 不变，命中仍核验实体。窗口：停靠最新端、无保留行、不可变前缀纯追加时复用分组规则只重建展示尾部与新增，构造行数 61/62→11/12，仍有线性前缀核对，send-bottom 导航等情形仍回退完整派生。观测：合成 90 条滚轮加载 40 条、发送 40→42 条，前缀与较早分页边界保持，短回复贴底、长回复依 `VIEWPORT-17` 停在可用顶线，两种基线与改后相同。E2E：基线自动命名重复计数已实证一对话一摘要，仅改已命名 seed（`isAutoNamingEligible: false`）、保留单请求断言不加过滤；`pnpm build`、Renderer 9705 项、相关 E2E 10 项通过 | 保留计量弱引用核对与纯追加复用分组两项收敛（范围受限）；S5 首轮成立、非根治，标首轮成立/继续开放，不全局关闭。定性观测不承诺所有帧或实际 UI 提速；S0–S5 均首轮但未全关闭，后续焦点回到原始偶发发送长尾，按真实复现证据决定，不承诺下一轮或新增治理 |

## 8. 不做事项与开放问题

- 不做：在证据出现前引入全局运行时框架、worker、调度器、重写增量投影、新的隔离进程模型、预 ack 渲染、新的诊断内容字段或性能达标线。
- 开放：后续焦点回到原始偶发发送长尾，按真实复现证据决定，不承诺下一轮或新增治理；S5 长已加载历史首轮成立、非根治、继续开放（弱引用依赖核对与块表共享索引、不可变前缀纯追加复用分组、定性 `ui:observe` 与相关验证见 §7 S5 行），不全局关闭；S4 后台执行在队列回收与后台回切覆盖范围内初步收敛、继续开放（队列按实例回收/惰性创建、扩展 E2E 覆盖见 §7 S4 行；明确不主张已解决回显长尾或完成 Main 隔离，暂不做 Worker/全局调度，overlay `routeVersions` 仍保留），不全局关闭；S3 取消在流式中停止的普通执行路径上初步收敛、继续开放（queue-idle loading 所有权收敛、基线与最终验证见 §7 S3 行；残余项含 admission 前取消、channel 路径（「同消息 resend 迟写的权威 attempt fence」子项已由 application-simplification A3 实施并验证，不再列入残余）、消息行 status 语义与 provider/tool 取消路径），不全局关闭；S2 流式在当前规模初步收敛、继续开放（基线观测、覆盖层供应收敛与残余缺口见 §7 S2 行），不全局关闭；S1 出队守卫已实现（范围受限，最终构建、隔离观测与相关 E2E 已通过），确认前窗口仍待验证（见 §7 S1 行）；S0 若用户复现，区分按键前/草稿/气泡/助手后按需重开（见 §6）。S0–S5 均首轮但未全关闭。
- 若任一场景的证据要求越过 §2 ADR 边界（权威、完备性、锚点、视口、分支权限），先停止，回治理决策流程，不在本蓝图内改义。
