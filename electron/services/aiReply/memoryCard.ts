/**
 * 联系人记忆卡（Structured Memory Card）
 *
 * 借鉴 Claude Code 的 SessionMemory：记忆不是一块自由文本，而是
 * **固定章节 + 每章字数预算 + 保结构更新**。好处：
 * - 结构稳定 → 利于 prompt 缓存、利于 UI 可视化与逐章编辑
 * - 每章有预算 → 永不膨胀，注入量 O(1)
 * - 分型清晰 → AI 用起来更准（对方画像 / 偏好雷区 / 关系动态 / 未尽事宜 / 我的风格）
 *
 * 该模块只负责"数据结构 + 序列化 + 预算裁剪"，不含 AI 调用（在 memoryService 里）。
 */

/** 记忆卡的章节键 */
export type MemorySectionKey =
  | 'persona' // 对方画像：性格、职业、价值观、沟通习惯
  | 'preference' // 偏好与雷区：喜欢被如何对待、忌讳什么
  | 'relationship' // 关系动态：关系阶段、共同经历、梗、升温/降温点
  | 'openLoops' // 未尽事宜：没回的问题、没兑现的约定、悬而未决的话题
  | 'myStyle' // 我的说话风格画像（结构化描述）

/** 单个章节定义 */
export interface MemorySectionDef {
  key: MemorySectionKey
  title: string
  /** 给 AI 的写作指引（该章该写什么） */
  guide: string
  /** 该章正文的字数预算（中文字符，软上限） */
  budget: number
}

/** 记忆卡章节定义（固定结构，顺序即注入顺序） */
export const MEMORY_SECTIONS: readonly MemorySectionDef[] = [
  {
    key: 'persona',
    title: '对方画像',
    guide: '对方的性格、职业/身份、价值观、沟通与作息习惯。只写从聊天里提炼出的、对未来沟通有用的特征，不要复述聊天内容。',
    budget: 200
  },
  {
    key: 'preference',
    title: '偏好与雷区',
    guide: '对方喜欢被如何对待、喜欢的话题、欣赏什么；以及忌讳什么、什么话题会冷场或踩雷。',
    budget: 200
  },
  {
    key: 'relationship',
    title: '关系动态',
    guide: '你俩的关系阶段、彼此称呼、重要共同经历、专属的梗、明显的升温或降温节点。',
    budget: 220
  },
  {
    key: 'openLoops',
    title: '未尽事宜',
    guide: '尚未回复的问题、没兑现的约定、悬而未决的话题。每条尽量带时间。已了结的要删除。',
    budget: 160
  },
  {
    key: 'myStyle',
    title: '我的说话风格',
    guide: '“我”本人的说话风格特征：用词、语气、口头语、句子长短、表情/标点习惯、偏暧昧还是偏克制。供模仿我的口吻。',
    budget: 140
  }
]

export const MEMORY_SECTION_KEYS: readonly MemorySectionKey[] = MEMORY_SECTIONS.map((s) => s.key)

/** 记忆卡数据结构（持久化形态） */
export interface MemoryCard {
  sessionId: string
  /** 各章节正文（缺省为空字符串） */
  sections: Record<MemorySectionKey, string>
  /** 我的真实消息风格锚点（few-shot，原句） */
  styleAnchors: string[]
  /** 关系阶段（由 AI 校准，本地状态机沿用此值） */
  relationshipStage: string
  /** 已覆盖的消息总数（判断是否需要增量刷新） */
  coveredMessageCount: number
  /** 已纳入卡片的最新一条消息时间（增量水位线） */
  lastCreateTime: number
  updatedAt: number
}

/** 创建一张空记忆卡 */
export function createEmptyMemoryCard(sessionId: string): MemoryCard {
  const sections = {} as Record<MemorySectionKey, string>
  for (const k of MEMORY_SECTION_KEYS) sections[k] = ''
  return {
    sessionId,
    sections,
    styleAnchors: [],
    relationshipStage: '',
    coveredMessageCount: 0,
    lastCreateTime: 0,
    updatedAt: 0
  }
}

