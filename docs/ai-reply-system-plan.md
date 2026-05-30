# WeFlow AI 推荐回复系统 · 实施方案

> 目标：把「AI 推荐回复」从一个"还不错的工具"做成**独一档**的产品——
> 回复质量像你本人、懂得经营关系、且被你的真实聊天数据验证过。
>
> 本文件是后续所有开发的依据。每完成一项，请在对应清单打勾并记录到「变更记录」。

---

## 0. 核心差异化（为什么我们能做到独一档）

市面所有「高情商回复」App 的根本缺陷：只能看到用户截图/复制的几句话，
没有完整历史，更没有「对方过去对什么样的话有反应」的数据。

**WeFlow 直接读微信数据库**，因此能做两件竞品做不到的事：
1. 用用户**真实的历史消息**做风格锚点（回复"就是你"，而非"平均的中文"）。
2. **回溯分析**哪种话术在"这个特定的人"身上真的奏效过（成效学习）。

这是护城河。架构的一切都围绕"把这张王牌打出来"。

---

## 1. 设计原则

1. **Grounded 不空谈**：建议扎根于"这个人的真实历史"，而非通用恋爱话术。
2. **像你不像 AI**：用真实历史消息 few-shot 做风格锚点，而非用形容词描述风格。
3. **记忆 O(1)**：上下文永不爆炸，注入量与聊天总量无关（索引常驻 + 主题按需）。
4. **质量优先、成本可控**：分级模型（便宜模型做检索/分析，主力模型做生成/精修）+ 吃满 DeepSeek 前缀缓存。
5. **闭环学习**：从"采纳/编辑/忽略 + 回溯成效"持续变聪明。
6. **完全本地**：分析在本地 + 用户自配 AI，绝不外传（与 WeFlow 定位一致，禁用第三方遥测）。

---

## 2. 七层架构总览

```
L7 反馈学习层   采纳/编辑/忽略 + 回溯成效分析 → 强化偏好
L6 生成层       多候选生成 → 自评精修(critic) → 排序
L5 策略层       关系阶段 × 当前意图 → 选定策略 + 分寸边界
L4 理解层       对方最新消息的意图/情绪/潜台词分析
L3 上下文编排   画像 + 关系状态 + RAG召回 + 最近窗口 + 风格锚
L2 记忆层       分型记忆(索引+主题) + 关系状态机 + 滚动整理
L1 数据层       WCDB 只读 + 本地索引/向量 + 反馈日志
```

---

## 3. 现状基线（已实现，作为演进地基）

代码位置：
- 后端：`electron/services/insightService.ts`（生成/画像/RAG）
- 配置：`electron/services/config.ts`（`contactReplyNotes`、`contactProfiles`）
- IPC：`electron/main.ts`（`insight:generateReply` 等）、`electron/preload.ts`
- 前端模块：`src/features/aiReply/`（`AiReplyBar` / `useAiReply` / 抽屉 / `types`）

已具备：
- ✅ 固定 system prompt + 缓存友好的"稳定前缀 + 变动后缀"结构（命中 DeepSeek 缓存）
- ✅ 滚动摘要画像（`contactProfiles`：`relationSummary` + `myStyle`，增量更新，大小恒定）
- ✅ 本地 RAG（TF-IDF 关键词召回 `retrieveRelevantHistory`）
- ✅ 时间感知模式（回复 / 破冰 / 跟进）
- ✅ 多候选（稳妥 / 幽默 / 进攻）
- ✅ 缓存命中率展示、画像可视化与编辑、知识库备注（逐条增删）

差距（本方案要补齐的）：
- ❌ 记忆是"单块摘要"，非分型 + 索引/主题结构（长期会肿）
- ❌ 风格靠形容词描述，无真实消息 few-shot 锚点
- ❌ 无关系状态机
- ❌ 生成是"一次出 3 条"，无理解→策略→自评精修的管线
- ❌ 无反馈闭环、无回溯成效分析（最大亮点缺失）
- ❌ 无新鲜度/"只存不可推导信息"约束

