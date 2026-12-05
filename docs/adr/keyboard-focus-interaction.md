# 键盘焦点与 Tab 导航治理（Keyboard Focus & Tab Navigation Governance）

> **文档状态**：Accepted（用户已批准治理原则）。Accepted 不表示实现、release 或验证证据已完成；未验证事项必须明示。
> **决策**：KF-1 … KF-8（§3，durable decision IDs）。
> **最后更新**：2026-12-05
> **Owner**：Personal fork（jorkeyliu）
> **关联**：`AGENTS.md` 与 `docs/architecture/architecture.md` 链接本文档而非复制决策；应用身份、聊天视口、投影完备性各由既有 ADR 治理。本文档只治理键盘焦点、Tab 准入与编辑模式焦点生命周期。

---

## 1. 背景（Background）

Tab 与焦点语义容易以三种方式漂移：把「可聚焦」当作「有价值」；以「所有 input」「所有弹窗」批量允许；以逐个 `tabIndex` 黑名单或全局拦截代替范围声明。三者都会让周围未关心的控件获得语义，并可能连带破坏鼠标焦点、文本编辑与 IME。输入岛、弹层关闭与控件替换还需要明确的焦点交接。本文档锁定一条原则：**Tab 导航默认拒绝、显式白名单**。

---

## 2. 术语（Terminology）

| 术语 | 定义 |
|---|---|
| 导航范围（nav scope） | 由 `data-tab-nav-group="name"` 声明、由 `data-tab-nav-member` 标注成员的操作范围；DOM 顺序即成员顺序 |
| 成员（member） | 同一 scope 内按 DOM 序接收 Tab 的合格单元 |
| Tab 功能（Tab feature） | 由 `data-tab-feature="name"` 声明的控件自身 Tab 文本/编辑功能（片段展开、快捷键录制等），不是导航 |
| 焦点交接（focus handoff） | 焦点所有权转移（程序化 focus、弹层归还、控件替换回交），可不经 Tab 发生 |
| 键盘占位（keyboard placeholder） | 当前焦点控件对下一笔键盘输入的占用 |
| 输入岛（input island） | 输入栏/消息编辑器容器；收起（collapsed）与展开（expanded）是外观状态 |
| 边界证据（boundary evidence） | 同时证明范围内行为正确、范围外不受影响，并覆盖被保留原生功能的证据 |
| 编辑模式（edit mode） | 消息选择/编辑的功能状态；模式决定默认操作区域，但不决定当前焦点 |
| 消息选择区域（message-selection region） | 编辑模式下的消息滚动宿主；可被程序化聚焦（`tabIndex=-1`，非 Tab 停靠点），是编辑模式默认的功能焦点落点 |
| 实际 owner（actual owner） | 当前真正持有 DOM 焦点的元素；`body` 或 `null` 表示「没有 owner」 |

---

## 3. 决策表（Decision Table）

| # | 决策 | 状态 |
|---|---|---|
| **KF-1** | **默认拒绝、显式声明**：未声明 `data-tab-nav-group` / `data-tab-feature` 的位置不获得业务 Tab 语义；应用不做全局 Tab 接管 | **Accepted** |
| **KF-2** | **准入以业务价值声明**：整体操作范围有价值 → 声明 nav scope；仅单个控件/功能有价值 → 声明 feature。必须附边界证据；禁止按控件类型批量 allow，也禁止逐控件 `tabIndex` 黑名单 | **Accepted** |
| **KF-3** | **导航语义**：普通 Tab 在 capture 同步 `preventDefault()`，随后从 `composedPath()` 解析最近 owner；合格成员按 DOM 序在同一 scope 内循环，**不跨 scope**。初始唯一 nav scope 为消息编辑器查找/替换，每个内联/展开副本独立；正向 Tab 即可往返，Shift+Tab 是自然反向。原生可聚焦、鼠标点击聚焦、程序化 focus 均不等于导航准入 | **Accepted** |
| **KF-4** | **导航 ≠ Tab 功能**：feature 只阻止浏览器默认 Tab 行为、保留应用自身的键处理、**不自动移动焦点**；声明一方不改变另一方。现有文本功能必须显式接入声明，不靠推断 | **Accepted** |
| **KF-5** | **输入岛合同**：收起只改外观；同一个真实 textbox；首笔保留；focus 不等于展开；文字或组合开始才展开；IME 组合中不重定向、不重挂节点；收起且未组合的 Space/Enter 仅呼出；组合内交给输入法 | **Accepted** |
| **KF-6** | **焦点交接与占位**：弹层关闭先归还触发器，随后 Escape 收起路径必须准确（不承诺所有 overlay 关闭都立即进入打字）；控件失去/被替换时让出占位，必要时回交输入 textbox；其他输入、有效 selection、仍打开的 overlay、明确的键盘控制意图优先，**不无条件抢焦点**；最终落在 `body` 不是必须契约 | **Accepted** |
| **KF-7** | **范围与证据**：只适用自有 renderer 主 window 与 trace；`Ctrl/Meta/Alt+Tab` 与 IME 组合不接管；非 Tab 原生默认与指针焦点释放维持既有语义；合成组合事件不等于真实 OS IME；证据不得记录用户组合或文字内容 | **Accepted** |
| **KF-8** | **编辑模式焦点生命周期**：模式决定默认操作区域，用户操作决定当前焦点，选区只决定命令作用对象；进入模式主动聚焦消息选择区域（零选区也可键盘导航）；选择/取消/清空选区与 copy/cut/paste/undo 不因选区变化移焦；显式 composer、浮层、消息编辑器可接管，模式存续期间不抢回；退出仅当焦点仍在该区域或已无实际 owner 时交还输入岛（展开→textarea、收起→岛容器），已有真实 owner 保留；程序化 focus 一律 `preventScroll`，不新增 Tab 停靠点、不重排原生 Tab 顺序 | **Accepted** |

