/**
 * 记忆服务（MemoryService）
 *
 * 负责联系人记忆卡的：读取 / 持久化 / 增量更新（AI 抽取）/ 风格锚点提取 / 手动编辑。
 *
 * 设计：
 * - 记忆卡是固定章节结构（memoryCard.ts），AI 只更新章节正文。
 * - 增量更新：仅当新增消息累积到阈值才调一次 AI；平时直接复用。
 * - 写入与「生成回复」解耦：本服务可被生成流程调用，也可被后台任务独立调用。
 * - 风格锚点：从历史里本地挑选"我发的"代表性消息，作为 few-shot（无需 AI）。
 */
import { ConfigService } from '../config'
import { chatService, type Message } from '../chatService'
import { wcdbService } from '../wcdbService'
import { callAi } from './aiClient'
import {
  buildMemoryExtractSystemPrompt
} from './prompts'
import { getScenario } from './scenarios'
import { parseMemorySections } from './parsers'
import {
  type MemoryCard,
  createEmptyMemoryCard,
  normalizeMemoryCard,
  isMemoryCardEmpty,
  MEMORY_SECTION_KEYS,
  trimSectionToBudget,
  MEMORY_SECTIONS
} from './memoryCard'
import { buildTranscript, formatMessageContent, normalizeText, looksLikeXmlPayload } from './messageFormat'

export interface AiModelConfig {
  apiBaseUrl: string
  apiKey: string
  model: string
  maxTokens: number
}

/** 自上次记忆卡后新增多少条消息才触发增量刷新 */
const REFRESH_THRESHOLD = 80
/** 单次摘要喂入的最大历史消息数 */
const SUMMARY_BATCH = 300
/** 风格锚点数量 */
const STYLE_ANCHOR_COUNT = 12

class MemoryService {
  private get config(): ConfigService {
    return ConfigService.getInstance()
  }

  // ── 持久化读写 ──────────────────────────────────────────────────────────

  getCard(sessionId: string): MemoryCard {
    const id = String(sessionId || '').trim()
    if (!id) return createEmptyMemoryCard(id)
    const all = this.config.get('contactMemories') as Record<string, unknown> | undefined
    const raw = all && typeof all === 'object' ? all[id] : undefined
    if (raw) return normalizeMemoryCard(id, raw)
    // 兼容迁移：旧 contactProfiles → 记忆卡
    const migrated = this.migrateFromLegacyProfile(id)
    return migrated || createEmptyMemoryCard(id)
  }

  saveCard(card: MemoryCard): void {
    const id = String(card.sessionId || '').trim()
    if (!id) return
    const all = { ...((this.config.get('contactMemories') as Record<string, unknown>) || {}) }
    all[id] = { ...card, updatedAt: Date.now() }
    this.config.set('contactMemories', all)
  }

  /** 把旧的 contactProfiles 平滑迁移成记忆卡（一次性） */
  private migrateFromLegacyProfile(sessionId: string): MemoryCard | null {
    const legacy = this.config.get('contactProfiles') as Record<string, any> | undefined
    const p = legacy && typeof legacy === 'object' ? legacy[sessionId] : undefined
    if (!p || typeof p !== 'object') return null
    const card = createEmptyMemoryCard(sessionId)
    if (typeof p.relationSummary === 'string') card.sections.relationship = p.relationSummary.trim()
    if (typeof p.myStyle === 'string') card.sections.myStyle = p.myStyle.trim()
    card.coveredMessageCount = Number(p.coveredMessageCount) || 0
    card.lastCreateTime = Number(p.lastCreateTime) || 0
    card.updatedAt = Number(p.updatedAt) || 0
    if (!isMemoryCardEmpty(card)) {
      this.saveCard(card) // 落库到新结构
      return card
    }
    return null
  }