---

## 4. 记忆层（L2）数据结构设计

### 4.1 分型记忆

取代当前单块 `contactProfiles`。每个联系人一组结构化记忆：

```ts
// 记忆类型
type MemoryKind =
  | 'persona'       // 对方画像：性格、职业、价值观
  | 'preference'    // 偏好/雷区：喜欢被夸什么、忌讳什么
  | 'relationship'  // 关系动态：共同经历、梗、升温点
  | 'open_loop'     // 未尽事宜：没回的问题、没兑现的约定
  | 'my_style'      // 我的说话风格（见 4.3）

interface MemoryItem {
  id: string
  kind: MemoryKind
  title: string        // 一行标题（用于索引）
  hook: string         // 一句钩子（用于索引相关性判断）
  body: string         // 正文（按需召回；只存"聊天里读不出来的提炼信息"）
  createdAt: number
  updatedAt: number
  sourceLastCreateTime: number  // 来源消息水位线（增量/新鲜度用）
}

interface ContactMemory {
  sessionId: string
  items: MemoryItem[]
  coveredMessageCount: number
  updatedAt: number
}
```

存储：沿用 `electron-store`，新增 `contactMemories: Record<sessionId, ContactMemory>`。
保留旧 `contactProfiles` 做兼容/迁移。

### 4.2 索引 + 主题（O(1) 注入）

- **索引**（始终注入）：由 `items` 的 `[kind] title — hook` 拼成，控制在 ~固定行数。
- **主题正文**（按需注入）：仅召回与当前话题相关的若干条 `body`。
- 这样一个人聊十年，常驻上下文仍恒定。

### 4.3 风格指纹（"像你"的关键）

`my_style` 不只是描述，而是两段式：
1. **结构化特征**：平均句长、表情/标点习惯、开场/结尾习惯、高频口头语、回复长短倾向。
2. **真实锚点（杀手锏）**：从历史里自动挑 8–12 条最具代表性的"我发的"消息，作为 few-shot 直接进 prompt。模型模仿真实样本 >> 模仿形容词。

锚点挑选策略（本地，无需 AI）：优先选「我主动发起 / 较长 / 含口头语 / 得到对方正向回应」的消息；去重、去敏感。

### 4.4 新鲜度

每条记忆带 `updatedAt`，注入时标注"X 天前"。
`open_loop`、`relationship` 这类易过期的，过期降权并提示复核。
存储时相对时间转绝对时间（"周四"→具体日期）。

### 4.5 滚动整理（dream）

触发：新增消息累积到阈值，或手动。
动作：合并同类 `items`、删除过时、压缩索引、相对时间转绝对。
用便宜模型跑，保证记忆"越用越精"。

---

## 5. 关系状态机（L2 特色子系统，竞品没有）

```ts
interface RelationshipState {
  stage: '陌生' | '初识' | '熟悉' | '暧昧' | '追求中' | '确定关系' | '冷却中'
  temperature: number       // 0-100，由最近互动频率/情绪/回复速度算出
  momentum: '升温' | '平稳' | '降温'
  openLoops: string[]       // 未回问题 / 未兑现约定 / 悬而未决话题
  lastInitiator: 'me' | 'peer' | 'unknown'
  riskFlags: string[]       // 最近踩雷 / 对方敷衍 / 长时间冷场
  updatedAt: number
}
```

- 由 L4 理解层在每次生成时增量更新。
- 直接驱动 L5 策略层（如 `暧昧 + 降温` → 轻量重启 + 制造好奇，而非继续猛推）。
- 存储：`contactRelationStates: Record<sessionId, RelationshipState>`。

---

## 6. 生成管线（L4 → L5 → L6）

取代当前"一次调用出 3 条"。三阶段：