> KF-* 是本文档的 durable 决策 ID，不进入代码注释、配置或提交信息。

---

## 4. 优先级（Priority）

优先级只在焦点/按键归属冲突时裁决，不额外限制非冲突场景：

1. **IME 组合**：按键与候选归输入法；不重定向焦点、不重挂节点、不拦截。
2. **打开的 overlay / 明确的键盘控制意图**。
3. **其他输入或有效 selection**。
4. **输入岛交接**：上述占用不存在时，真实 textbox 准备承接原生文字。
5. **占位 / 指针焦点释放**：释放不符合下一步意图的键盘占位。
6. **Tab 导航范围**：仅在已声明 scope 内按 KF-3 接管。

优先级不改变声明边界：未声明的位置仍无业务 Tab 语义，Tab 保持原生行为。

**进行中的文字选择优先于输入岛准备（selection gesture in progress）**：普通模式下用户在消息正文按下并拖拽时，首帧的 DOM Range 仍可能 collapsed，此时还不算「有效选区」。该 primary pointer 从按下到对应的抬起/取消（以及窗口失焦、文档隐藏、卸载这类吞掉释放的生命周期）期间，自动输入岛焦点准备一律让位，拖拽建立的选区不会被抢走；释放后仍按上面第 3/4 条裁决：有效选区保留焦点，零选区且无其他 owner 时才准备输入岛。用户显式操作（直接点击输入框等）仍即时生效；该让位是真实指针生命周期，不以计时、重试或 DOM 探测替代。编辑模式的选区职责与消息选择区域不变。

---

## 5. 输入岛合同（Input Island Contract）

- 收起只改变外观；真实 textbox 始终是同一节点，不替换、不重挂。
- 无其他交互占用时准备承接原生文字；焦点到达本身不展开，文字输入或组合开始才展开。
- 首笔保留：触发展开的那一笔输入不丢失。
- IME 组合期间不重定向焦点、不重挂节点；组合内容交给输入法。
- 收起且未组合：Space/Enter 仅呼出输入岛，不插入字符、不发送消息；组合内交给输入法选词。
- 发送、工具栏收起等动作移除或替换控件时，让出占位；必要时回交输入 textbox，但不无条件抢焦点。

**启动就绪与激活（startup readiness and activation）**：首次主窗口在前台、会话/输入岛准备完成后，若没有浮层、其他控件、编辑器、编辑模式消息区域或有效选区占用焦点，则聚焦输入岛的真实 textbox，并保持原有展开/收起状态。焦点本身不展开；收起时只有原生文字或 IME 组合才展开并保留首笔，Space/Enter 仅呼出。后台启动不抢焦：窗口真正激活后才尝试；一旦用户已有明确焦点归属即尊重，不轮询、不延时重试、不持续强夺。该规则复用现有的准备焦点与所有权判定（KF-6），并与 KF-8 的编辑模式生命周期一致：模式区域、浮层与持久控件优先，交还只在无实际 owner 时发生。

---

## 6. 接入与证据（Admission and Evidence）

