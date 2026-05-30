/**
 * AI 推荐回复功能 —— 共享类型定义
 *
 * 该模块自包含，便于后续功能扩展（多候选、语气切换、更多上下文源等）。
 * 与主进程 insightService 的返回结构保持一致。
 */

/** 当前对话所处的沟通模式（由后端基于时间戳自动判定） */
export type ReplyMode = 'reply' | 'icebreaker' | 'followup'

/** 单条联系人备注（知识库条目） */
export interface ContactNote {
  id: string
  text: string
  createdAt: number
}

/** 会话的最新状态（最后一条消息是谁发的、距今多久） */
export interface ConversationStatus {
  hasMessage: boolean
  lastMessageIsMine?: boolean
  sinceLastText?: string
  lastText?: string
}

/** 一条候选回复（不同策略/风格） */
export interface ReplyCandidate {
  style: string
  reply: string
  reasoning: string
}

/** 关系状态（展示用） */
export interface RelationshipSnapshot {
  stage: string
  temperature: number
  momentum: string
  lastInitiator: string
  riskFlags: string[]
}

/** 一次 AI 生成的结果（多候选 + 元信息） */
export interface AiReplyResult {
  candidates: ReplyCandidate[]
  /** 对方潜台词解读（读心，可选） */
  peerRead?: string
  mode: ReplyMode | null
  contextCount: number
  relevantCount: number
  /** 本次是否用上了联系人记忆卡（长期记忆 + 我的风格） */
  memoryUsed: boolean
  /** DeepSeek 缓存命中率（百分比，0-100） */
  cacheHitRate: number
  promptTokens: number
  /** 最佳发送时机建议（本地推算，可选） */
  bestTimeHint?: string
  /** 关系状态快照 */
  relationship: RelationshipSnapshot | null
}

/** 记忆卡章节（用于 UI 展示/编辑） */
export interface MemorySection {
  key: string
  title: string
  body: string
}

/** 联系人记忆卡 */
export interface ContactMemoryCard {
  sections: MemorySection[]
  styleAnchors: string[]
  coveredMessageCount: number
  updatedAt: number
  isEmpty: boolean
}

/** 每种模式的展示元信息 */
export interface ReplyModeMeta {
  label: string
  desc: string
}

export const REPLY_MODE_META: Record<ReplyMode, ReplyModeMeta> = {
  reply: { label: '回复', desc: '对方在等你回应' },
  icebreaker: { label: '破冰', desc: '对方很久没回，帮你重新开启话题' },
  followup: { label: '跟进', desc: '你刚发不久，给一条不催促的跟进' }
}

/** 一键风格微调的预设指令（就地改写选中的那条） */
export interface RefinePreset {
  key: string
  label: string
  instruction: string
}

export const REFINE_PRESETS: RefinePreset[] = [
  { key: 'shorter', label: '更短', instruction: '在不丢失核心意思的前提下，把这条改得更简短利落。' },
  { key: 'warmer', label: '更走心', instruction: '把这条改得更真诚、更有温度一点，但不要肉麻、不要书面腔。' },
  { key: 'lighter', label: '更轻松', instruction: '把这条改得更轻松随意一点，像朋友间闲聊的口气。' },
  { key: 'flirty', label: '更撩', instruction: '在分寸允许范围内把这条改得更有暧昧张力、更撩一点，但绝不油腻、不舔狗。' },
  { key: 'bolder', label: '更主动', instruction: '把这条改得更主动一点，可以带一个具体的小邀约或推进，但把握分寸不要用力过猛。' },
  { key: 'meme', label: '加个梗', instruction: '给这条加一点幽默或玩梗的成分，制造记忆点，但要自然、不尬。' }
]