### 阶段 1 · 理解（L4，便宜模型）
分析对方最新消息：意图、情绪、潜台词/试探/暗示、是真问题还是找话题。
输出结构化"局势判断"。同时增量更新关系状态机。

### 阶段 2 · 策略（L5，纯逻辑 + 轻量推理）
结合关系状态 + 意图，选定：推进/稳住、幽默/走心、暧昧度上限、本条目标。

### 阶段 3 · 生成 + 自评精修（L6，主力模型）
1. 用全上下文 + 风格锚点生成 3 条不同策略候选。
2. **critic 自评**：对每条打分（自然度/分寸/推进力/像不像你/AI味），淘汰最差、精修最好。
3. 可把自评分数透明展示。

成本控制：理解/策略用便宜档，主力模型只跑生成+精修；配合缓存。

---

## 7. 反馈学习层（L7）——护城河

### 7.1 即时反馈（用户行为）
- 采纳哪条 → 强化对应策略/风格。
- 采纳后编辑再发 → 对比"AI 版 vs 你的版本"，最高质量的风格学习信号，回写 `my_style`。
- 全部忽略重生成 → 负反馈。

存储：`replyFeedbackLog`（采纳/编辑/忽略事件 + 上下文快照）。

### 7.2 回溯成效分析（只有 WeFlow 能做）
利用完整 DB：分析历史上"我发的消息"里哪些得到好结果
（对方秒回 / 回复变长 / 情绪转正 / 对话延续），哪些导致冷场。
产出对"这个特定人"的「有效话术模式」→ 注入生成。

实现要点（本地为主）：
- 对每条"我发的"消息，看其后对方的响应延迟、长度变化、情绪倾向。
- 聚合成"对她有效/无效"的模式，沉淀进 `preference` / `my_style`。

---

## 8. 成本与性能

- **分级模型**：理解/检索/整理用便宜档；生成/精修用主力档。
- **缓存最大化**：固定 system + 画像索引 + 风格锚点 = 稳定前缀，命中率目标 80%+。
- **记忆 O(1)**：索引常驻、主题按需。
- **后台预热**：进会话静默预生成画像/状态，点生成时秒出。
- **本地优先**：检索/成效分析本地算。

---

## 9. 落地路线图（从现状平滑演进，不推倒重来）

### Phase 1 · 记忆升级（地基，性价比最高）—— ✅ 已完成核心
- [x] 独立模块 `electron/services/aiReply/`（aiClient/memoryCard/memoryService/retrieval/messageFormat/prompts/parsers/replyService/index）
- [x] 分型结构化记忆卡（`contactMemories`）+ 从旧 `contactProfiles` 迁移
- [x] 固定章节 + 每章 token 预算 + 保结构更新（模式 A）
- [x] 风格指纹：结构化特征 + 真实消息 few-shot 锚点（本地提取）
- [x] 两段式生成（`<analysis>` 草稿 + 候选成品，事后剥离）（模式 B）
- [x] 记忆写入与生成解耦到 memoryService（增量阈值刷新）
- [x] 新鲜度标注 + "只存不可推导信息"约束写进抽取 prompt
- [x] 前端记忆卡分章节可视化 + 逐章编辑 + 一键重建
- [ ] 滚动整理（dream）后台任务（移至 Phase 2）
- 涉及：`services/aiReply/*`、`config.ts`、`main.ts`、`preload.ts`、`features/aiReply/*`
- 验收：✅ typecheck 0 错；记忆卡分型可见可编辑；注入量 O(1)；两段式提升质量
- 备注：旧 `insightService` 的 `generateReplySuggestions`/`getContactProfile` 等已不再被 IPC 调用（死代码，保留待清理）。