**接入**：组件只做声明，不自行拦截 Tab。主 renderer root 安装一次集中策略；trace window 以 `{ pointerFocusRelease: false }` 安装，不新增 trace 的指针释放。非 Tab 键仍由 capture 观察 + bubble finalizer 处理。现有接入：消息编辑器查找/替换 nav scope（内联/展开副本独立）；Tab feature 通过注册表接入（初始 `code-indent`、`snippet-completion`、`shortcut-recording`），具体位置由架构文档维护。

**新增流程**：判断业务价值 → 选择 nav scope 或 feature → 补边界证据（范围内、范围外、原生功能保留）→ 检查优先级 → 更新文档与索引。实现与证据完成前不声称已验证。

**证据**：集中单元测试（默认拒绝、scope 内循环不串、feature 不移动焦点、IME 守卫）；组件回归（查找/替换两成员、内联/展开独立、输入岛、占位回交）；真实 Electron 重点键盘交互。**真实 OS IME 未验证**，合成 `compositionstart/update/end` 只证明事件处理，不证明真实输入法行为。

---

## 7. 编辑模式焦点生命周期（Edit-mode Focus Lifecycle）

编辑模式把三类事实分开，任何实现都不得合并它们：

1. **模式**决定默认操作区域：进入编辑模式时，默认区域是消息选择区域，而不是「上一次的焦点」。
2. **用户的显式操作**决定当前焦点：点击 composer、打开输入岛、进入消息文本编辑器或浮层，都可以把焦点接管过去。
3. **选区**只决定命令（copy/cut/paste/delete/undo）作用的对象，不决定焦点。

由此得到以下规则：

- **进入**：进入编辑模式（工具栏、`Mod+E` 或任何入口）主动把焦点交给消息选择区域，并把占位从 composer 释放。即使零选区也成立，这样消息键盘导航立即可用。
- **选区变化不移焦**：选择、取消、清空选区，以及 copy/cut/paste/delete/undo，都不因选区变化移动焦点。
- **显式接管**：用户显式点击 composer、打开输入岛、进入消息文本编辑器/浮层，或聚焦既有的持久外部控件时，焦点归该控件；模式存续期间不抢回。再次操作或选择消息才把焦点转回消息选择区域。
- **退出交还**：退出编辑模式时，仅当焦点仍在消息选择区域，或已没有实际 owner（例如退出控件卸载后落到 `body`）时，才把焦点交还输入岛：展开→textarea，收起→岛容器；展开状态必须保留。已有真实编辑器、浮层或其他持久控件的焦点保留，不被覆盖。
- **路由/重挂不等于进入**：route 切换或组件 remount 时若模式已经开启，不构成「进入」意图，不无条件抢焦。
- **单一功能入口**：所有 mode toggle 由同一个功能级入口负责焦点交接，不在各 handler 里逐点打焦点补丁。
- **不是持久化状态**：数据与选区不是 DOM 焦点的 authority；不为焦点建立持久化状态。

**Escape 分层**：Escape 一次只消费一层，顺序为 浮层 → 展开的输入岛 → 清空选区 → 退出编辑模式。

**Tab 与滚动**：本生命周期不新增 Tab 停靠点（消息选择区域与岛容器都是 `tabIndex=-1` 的程序化落点），也不重排原生 Tab 顺序；所有程序化 `focus()` 使用 `preventScroll`，不因交接滚动页面。

**证据**：本决策已在自有 renderer 主 window 的编辑模式焦点生命周期中实现。边界证据覆盖：真实 action bar X 退出（收起→岛容器；展开→保持展开并聚焦 textarea）、键盘进入/退出，以及消息选择区的 copy/cut/paste/delete/undo，均见 `tests/e2e/specs/conversation/edit-mode-scroll-host.spec.ts`；消息编辑器、浮层与持久外部控件的焦点保留由组件级测试覆盖。证据不宣称覆盖全平台或所有交互组合；合成事件不等于真实 OS IME（证据边界见 KF-6、KF-7 与 §6）。

---

## 8. 非目标（Non-goals）

- 不做全应用可访问性审计、焦点陷阱库或全局 Tab 拦截。
- 不接管 OS/Chromium 系统快捷键。
- 不以 `tabIndex` 配置管理导航。
- 不改变非 Tab 原生默认抑制与指针焦点释放的既有语义。
- 不对任何编辑器的 Tab 行为作推断：文本功能必须显式注册为 feature；初始 feature 与接入位置由架构文档维护。
- 不重复架构细节与实现位置（见 `docs/architecture/architecture.md`）。
