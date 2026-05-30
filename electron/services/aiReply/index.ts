/**
 * AI 推荐回复模块统一出口。
 *
 * 分层：
 * - aiClient        OpenAI 兼容调用（含缓存统计）
 * - memoryCard      记忆卡数据结构 + 序列化 + 预算裁剪
 * - memoryService   记忆卡读写 / 增量更新 / 风格锚点
 * - retrieval       本地 RAG
 * - messageFormat   消息→文本
 * - prompts         提示词
 * - parsers         AI 输出解析（含 analysis 剥离）
 * - replyService    生成编排（两段式）
 */
export { replyService, type GenerateReplyResult, type ReplyMode, type ReplyCandidate } from './replyService'
export { memoryService, type AiModelConfig } from './memoryService'
export { radarService, type RadarContact, type RadarResult, type RadarAlertKind } from './radarService'
export { libraryService, type ReplySnippet, type SalesObjection } from './libraryService'
export { type ReviewReport } from './reviewReport'
export {
  type MemoryCard,
  type MemorySectionKey,
  MEMORY_SECTIONS,
  MEMORY_SECTION_KEYS,
  renderMemoryCardSummary,
  isMemoryCardEmpty
} from './memoryCard'