### Phase 2 · 生成质量（体感跃升）
- [ ] 三阶段管线：理解 → 策略 → 生成 + 自评精修
### Phase 2 · 生成质量（体感跃升）—— ✅ 已完成核心
- [x] 两段式生成（`<analysis>` 草稿推理 → 候选成品，事后剥离）— 已并入 L4 理解
- [x] 关系状态机（`relationshipState.ts`）：本地推算 temperature/momentum/lastInitiator/riskFlags + AI 校准 stage
- [x] 策略层：`buildStrategyGuidance` 由关系状态驱动分寸边界，注入 prompt
- [x] dream 滚动整理（`memoryService.consolidateCard`）：精简/合并/去重记忆卡，低成本
- [x] 关系状态写入记忆卡（`relationshipStage`，AI 抽取时一并产出）
- [x] 前端：关系状态条（阶段/热度/趋势/风险）+ 记忆卡「整理」入口
- 涉及：`services/aiReply/{relationshipState,replyService,memoryService,prompts,parsers,memoryCard}.ts`、`main.ts`、`preload.ts`、`features/aiReply/*`
- 验收：✅ typecheck 0 错；关系状态在 UI 可见并驱动策略；整理入口可用
- 备注：critic 自评精修留待后续增强（当前两段式已显著提质）。

### Phase 5 · 产品化增强 —— ✅ 已完成核心
- [x] 分级模型：辅助模型 `aiReplyAuxModel` 用于记忆抽取/整理/重建（省钱），主力模型只跑生成；未配则回退主力
- [x] critic 自评精修：生成 3 候选后由模型按 自然/分寸/像我/成效 打分，择优置顶 + 轻润色（`aiReplyCriticEnabled` 开关）
- [x] 投机预生成：对方来新消息/进会话时后台静默预生成（`prewarm`），点"生成"命中缓存秒出（签名校验 + 5min TTL + 去重）
- [x] 清理记忆抽取的诊断日志
- 涉及：`replyService`（specCache/prewarm/applyCritic/getAuxAiConfig）、`prompts`（CRITIC_SYSTEM_PROMPT）、`parsers`（parseCriticResult）、`config.ts`、`main.ts`、`preload.ts`、`useAiReply`
- 验收：✅ typecheck 0 错

### Phase 6 · 设置收口 + 销售场景包 —— ✅ 已完成核心
- [x] 设置页新增「AI 推荐回复」专区：自动转写语音 / critic 自评 / 辅助模型 三个开关（Phase 5 配置项收口，可见可调）
- [x] 场景包（`scenarios.ts`）：dating（情感）/ sales（销售）。同一引擎切换人格 prompt、记忆卡章节标题与指引、策略语气、阶段枚举
- [x] 销售场景记忆卡：客户画像 / 需求与痛点 / 推进阶段 / 待跟进事项 / 我的沟通风格；3 候选＝稳健/价值/推进
- [x] 设置页「应用场景」下拉，切换即生效（`aiReplyScenario`）；记忆卡 UI 章节标题随场景变
- 涉及：`scenarios.ts`、`prompts.ts`、`replyService`、`memoryService`、`memoryCard`、`config.ts`、`main.ts`、`preload.ts`、`SettingsPage`
- 验收：✅ typecheck 0 错；切换销售场景后人格/章节/策略整体切换

### Phase 3 · 反馈闭环（护城河）—— ✅ 已完成核心
- [x] 回溯成效分析（`effectivenessAnalysis.ts`）：本地分析"我发的话"对方反应（回复延迟/长度/是否被无视），产出对该人"有效/无效话术"并注入生成
- [x] 即时反馈采集（`feedbackService.ts`）：采纳/编辑/忽略事件落库 `replyFeedbackLog`
- [x] 采纳/编辑回写风格：真实采用的句子提升为 myStyle 风格锚点（置顶）
- [x] 前端：复制即记 adopt、重新生成未采纳记 ignore
- 涉及：`services/aiReply/{effectivenessAnalysis,feedbackService,replyService}.ts`、`config.ts`、`main.ts`、`preload.ts`、`useAiReply`、`AiReplyBar`
- 验收：✅ typecheck 0 错；成效模式影响候选；采纳/编辑沉淀风格锚点
- 备注：编辑再发的「edit」事件 IPC/风格回写已就绪；前端"编辑后发送"入口可在 Phase 4 增强（当前复制后用户在微信里改）。