  /** 手动保存用户编辑后的章节 */
  saveSectionsManual(sessionId: string, sections: Partial<Record<string, string>>): { success: boolean; error?: string } {
    const id = String(sessionId || '').trim()
    if (!id) return { success: false, error: '缺少会话标识' }
    try {
      const card = this.getCard(id)
      for (const k of MEMORY_SECTION_KEYS) {
        const v = sections[k]
        if (typeof v === 'string') card.sections[k] = v.trim()
      }
      this.saveCard(card)
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  // ── 风格锚点（本地，无需 AI）────────────────────────────────────────────

  /**
   * 从历史里挑选"我发的"代表性消息作为风格 few-shot。
   * 评分：长度适中加分、含口头语加分、紧跟在对方消息后（即我主动回应）加分；
   * 过滤 XML/系统/过短/过长/重复。
   */
  extractStyleAnchors(pool: Message[]): string[] {
    const mine = pool.filter((m) => m.isSend === 1)
    const scored: Array<{ text: string; score: number }> = []
    const seen = new Set<string>()
    const colloquial = ['哈哈', '哈哈哈', '嗯', '欸', '诶', '啊', '呀', '呢', '吧', '嘛', '咯', '噜', '滴', '哦', '嘿']
    for (const m of mine) {
      const raw = normalizeText(String(m.parsedContent || m.rawContent || ''))
      if (!raw || looksLikeXmlPayload(raw)) continue
      if (raw.startsWith('[') && raw.endsWith(']')) continue // [图片] 等占位
      const len = raw.length
      if (len < 4 || len > 60) continue
      const key = raw.slice(0, 20)
      if (seen.has(key)) continue
      seen.add(key)
      let score = 0
      if (len >= 8 && len <= 30) score += 2
      for (const c of colloquial) if (raw.includes(c)) { score += 1; break }
      if (/[?？!！~。…]/.test(raw)) score += 1
      scored.push({ text: raw, score })
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, STYLE_ANCHOR_COUNT)
      .map((s) => s.text)
  }

  // ── 记忆卡增量更新（AI 抽取）────────────────────────────────────────────

  /**
   * 确保记忆卡足够新；必要时用一次 AI 调用增量刷新章节，并本地刷新风格锚点。
   * @param force 忽略阈值，强制刷新（用于"重建"）
   * @returns 最新记忆卡（即使刷新失败也返回已有卡）
   */
  async ensureCard(
    sessionId: string,
    peerDisplayName: string,
    pool: Message[],
    ai: AiModelConfig,
    force = false
  ): Promise<MemoryCard> {
    const id = String(sessionId || '').trim()
    const existing = this.getCard(id)

    let totalCount = 0
    try {
      const r = await wcdbService.getMessageCount(id)
      totalCount = r.success ? r.count || 0 : 0
    } catch {
      totalCount = 0
    }

    const covered = existing.coveredMessageCount || 0
    const needRefresh =
      force ||
      isMemoryCardEmpty(existing) ||
      (totalCount > 0 && totalCount - covered >= REFRESH_THRESHOLD)

    // 风格锚点：本地刷新（便宜，每次都做，保持新鲜）
    if (pool.length > 0) {
      const anchors = this.extractStyleAnchors(pool)
      if (anchors.length > 0) existing.styleAnchors = anchors
    }

    if (!needRefresh) {
      this.saveCard(existing)
      return existing
    }

    // 取较大窗口用于摘要
    let batch = pool
    try {
      const res = await chatService.getLatestMessages(id, SUMMARY_BATCH)
      if (res.success && Array.isArray(res.messages) && res.messages.length > 0) {
        batch = res.messages
      }
    } catch {
      /* 用 pool 兜底 */
    }
    if (batch.length === 0) {
      this.saveCard(existing)
      return existing
    }

    const voiceResolver = (m: Message): string | undefined => {
      if (m.localType !== 34) return undefined
      try {
        return chatService.getCachedTranscript(id, String(m.localId), Number(m.createTime) || undefined)
      } catch {
        return undefined
      }
    }
    const transcript = buildTranscript(batch, peerDisplayName, true, voiceResolver)
    const priorSections = MEMORY_SECTIONS.map((s) => {
      const body = existing.sections[s.key]
      return body ? `【${s.title}】（已有，请在此基础上更新合并）：${body}` : ''
    }).filter(Boolean).join('\n')

    const userPrompt =
      (priorSections ? `已有记忆卡内容：\n${priorSections}\n\n` : '') +
      `下面是我（"我"）和「${peerDisplayName}」（对方）的聊天记录（从早到晚）：\n\n${transcript}\n\n` +
      `请阅读后更新记忆卡，严格按指定 JSON 返回。`

    const scenario = getScenario(String(this.config.get('aiReplyScenario') || 'dating'))
    try {
      const { content } = await callAi({
        ...ai,
        messages: [
          { role: 'system', content: buildMemoryExtractSystemPrompt(scenario) },
          { role: 'user', content: userPrompt }
        ],
        timeoutMs: 60_000,
        maxTokens: Math.min(ai.maxTokens, 1200),
        temperature: 0.4
      })
      const parsed = parseMemorySections(content)
      let wrote = false
      if (parsed) {
        for (const k of MEMORY_SECTION_KEYS) {
          const v = parsed.sections[k]
          if (typeof v === 'string') {
            const def = MEMORY_SECTIONS.find((s) => s.key === k)!
            const trimmed = trimSectionToBudget(v, def.budget)
            existing.sections[k] = trimmed
            if (trimmed) wrote = true
          }
        }
        if (parsed.relationshipStage) existing.relationshipStage = parsed.relationshipStage
      }
      // 仅当真正抽取到内容时才推进水位线；否则保持原值，下次会重试（避免"空卡却标记已学习"）
      if (wrote) {
        existing.coveredMessageCount = totalCount || covered
        existing.lastCreateTime = Number(batch[batch.length - 1]?.createTime) || existing.lastCreateTime
      }
      this.saveCard(existing)
      return existing
    } catch {
      // 抽取失败也返回已有卡（含刚刷新的锚点）；不推进水位线，下次重试
      this.saveCard(existing)
      return existing
    }
  }

  /** 强制重建：清空旧卡后重新抽取 */
  async rebuildCard(sessionId: string, peerDisplayName: string, ai: AiModelConfig): Promise<MemoryCard> {
    const id = String(sessionId || '').trim()
    // 清空
    const all = { ...((this.config.get('contactMemories') as Record<string, unknown>) || {}) }
    delete all[id]
    this.config.set('contactMemories', all)
    let pool: Message[] = []
    try {
      const res = await chatService.getLatestMessages(id, SUMMARY_BATCH)
      if (res.success && Array.isArray(res.messages)) pool = res.messages
    } catch {
      /* ignore */
    }
    return this.ensureCard(id, peerDisplayName, pool, ai, true)
  }

  /**
   * dream 整理：对已有记忆卡做"精简 / 合并同类 / 删除过时"，不重读全部历史。
   * 成本低（只把卡片喂回 AI）。仅当卡片非空时才执行。
   * @returns 是否实际整理过
   */
  async consolidateCard(sessionId: string, ai: AiModelConfig): Promise<boolean> {
    const id = String(sessionId || '').trim()
    if (!id) return false
    const card = this.getCard(id)
    if (isMemoryCardEmpty(card)) return false

    const sectionsText = MEMORY_SECTIONS.map((s) => {
      const body = card.sections[s.key]
      return body ? `【${s.title}】（上限${s.budget}字）：${body}` : ''
    }).filter(Boolean).join('\n')
    if (!sectionsText) return false

    const system = `你是记忆整理助手。任务：把一张已有的关系记忆卡整理得更精炼——合并重复、删除过时或自相矛盾、把啰嗦的表达压缩，但**不要丢失对未来沟通有用的关键信息**，也不要凭空新增。每章不超过其字数上限。`
    const user =
      `现有记忆卡：\n${sectionsText}\n\n` +
      `请整理后严格按此 JSON 返回（只整理，不新增臆测）：\n` +
      `{"sections":{${MEMORY_SECTIONS.map((s) => `"${s.key}":"…"`).join(',')}}}`

    try {
      const { content } = await callAi({
        ...ai,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user }
        ],
        timeoutMs: 45_000,
        maxTokens: Math.min(ai.maxTokens, 700),
        temperature: 0.2
      })
      const parsed = parseMemorySections(content)
      if (!parsed) return false
      for (const k of MEMORY_SECTION_KEYS) {
        const v = parsed.sections[k]
        if (typeof v === 'string') {
          const def = MEMORY_SECTIONS.find((s) => s.key === k)!
          card.sections[k] = trimSectionToBudget(v, def.budget)
        }
      }
      this.saveCard(card)
      return true
    } catch {
      return false
    }
  }
}

export const memoryService = new MemoryService()
export { formatMessageContent }