/** 把任意持久化对象规范化为合法的 MemoryCard（兼容旧数据/缺字段） */
export function normalizeMemoryCard(sessionId: string, raw: unknown): MemoryCard {
  const card = createEmptyMemoryCard(sessionId)
  if (!raw || typeof raw !== 'object') return card
  const r = raw as Record<string, any>
  if (r.sections && typeof r.sections === 'object') {
    for (const k of MEMORY_SECTION_KEYS) {
      const v = r.sections[k]
      if (typeof v === 'string') card.sections[k] = v.trim()
    }
  }
  if (Array.isArray(r.styleAnchors)) {
    card.styleAnchors = r.styleAnchors.filter((s: unknown) => typeof s === 'string' && s.trim()).slice(0, 20)
  }
  if (typeof r.relationshipStage === 'string') card.relationshipStage = r.relationshipStage.trim()
  card.coveredMessageCount = Number(r.coveredMessageCount) || 0
  card.lastCreateTime = Number(r.lastCreateTime) || 0
  card.updatedAt = Number(r.updatedAt) || 0
  return card
}

/** 记忆卡是否为空（所有章节 + 锚点都空） */
export function isMemoryCardEmpty(card: MemoryCard): boolean {
  if (card.styleAnchors.length > 0) return false
  return MEMORY_SECTION_KEYS.every((k) => !card.sections[k] || !card.sections[k].trim())
}

/** 按预算裁剪单章正文（软上限：超出则在句界/行界截断并标记） */
export function trimSectionToBudget(text: string, budget: number): string {
  const t = String(text || '').trim()
  if (t.length <= budget) return t
  // 优先在标点/换行处截断
  const slice = t.slice(0, budget)
  const lastBreak = Math.max(
    slice.lastIndexOf('。'),
    slice.lastIndexOf('；'),
    slice.lastIndexOf('\n'),
    slice.lastIndexOf('，')
  )
  const cut = lastBreak > budget * 0.5 ? slice.slice(0, lastBreak + 1) : slice
  return cut.trim() + '…'
}

/**
 * 把记忆卡渲染成注入 prompt 的文本（仅非空章节 + 风格锚点）。
 * 顺序稳定（按 MEMORY_SECTIONS），利于缓存前缀稳定。
 */
export function renderMemoryCardForPrompt(card: MemoryCard, peerDisplayName: string): string {
  const lines: string[] = []
  const sectionLines: string[] = []
  for (const def of MEMORY_SECTIONS) {
    if (def.key === 'myStyle') continue // 风格单独渲染
    const body = trimSectionToBudget(card.sections[def.key] || '', def.budget)
    if (body) sectionLines.push(`【${def.title}】${body}`)
  }
  if (sectionLines.length > 0) {
    lines.push(`关于「${peerDisplayName}」与你俩关系的长期记忆：`)
    lines.push(...sectionLines)
  }

  const styleBody = trimSectionToBudget(card.sections.myStyle || '', 140)
  if (styleBody || card.styleAnchors.length > 0) {
    lines.push('')
    lines.push('我（本人）的说话风格：')
    if (styleBody) lines.push(styleBody)
    if (card.styleAnchors.length > 0) {
      lines.push('我平时大概这样说话（真实例句，请模仿这种口吻、用词与节奏，但不要照抄内容）：')
      for (const a of card.styleAnchors.slice(0, 12)) {
        lines.push(`· ${a}`)
      }
    }
  }
  return lines.join('\n')
}

/** 渲染成可读的"卡片摘要"（用于 UI 展示，含空章占位） */
export function renderMemoryCardSummary(
  card: MemoryCard,
  titleOverride?: Partial<Record<MemorySectionKey, string>>
): Array<{ key: MemorySectionKey; title: string; body: string }> {
  return MEMORY_SECTIONS.map((def) => ({
    key: def.key,
    title: (titleOverride && titleOverride[def.key]) || def.title,
    body: (card.sections[def.key] || '').trim()
  }))
}