### Phase 4 · 打磨与可视化 —— ✅ 已完成核心
- [x] 关系状态可视化（生成结果区状态条：阶段/热度/趋势/风险）
- [x] 成效看板（记忆卡抽屉内：对 TA 有效/无效话术 + 采纳/编辑/忽略统计），打开抽屉按需加载
- [x] 独立成效分析 IPC（`analyzeContactEffectiveness`，不生成回复也能看）
- [x] 策略透明化（推荐理由可折叠 + 缓存命中率 + 检索条数脚注）
- 涉及：`replyService.analyzeContactEffectiveness`、`main.ts`、`preload.ts`、`useAiReply`、`AiReplyProfileDrawer`、`aiReply.scss`
- 验收：✅ typecheck 0 错；记忆卡抽屉可见成效看板与反馈统计

---

## 10. 风险与回滚

- **每期独立可回滚**：新结构与旧 `contactProfiles` 并存，迁移失败可回退。
- **成本失控防护**：分级模型 + 阶段可关；理解/精修可配置开关。
- **质量回归**：保留"简单模式"（仅最近窗口直接生成）作为兜底开关。
- **隐私**：全程本地 + 用户自配 AI；任何阶段不得引入第三方上报（遵守已禁用遥测的约定）。
- **每次改动**：`npm run typecheck` 通过 + 关键文件 0 诊断，再重启验证。

---

## 11. 变更记录

| 日期 | Phase | 改动摘要 | 状态 |
|------|-------|----------|------|
| 2026-05-29 | - | 方案定稿 | ✅ |
| | Phase 1 | 待开始 | ⏳ |

---

## 12. 借鉴来源：Claude Code 记忆系统深度研读

> 研读对象：`docs/demo/claude-code-source-code/`（Claude Code 逆向重构版）。
> 下面是对其全部相关模块的盘点与"哪些值得我们借鉴"的判断。

### 12.1 模块价值地图

**🟢 高价值（直接借鉴架构与 prompt）**
| 模块 | 做什么 | 借鉴点 |
|---|---|---|
| `src/memdir/` | 文件式记忆：索引(MEMORY.md)+主题文件、四类型分型、新鲜度 | 索引+主题结构、分型法、"只存不可推导信息"原则 |
| `services/extractMemories/` | 回合末后台 fork agent 抽取记忆 | 写入与生成**解耦**；游标(只看新消息)、节流(每N轮)、互斥(主写过就跳过)、尾随合并 |
| `services/autoDream/` | 定时整理(consolidation) | 时间闸门+会话数闸门+锁；Orient→Gather→Consolidate→Prune 四阶段 |
| `services/SessionMemory/` | 模板化结构摘要 + 保结构编辑 | **固定章节模板 + 每章 token 预算 + 只改正文不动结构** |
| `services/compact/` | 上下文压缩 | **`<analysis>`草稿 + `<summary>`成品两段式，事后剥离 analysis** |
| `utils/forkedAgent` | 共享父对话 prompt 缓存的子 agent | 后台任务复用主缓存（我们对应：后台调用复用同一稳定前缀） |

**🟡 中价值（迁移思路）**
| 模块 | 启发 |
|---|---|
| `PromptSuggestion/` + `speculation.ts` | **投机预生成**：用户没操作时后台先生成，点击秒出 |
| `toolUseSummary/`、`AgentSummary/` | 长内容→短摘要的分级压缩 |
| `tips/` | 情境化小贴士（可做"约会/沟通建议"提示位） |
| `skills/` | 策略插件化（破冰/挽回/邀约 做成可插拔策略） |
| `query/`、`QueryEngine.ts`、`stopHooks` | "回合结束触发后台任务"的调度模式 |

**⚪ 无关（CLI/TUI 外壳，跳过）**
`ink/`、`vim/`、`voice/`、`keybindings/`、`screens/`、`cli/`、`bridge/`、
`remote/`、`mcp/`、`oauth/`、`lsp/` 等。

### 12.2 三个关键模式（之前方案遗漏，现纳入）

**模式 A · 模板化结构记忆卡 + 保结构编辑**（来自 SessionMemory）
- 记忆卡不是自由文本，而是**固定章节**：对方画像 / 偏好雷区 / 关系动态 / 未尽事宜 / 我的风格。
- 每章有 **token 预算**，超限时 prompt 自动要求压缩（"循环淘汰次要细节，保留最关键的"）。
- 更新时**只改章节正文，绝不改章节标题与说明**（用增量编辑而非整块重写）→ 结构永远稳定，利于缓存与可视化。

**模式 B · `<analysis>` 草稿 + `<summary>` 成品两段式**（来自 compact）
- 让模型先在 `<analysis>` 里自由链式推理（对方意图/情绪/关系潜台词/历史反馈），再产出成品，**程序事后剥离 analysis 只留成品**。
- 一次调用即实现"理解(L4) + 生成(L6)"，质量显著高于直接出答案，且 analysis 可对用户折叠/隐藏。

**模式 C · 投机预生成**（来自 PromptSuggestion/speculation）
- 用户打开会话 / 对方来新消息时，后台**静默预生成**推荐回复与画像预热。
- 用户点"生成"时若预生成已就绪 → **秒出**；未就绪则正常生成，永不阻塞。

### 12.3 对原架构的修订（纳入上述发现）

1. **L2 记忆层**改为"模板化结构记忆卡（固定章节 + 每章 token 预算 + 保结构编辑）"，
   取代原"自由文本画像"。分型仍是：persona / preference / relationship / open_loop / my_style，
   但以**章节**而非独立文件落地（适配 electron-store，且天然可视化/可编辑）。
2. **记忆写入解耦为独立后台流程**：借鉴 extractMemories 的游标 + 节流 + 互斥，
   不再塞在"生成回复"里顺带做。生成更快、抽取更专注。
3. **生成管线采用两段式**（analysis→reply），把 L4 理解并入同一次主力调用，降调用次数。
4. **Recall 改 prefetch + 投机预生成**：进会话即后台预热画像/检索/候选。
5. **整理(dream)** 用 autoDream 的双闸门 + 锁思路，按"新增消息数 + 距上次时长"触发。

### 12.4 关于"文件沙箱"的取舍（已定）

Claude Code 给 agent 开真实文件目录 + 读写工具，让它自由维护 `memory/*.md`。
我们是 Electron GUI，**不开文件沙箱**（风险高、难约束）。
折中：用**结构化记忆卡 + AI 输出"对章节的增量编辑"**来模拟其自由度——
既安全可控，又能像它那样持续精化、去重、不膨胀。

---

## 13. 变更记录（追加）

| 日期 | Phase | 改动摘要 | 状态 |
|------|-------|----------|------|
| 2026-05-29 | - | 深度研读 Claude Code 记忆系统，补充模块价值地图 + 模式 A/B/C，修订 L2/写入/生成/recall 架构 | ✅ |

| 2026-05-29 | Phase 1 | 分层记忆卡 + 两段式生成 + 风格锚点 + 独立 aiReply 模块 | ✅ |
| 2026-05-29 | Phase 2 | 关系状态机 + 策略层 + dream 整理 | ✅ |
| 2026-05-29 | Phase 3 | 回溯成效分析（护城河）+ 即时反馈闭环 | ✅ |
| 2026-05-29 | Phase 4 | 成效看板 + 关系状态可视化 + 策略透明化 | ✅ |

---

## 14. 系统现状总览（四期完成后）

`electron/services/aiReply/` 模块构成：
- `aiClient.ts` — OpenAI 兼容调用 + 缓存统计
- `memoryCard.ts` — 分型结构化记忆卡（5 章节 + 预算 + 风格锚点 + 关系阶段）
- `memoryService.ts` — 记忆卡读写 / 增量更新 / dream 整理 / 风格锚点提取 / 迁移
- `relationshipState.ts` — 关系状态机（本地推算 + 策略指引）
- `effectivenessAnalysis.ts` — 回溯成效分析（WeFlow 独有护城河）
- `feedbackService.ts` — 采纳/编辑/忽略闭环 + 风格回写
- `retrieval.ts` — 本地 RAG
- `messageFormat.ts` — 消息→文本 + 新鲜度
- `prompts.ts` / `parsers.ts` — 提示词 + 两段式解析
- `replyService.ts` — 生成编排（记忆+关系+成效+RAG+最近窗口→两段式生成）

数据流（一次生成）：
```
固定 system（缓存命中）
+ 记忆卡（长期记忆，O(1)）
+ 关系状态（阶段/热度/趋势/风险）
+ 成效报告（对 TA 有效/无效的话术，真实数据）
+ RAG 召回（窗口外相关历史）
+ 最近 N 条原文
+ 场景/对方最新话/备注/策略
→ <analysis> 推理 → 3 条多风格候选
→ 采纳/编辑/忽略 反馈 → 回写风格锚点 + 成效学习
```

后续可继续增强（非阻塞）：
- critic 自评精修（生成后再过一遍打分择优）
- 投机预生成（进会话即后台预生成，点击秒出）
- 销售场景适配（把"撩妹/暧昧"策略层替换为"销售跟进/异议处理"策略包）
- 清理 insightService 中已废弃的 generateReplySuggestions 等死代码


---

## 15. 产品化增强批次（Phase 7）—— 实施清单

> 目标：在不推倒现有架构的前提下，叠加四个"截图即想转发"的高价值功能。
> 全部复用现有模块（relationshipState / replyService / prompts / parsers / useAiReply / AiReplyBar），
> 纯本地计算或复用同一次 AI 调用，不显著增加 token。

### 7.1 对方潜台词解读（读心）✅
- **痛点**：用户最大的痛不是"不会回"，而是"看不懂对方"。
- **做法**：两段式生成里 `<analysis>` 本就在分析对方意图，原本被剥离丢弃。
  改为在成品 JSON 里多输出一个 `peerRead` 字段（1-2 句、说人话），程序解析后展示。
- **改动**：`scenarios.ts`(两套 prompt 的输出格式 + 要求) → `parsers.ts`(解析 peerRead)
  → `replyService.ts`(回传) → `types.ts`/`useAiReply.ts`(透传) → `AiReplyBar.tsx`(读心面板) → scss。
- **成本**：同一次调用，多几十 token。

### 7.2 一键风格微调（就地改写）✅
- **痛点**：候选已经不错，但想"再短一点 / 再撩一点 / 加个梗"，重新生成慢又费 token。
- **做法**：新增 `refineReply(sessionId, baseText, instruction)`，用主力模型对选中那条做定向改写，
  返回单条文本，前端就地替换。预设指令：更短 / 更走心 / 更轻松 / 更主动 / 加个梗。
- **改动**：`prompts.ts`(REFINE_SYSTEM_PROMPT) → `replyService.ts`(refineReply) → `main.ts`(IPC)
  → `preload.ts` → `electron.d.ts` → `useAiReply.ts`(refine) → `AiReplyBar.tsx`(微调按钮) → scss。
- **成本**：短上下文 + 小 maxTokens，单条改写，便宜。

### 7.3 最佳发送时机（本地）✅
- **痛点**：发对时间事半功倍，约会/销售都受用。
- **做法**：`relationshipState` 增加对对方消息的"活跃时段直方图 + 典型回复速度"统计，
  推出一句建议（如"TA 通常 21–23 点在线且回得快，这个点发更容易被秒回"）。纯本地。
- **改动**：`relationshipState.ts`(统计 + bestTimeHint) → `replyService.ts`(回传) → `types.ts`
  → `AiReplyBar.tsx`(时机 chip)。
- **成本**：零（本地计算）。

### 7.4 跟进提醒（单会话，主动军师）✅
- **痛点**：对方不回了不知道何时破冰；自己挖的坑（未回的问题/没兑现的约定）会忘。
- **做法**：复用 `relationshipState.riskFlags` + 记忆卡 `openLoops`，在栏内做一个"提醒位"：
  当"对方 N 天未回""有未尽事宜"时主动提示，并一键切到破冰/跟进生成。
- **改动**：`AiReplyBar.tsx` + `useAiReply.ts`（消费已有数据，无需新后端）。
- **成本**：零。

### 7.5 错误可见性 + 首次引导（P0 体验）✅
- 顺带补齐：AI 未配置时引导去设置；调用失败给"看得懂"的提示（不再静默/裸错误码）。

### 变更记录
| 日期 | Phase | 改动摘要 | 状态 |
|------|-------|----------|------|
| 2026-05-30 | Phase 7 | 潜台词解读 + 一键微调 + 最佳时机 + 跟进提醒 + 错误可见性/首次引导 | 实施中 |


---

## 16. 全功能补齐批次（Phase 8）—— 实施清单

> 把清单里剩余的高价值功能全部补齐，做到产品化。全部本地计算或复用单次 AI 调用。

### 8.1 关系健康度雷达（护城河）✅
- `radarService.ts`：批量扫描私聊联系人，每人算关系健康度分 + 待处理信号
  （等你回 / 该破冰 / 待跟进 / 降温 / 不对等 / 良好），按"最该处理"排序。
- 前端 `AiReplyRadarPanel.tsx`：军师面板，分组展示 + 点击直接跳进会话。底部栏 📡 入口。
- 纯本地，带 2 分钟缓存 + 并发去重，限量扫描避免卡顿。

### 8.2 聊天复盘报告 ✅
- `reviewReport.ts`：结合关系状态 + 成效 + 记忆卡 + 最近片段，主力模型润色成
  「总览/状态/话题/有效/无效/风险/下一步」结构化复盘；AI 不可用时本地兜底。
- 前端 `AiReplyReviewModal.tsx`：一键生成、可读可截图。底部栏 📄 入口。

### 8.3 图片/表情包理解 ✅
- `messageFormat.ts`：非文本消息给语义占位（[图片]/[视频]/[表情:委屈]/[位置]…），
  从表情 XML 提取描述。让 AI 不再把媒体当盲区，回复更贴合。

### 8.4 话术收藏夹（草稿箱）✅
- `libraryService.ts` + config `replySnippets`：好用回复一键收藏，全局复用。
- 候选上 ⭐ 收藏；`AiReplyLibraryPanel.tsx` 管理。

### 8.5 销售异议库 ✅
- config `salesObjections` + `libraryService`：常见异议→应对话术。
- 销售场景生成时按对方最新一句**本地匹配召回**最相关异议应对，注入 prompt。
- `AiReplyLibraryPanel.tsx` 第二个 Tab 管理。

### 8.6 多版本风格切换 ✅（Phase 7 已做，归入此体系）

### 变更记录
| 日期 | Phase | 改动摘要 | 状态 |
|------|-------|----------|------|
| 2026-05-30 | Phase 8 | 关系雷达 + 复盘报告 + 图片表情理解 + 收藏夹 + 销售异议库 | 完成 |

> 备注：#8「全局快捷键 + 悬浮模式」涉及系统级窗口改造，风险较高、与现有
> 底部栏交互重叠，作为独立后续项暂缓（避免破坏现有稳定交互）。
