/**
 * 回复生成服务（ReplyService）—— L3 编排 + L4/L6 两段式生成。
 *
 * 流程：
 * 1. 拉历史池（含最近窗口 + 更早历史用于 RAG）
 * 2. 确保记忆卡（记忆层，必要时增量更新）
 * 3. RAG 召回窗口外的相关历史
 * 4. 时间感知判定模式（回复/破冰/跟进）
 * 5. 组装缓存友好的 prompt（固定 system + 稳定前缀 + 变动后缀）
 * 6. 两段式生成（analysis 草稿 + 候选成品），解析 + 缓存统计
 *
 * 隐私：仅访问本地数据库与用户自配 AI，不经第三方。
 */
import { ConfigService } from '../config'
import { chatService, type Message } from '../chatService'
import { callAi } from './aiClient'
import { memoryService, type AiModelConfig } from './memoryService'
import { CRITIC_SYSTEM_PROMPT, REFINE_SYSTEM_PROMPT, buildReplySystemPrompt } from './prompts'
import { parseCandidates, parseCriticResult, parsePeerRead } from './parsers'
import { renderMemoryCardForPrompt, isMemoryCardEmpty } from './memoryCard'
import { retrieveRelevant } from './retrieval'
import {
  buildTranscript,
  formatMessageContent,
  formatElapsed,
  looksLikeWxid,
  toMs
} from './messageFormat'
import {
  computeRelationshipState,
  renderRelationshipForPrompt,
  buildStrategyGuidance,
  type RelationshipStage
} from './relationshipState'
import { analyzeEffectiveness, renderEffectivenessForPrompt } from './effectivenessAnalysis'
import { getScenario } from './scenarios'
import { libraryService } from './libraryService'
import {
  REVIEW_SYSTEM_PROMPT,
  buildReviewUserPrompt,
  buildLocalFallbackReport,
  parseReviewReport,
  type ReviewReport
} from './reviewReport'

export type ReplyMode = 'reply' | 'icebreaker' | 'followup'

export interface ReplyCandidate {
  style: string
  reply: string
  reasoning: string
}

export interface GenerateReplyResult {
  success: boolean
  message: string
  candidates?: ReplyCandidate[]
  /** 对方潜台词解读（读心，可选） */
  peerRead?: string
  contextCount?: number
  relevantCount?: number
  mode?: ReplyMode
  lastMessageIsMine?: boolean
  sinceLastText?: string
  memoryUsed?: boolean
  cacheHitRate?: number
  promptTokens?: number
  completionTokens?: number
  /** 最佳发送时机建议（本地推算，可选） */
  bestTimeHint?: string
  relationship?: {
    stage: string
    temperature: number
    momentum: string
    lastInitiator: string
    riskFlags: string[]
  }
  effectiveness?: {
    effectiveCount: number
    ineffectiveCount: number
    ignoredRate: number
  }
}

const RETRIEVAL_POOL_SIZE = 600
const DEFAULT_CONTEXT_LIMIT = 60
const DAY_MS = 24 * 60 * 60 * 1000

class ReplyService {
  private get config(): ConfigService {
    return ConfigService.getInstance()
  }

  /** 投机预生成缓存：按 sessionId 存最近一次预生成结果 + 触发时的消息签名 */
  private specCache = new Map<string, { signature: string; result: GenerateReplyResult; at: number }>()
  /** 正在进行的预生成（去重） */
  private specInFlight = new Map<string, Promise<void>>()
  private static readonly SPEC_TTL_MS = 5 * 60 * 1000

  /** 复用 insight 的共享 AI 模型配置（用户自配） */
  private getAiConfig(): AiModelConfig {
    const apiBaseUrl = String(
      this.config.get('aiModelApiBaseUrl') || this.config.get('aiInsightApiBaseUrl') || ''
    ).trim()
    const apiKey = String(
      this.config.get('aiModelApiKey') || this.config.get('aiInsightApiKey') || ''
    ).trim()
    const model = String(
      this.config.get('aiModelApiModel') || this.config.get('aiInsightApiModel') || 'gpt-4o-mini'
    ).trim() || 'gpt-4o-mini'
    const rawMax = Number(this.config.get('aiModelApiMaxTokens'))
    const maxTokens = Number.isFinite(rawMax) && rawMax > 0 ? Math.floor(rawMax) : 1024
    return { apiBaseUrl, apiKey, model, maxTokens }
  }

  /**
   * 辅助模型配置（记忆抽取/整理/成效等非关键任务）。
   * 复用主力的 base/key，仅 model 可单独配置（省钱）；未配则回退主力模型。
   */
  private getAuxAiConfig(): AiModelConfig {
    const main = this.getAiConfig()
    const aux = String(this.config.get('aiReplyAuxModel') || '').trim()
    return aux ? { ...main, model: aux } : main
  }

  private async resolveDisplayName(sessionId: string, fallback?: string): Promise<string> {
    const fb = String(fallback || '').trim()
    if (fb && !looksLikeWxid(fb)) return fb
    try {
      const contact = await chatService.getContactAvatar(sessionId)
      const name = String(contact?.displayName || '').trim()
      if (name && !looksLikeWxid(name)) return name
    } catch {
      /* ignore */
    }
    return fb || sessionId
  }

  /**
   * 生成入口：优先命中投机预生成缓存（秒出），否则实时生成。
   */
  async generate(params: {
    sessionId?: string
    peerDisplayName?: string
    contextLimit?: number
  }): Promise<GenerateReplyResult> {
    const sessionId = String(params?.sessionId || '').trim()
    if (sessionId) {
      const sig = await this.latestSignature(sessionId)
      const cached = this.specCache.get(sessionId)
      if (cached && cached.signature === sig && Date.now() - cached.at < ReplyService.SPEC_TTL_MS) {
        this.specCache.delete(sessionId) // 用过即弃，避免重复采纳同一批
        return cached.result
      }
    }
    return this.generateInternal(params)
  }

  /**
   * 投机预生成：进会话 / 对方来新消息时后台静默调用。
   * 若签名未变且已有缓存则跳过；结果存入 specCache，供下次 generate 秒取。
   */
  async prewarm(params: { sessionId?: string; peerDisplayName?: string }): Promise<void> {
    const sessionId = String(params?.sessionId || '').trim()
    if (!sessionId) return
    const ai = this.getAiConfig()
    if (!ai.apiBaseUrl || !ai.apiKey) return
    if (this.specInFlight.has(sessionId)) return

    const sig = await this.latestSignature(sessionId)
    const cached = this.specCache.get(sessionId)
    if (cached && cached.signature === sig && Date.now() - cached.at < ReplyService.SPEC_TTL_MS) return

    const task = (async () => {
      try {
        const result = await this.generateInternal({ sessionId, peerDisplayName: params?.peerDisplayName })
        if (result.success) {
          this.specCache.set(sessionId, { signature: sig, result, at: Date.now() })
        }
      } catch {
        /* 预生成失败静默 */
      } finally {
        this.specInFlight.delete(sessionId)
      }
    })()
    this.specInFlight.set(sessionId, task)
  }

  /** 取会话最新一条消息的签名（用于判断预生成是否仍然有效） */
  private async latestSignature(sessionId: string): Promise<string> {
    try {
      const r = await chatService.getLatestMessages(sessionId, 1)
      const m = r.success && Array.isArray(r.messages) && r.messages.length > 0 ? r.messages[r.messages.length - 1] : null
      return m ? `${m.localId}:${m.createTime}` : 'empty'
    } catch {
      return 'err'
    }
  }

  private async generateInternal(params: {
    sessionId?: string
    peerDisplayName?: string
    contextLimit?: number
  }): Promise<GenerateReplyResult> {
    const ai = this.getAiConfig()
    if (!ai.apiBaseUrl || !ai.apiKey) {
      return { success: false, message: '请先在设置中填写通用 AI 模型配置（API 地址和 Key）' }
    }

    const sessionId = String(params?.sessionId || '').trim()
    if (!sessionId) return { success: false, message: '缺少会话标识' }

    const contextLimit = Math.min(2000, Math.max(10, Math.floor(Number(params?.contextLimit) || DEFAULT_CONTEXT_LIMIT)))

    // 1. 拉历史池
    let pool: Message[] = []
    try {
      const conn = await chatService.connect()
      if (!conn.success) return { success: false, message: `数据库连接失败：${conn.error || '未知错误'}` }
      const r = await chatService.getLatestMessages(sessionId, RETRIEVAL_POOL_SIZE)
      if (r.success && Array.isArray(r.messages)) pool = r.messages
    } catch (e) {
      return { success: false, message: `拉取聊天记录失败：${(e as Error).message}` }
    }
    if (pool.length === 0) return { success: false, message: '当前会话没有可用于分析的聊天记录' }

    const contextMessages = pool.slice(-contextLimit)
    const peerDisplayName = await this.resolveDisplayName(sessionId, params?.peerDisplayName)

    // 1.5 语音处理：
    //   (a) 进阶——若开启「生成前自动补转写」，把最近窗口里对方发的、未转写的语音补转写（限量）
    //   (b) 基础——格式化时用缓存转写（voiceResolver）
    await this.maybeBatchTranscribe(sessionId, contextMessages)
    const voiceResolver = (m: Message): string | undefined => {
      if (m.localType !== 34) return undefined
      try {
        return chatService.getCachedTranscript(sessionId, String(m.localId), Number(m.createTime) || undefined)
      } catch {
        return undefined
      }
    }

    const contextText = buildTranscript(contextMessages, peerDisplayName, true, voiceResolver)
    if (!contextText) return { success: false, message: '无法从聊天记录中提取有效上下文' }

    // 2. 记忆卡（必要时增量更新）—— 用辅助模型，省钱
    const card = await memoryService.ensureCard(sessionId, peerDisplayName, pool, this.getAuxAiConfig())
    const memoryText = renderMemoryCardForPrompt(card, peerDisplayName)
    const memoryUsed = !isMemoryCardEmpty(card)

    // 2.5 关系状态机（本地推算；stage 沿用记忆卡里 AI 校准的值）
    const relationship = computeRelationshipState(pool, (card.relationshipStage || '未知') as RelationshipStage)
    const relationshipText = renderRelationshipForPrompt(relationship)

    // 2.6 回溯成效分析（本地，WeFlow 独有）：对方对哪类话术反应好/差
    const effectiveness = analyzeEffectiveness(pool)
    const effectivenessText = renderEffectivenessForPrompt(effectiveness)

    // 3. 时间感知
    const lastMessage = contextMessages[contextMessages.length - 1]
    const lastMessageIsMine = lastMessage?.isSend === 1
    const lastMs = lastMessage ? toMs(Number(lastMessage.createTime) || 0) : 0
    const sinceMs = lastMs > 0 ? Math.max(0, Date.now() - lastMs) : 0
    const sinceLastText = formatElapsed(sinceMs)
    const lastPeerMessage = [...contextMessages].reverse().find((m) => m.isSend !== 1)
    const lastPeerText = lastPeerMessage ? formatMessageContent(lastPeerMessage, voiceResolver) : ''

    let mode: ReplyMode
    if (!lastMessageIsMine) mode = 'reply'
    else if (sinceMs >= DAY_MS) mode = 'icebreaker'
    else mode = 'followup'

    const modeGuidance =
      mode === 'reply'
        ? `现在是【回复】场景：对方刚发了消息（距今 ${sinceLastText}），在等我接话。`
        : mode === 'icebreaker'
          ? `现在是【破冰】场景：上一条是我发的，对方已经 ${sinceLastText} 没回了。别催、别质问、别显得在意，找个轻松自然的新由头重新搭上话，给对方一个好接的台阶。`
          : `现在是【跟进】场景：上一条是我发的，才过了 ${sinceLastText}，对方大概还没看。补一句让对话更好接的话就行，千万别像在催。`

    // 4. RAG 召回（窗口外）
    const queryText = [lastPeerText, ...contextMessages.slice(-4).map((m) => formatMessageContent(m, voiceResolver))]
      .filter(Boolean)
      .join(' ')
    const earlier = pool.slice(0, Math.max(0, pool.length - contextLimit))
    const relevant = retrieveRelevant(
      earlier.map((m) => ({ item: m, text: formatMessageContent(m, voiceResolver) })),
      queryText,
      6
    )
    const relevantText = relevant.length > 0 ? buildTranscript(relevant, peerDisplayName, false, voiceResolver) : ''

    // 5. 备注（知识库，沿用 insightService 的 contactReplyNotes）
    const notes = this.getContactNotes(sessionId)
    const noteText = notes.map((n, i) => `${i + 1}. ${n}`).join('\n')

    // 5.5 销售场景：按对方最新一句召回最相关的"异议应对"（本地匹配，零成本）
    let objectionText = ''
    if (String(this.config.get('aiReplyScenario') || 'dating') === 'sales' && lastPeerText) {
      try {
        const matched = libraryService.matchObjections(lastPeerText, 2)
        if (matched.length > 0) {
          objectionText = matched.map((o) => `- 当客户说「${o.objection}」时，可参考：${o.response}`).join('\n')
        }
      } catch {
        /* 异议库匹配失败不影响生成 */
      }
    }

    // 6. 组装缓存友好 prompt：稳定前缀（记忆/关系/相关历史/最近记录）+ 变动后缀（场景/最新话/备注/策略）
    const strategyText = buildStrategyGuidance(relationship, mode)
    let userPrompt = ''
    if (memoryText) userPrompt += `${memoryText}\n\n`
    if (relationshipText) userPrompt += `${relationshipText}\n\n`
    if (effectivenessText) userPrompt += `${effectivenessText}\n\n`
    if (relevantText) {
      userPrompt += `【可能相关的久远历史片段（检索得到，未必都相关）】\n${relevantText}\n\n`
    }
    userPrompt += `【最近聊天记录】（从早到晚，"我"=我本人，"${peerDisplayName}"=对方）：\n${contextText}\n\n`
    userPrompt += `——以上是背景，以下是本次任务——\n\n${modeGuidance}\n`
    if (mode === 'reply' && lastPeerText) userPrompt += `对方最后说的是：「${lastPeerText}」\n`
    if (noteText) {
      userPrompt += `\n关于对方我还知道这些（私下整理，别直接复述，只用来把握分寸和找钩子）：\n${noteText}\n`
    }
    if (objectionText) {
      userPrompt += `\n我积累的异议应对参考（仅供参考，结合当前语境灵活运用，别生硬套用）：\n${objectionText}\n`
    }
    if (strategyText) userPrompt += `\n${strategyText}\n`
    userPrompt += `\n请先 <analysis> 推理局势，再给我 3 条走向不同的候选（稳妥/幽默/进攻），按指定 JSON 返回。`

    try {
      const scenario = getScenario(String(this.config.get('aiReplyScenario') || 'dating'))
      const { content, usage } = await callAi({
        ...ai,
        messages: [
          { role: 'system', content: buildReplySystemPrompt(scenario) },
          { role: 'user', content: userPrompt }
        ],
        timeoutMs: 60_000,
        maxTokens: Math.min(ai.maxTokens, 1200),
        temperature: 0.9
      })
      const candidates = parseCandidates(content)
      if (candidates.length === 0) return { success: false, message: '模型未返回有效回复' }
      const peerRead = parsePeerRead(content)

      // critic 自评精修：对候选打分、择优置顶、轻润色（可关闭）
      let extraPromptTokens = 0
      if (this.config.get('aiReplyCriticEnabled') === true && candidates.length > 1) {
        try {
          await this.applyCritic(ai, candidates, contextText, peerDisplayName).then((t) => { extraPromptTokens = t })
        } catch {
          /* critic 失败不影响主流程 */
        }
      }

      const cacheTotal = usage.cacheHitTokens + usage.cacheMissTokens
      const cacheHitRate = cacheTotal > 0 ? Math.round((usage.cacheHitTokens / cacheTotal) * 100) : 0
      return {
        success: true,
        message: '生成成功',
        candidates,
        peerRead,
        contextCount: contextMessages.length,
        relevantCount: relevant.length,
        mode,
        lastMessageIsMine,
        sinceLastText,
        memoryUsed,
        cacheHitRate,
        promptTokens: usage.promptTokens + extraPromptTokens,
        completionTokens: usage.completionTokens,
        bestTimeHint: relationship.bestTimeHint,
        relationship: {
          stage: relationship.stage,
          temperature: relationship.temperature,
          momentum: relationship.momentum,
          lastInitiator: relationship.lastInitiator,
          riskFlags: relationship.riskFlags
        },
        effectiveness: {
          effectiveCount: effectiveness.effectiveSamples.length,
          ineffectiveCount: effectiveness.ineffectiveSamples.length,
          ignoredRate: effectiveness.stats.ignoredRate
        }
      }
    } catch (e) {
      return { success: false, message: `生成失败：${(e as Error).message}` }
    }
  }

  /**
   * 一键风格微调：对选中的那条做定向改写（更短/更走心/更撩/加个梗等），
   * 不重新生成多候选，省 token、快。返回单条改写文本。
   */
  async refineReply(params: {
    sessionId?: string
    baseText?: string
    instruction?: string
  }): Promise<{ success: boolean; reply?: string; message?: string }> {
    const ai = this.getAiConfig()
    if (!ai.apiBaseUrl || !ai.apiKey) {
      return { success: false, message: '请先在设置中填写通用 AI 模型配置（API 地址和 Key）' }
    }
    const sessionId = String(params?.sessionId || '').trim()
    const baseText = String(params?.baseText || '').trim()
    const instruction = String(params?.instruction || '').trim()
    if (!baseText) return { success: false, message: '缺少待改写的内容' }
    if (!instruction) return { success: false, message: '缺少改写要求' }

    // 取一小段最近上下文，帮助改写贴合语境（失败不致命）
    let ctxTail = ''
    let peerDisplayName = ''
    try {
      if (sessionId) {
        peerDisplayName = await this.resolveDisplayName(sessionId)
        const r = await chatService.getLatestMessages(sessionId, 12)
        if (r.success && Array.isArray(r.messages) && r.messages.length > 0) {
          const voiceResolver = (m: Message): string | undefined => {
            if (m.localType !== 34) return undefined
            try {
              return chatService.getCachedTranscript(sessionId, String(m.localId), Number(m.createTime) || undefined)
            } catch {
              return undefined
            }
          }
          ctxTail = buildTranscript(r.messages, peerDisplayName || '对方', true, voiceResolver)
        }
      }
    } catch {
      /* 上下文可选 */
    }

    const userParts: string[] = []
    if (ctxTail) {
      userParts.push(`聊天背景（最近片段，"我"=我本人${peerDisplayName ? `，"${peerDisplayName}"=对方` : ''}）：\n${ctxTail}`)
    }
    userParts.push(`我准备发的这条：「${baseText}」`)
    userParts.push(`改写要求：${instruction}`)
    userParts.push('请直接给出改写后的这一条消息正文。')

    try {
      const { content } = await callAi({
        ...ai,
        messages: [
          { role: 'system', content: REFINE_SYSTEM_PROMPT },
          { role: 'user', content: userParts.join('\n\n') }
        ],
        timeoutMs: 30_000,
        maxTokens: Math.min(ai.maxTokens, 300),
        temperature: 0.85
      })
      const reply = String(content || '')
        .trim()
        .replace(/^```[a-z]*\n?/i, '')
        .replace(/```$/i, '')
        .replace(/^["'「『]+|["'」』]+$/g, '')
        .trim()
      if (!reply) return { success: false, message: '改写失败，请重试' }
      return { success: true, reply }
    } catch (e) {
      return { success: false, message: `改写失败：${(e as Error).message}` }
    }
  }

  private getContactNotes(sessionId: string): string[] {    const all = this.config.get('contactReplyNotes') as Record<string, Array<{ text: string }>> | undefined
    const list = all && typeof all === 'object' ? all[sessionId] : undefined
    if (!Array.isArray(list)) return []
    return list.map((n) => String(n?.text || '').trim()).filter(Boolean)
  }

  /**
   * critic 自评精修：让模型给候选打分，把最佳的置顶并轻润色。
   * 原地修改 candidates；返回本次额外消耗的 prompt token 数。
   */
  private async applyCritic(
    ai: AiModelConfig,
    candidates: ReplyCandidate[],
    contextText: string,
    peerDisplayName: string
  ): Promise<number> {
    const list = candidates
      .map((c, i) => `${i}. [${c.style}] ${c.reply}`)
      .join('\n')
    // 只取最近一段上下文，避免 critic 调用过大
    const ctxTail = contextText.length > 1500 ? contextText.slice(-1500) : contextText
    const user =
      `聊天背景（最近片段，"我"=我本人，"${peerDisplayName}"=对方）：\n${ctxTail}\n\n` +
      `候选消息：\n${list}\n\n` +
      `请按指定 JSON 给每条打分并选出最佳。`

    const { content, usage } = await callAi({
      ...ai,
      messages: [
        { role: 'system', content: CRITIC_SYSTEM_PROMPT },
        { role: 'user', content: user }
      ],
      timeoutMs: 30_000,
      maxTokens: Math.min(ai.maxTokens, 500),
      temperature: 0.2
    })
    const critic = parseCriticResult(content)
    if (!critic) return usage.promptTokens

    // 给每条附加综合分（供潜在展示）
    const weighted = (s: { natural: number; tone: number; like_me: number; effect: number }): number =>
      s.natural * 0.35 + s.tone * 0.3 + s.like_me * 0.2 + s.effect * 0.15
    if (critic.scores.length === candidates.length) {
      const order = candidates
        .map((c, i) => ({ c, i, score: weighted(critic.scores[i]) }))
        .sort((a, b) => b.score - a.score)
      const reordered = order.map((o) => o.c)
      // 应用润色到最佳条
      if (critic.polished && reordered[0]) {
        reordered[0] = { ...reordered[0], reply: critic.polished }
      }
      candidates.splice(0, candidates.length, ...reordered)
    } else if (critic.best > 0 && critic.best < candidates.length) {
      // 分数数量对不上时，至少把 best 置顶
      const [best] = candidates.splice(critic.best, 1)
      if (critic.polished) best.reply = critic.polished
      candidates.unshift(best)
    } else if (critic.polished && candidates[0]) {
      candidates[0] = { ...candidates[0], reply: critic.polished }
    }
    return usage.promptTokens
  }

  /**
   * 生成前批量补转写：把最近窗口里「对方发的、未缓存转写」的语音补转写（限量）。
   * 受配置 aiReplyAutoTranscribe 控制；失败静默（不阻塞生成）。
   */
  private async maybeBatchTranscribe(sessionId: string, contextMessages: Message[]): Promise<void> {
    if (this.config.get('aiReplyAutoTranscribe') !== true) return
    const limit = Math.max(1, Math.min(20, Number(this.config.get('aiReplyAutoTranscribeLimit')) || 8))

    // 候选：对方发的、localType 34、未缓存转写、有 localId/createTime 的语音；取最近的若干条
    const candidates: Message[] = []
    for (let i = contextMessages.length - 1; i >= 0 && candidates.length < limit; i--) {
      const m = contextMessages[i]
      if (m.localType !== 34 || m.isSend === 1) continue
      const localId = Number(m.localId) || 0
      const createTime = Number(m.createTime) || 0
      if (!localId || !createTime) continue
      try {
        if (chatService.getCachedTranscript(sessionId, String(localId), createTime)) continue
      } catch {
        /* ignore */
      }
      candidates.push(m)
    }
    if (candidates.length === 0) return

    // 并发受限地转写（getVoiceTranscript 内部会写入缓存）
    const CONCURRENCY = 2
    let idx = 0
    const worker = async (): Promise<void> => {
      while (idx < candidates.length) {
        const m = candidates[idx++]
        try {
          await chatService.getVoiceTranscript(
            sessionId,
            String(m.localId),
            Number(m.createTime) || undefined,
            undefined,
            String(m.senderUsername || '') || undefined
          )
        } catch {
          /* 单条失败忽略 */
        }
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length) }, () => worker()))
    } catch {
      /* 整体失败忽略，不阻塞生成 */
    }
  }

  /** 强制重建某联系人的记忆卡（供 UI「重建」入口） */
  async rebuildMemory(sessionId: string, peerDisplayName?: string): Promise<{ success: boolean; error?: string }> {
    const ai = this.getAuxAiConfig()
    if (!ai.apiBaseUrl || !ai.apiKey) {
      return { success: false, error: '请先在设置中填写通用 AI 模型配置（API 地址和 Key）' }
    }
    const id = String(sessionId || '').trim()
    if (!id) return { success: false, error: '缺少会话标识' }
    try {
      const name = await this.resolveDisplayName(id, peerDisplayName)
      await memoryService.rebuildCard(id, name, ai)
      return { success: true }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }

  /** dream 整理某联系人的记忆卡（精简/合并/去重） */
  async consolidateMemory(sessionId: string): Promise<boolean> {
    const ai = this.getAuxAiConfig()
    if (!ai.apiBaseUrl || !ai.apiKey) return false
    const id = String(sessionId || '').trim()
    if (!id) return false
    try {
      return await memoryService.consolidateCard(id, ai)
    } catch {
      return false
    }
  }

  /** 独立的成效分析（供 UI 看板，不生成回复） */
  async analyzeContactEffectiveness(sessionId: string): Promise<{
    success: boolean
    effectiveSamples: string[]
    ineffectiveSamples: string[]
    stats: { analyzed: number; ignoredRate: number; avgPeerDelayMin: number | null }
    relationship?: { stage: string; temperature: number; momentum: string; lastInitiator: string; riskFlags: string[] }
    error?: string
  }> {
    const id = String(sessionId || '').trim()
    if (!id) return { success: false, effectiveSamples: [], ineffectiveSamples: [], stats: { analyzed: 0, ignoredRate: 0, avgPeerDelayMin: null }, error: '缺少会话标识' }
    try {
      const conn = await chatService.connect()
      if (!conn.success) {
        return { success: false, effectiveSamples: [], ineffectiveSamples: [], stats: { analyzed: 0, ignoredRate: 0, avgPeerDelayMin: null }, error: conn.error || '数据库连接失败' }
      }
      const r = await chatService.getLatestMessages(id, RETRIEVAL_POOL_SIZE)
      const pool = r.success && Array.isArray(r.messages) ? r.messages : []
      const report = analyzeEffectiveness(pool)
      const card = memoryService.getCard(id)
      const rel = computeRelationshipState(pool, (card.relationshipStage || '未知') as RelationshipStage)
      return {
        success: true,
        effectiveSamples: report.effectiveSamples,
        ineffectiveSamples: report.ineffectiveSamples,
        stats: report.stats,
        relationship: {
          stage: rel.stage,
          temperature: rel.temperature,
          momentum: rel.momentum,
          lastInitiator: rel.lastInitiator,
          riskFlags: rel.riskFlags
        }
      }
    } catch (e) {
      return { success: false, effectiveSamples: [], ineffectiveSamples: [], stats: { analyzed: 0, ignoredRate: 0, avgPeerDelayMin: null }, error: String(e) }
    }
  }

  /**
   * 生成聊天复盘报告（Phase 8）：结合关系状态 + 成效 + 记忆卡 + 最近片段，
   * 用主力模型润色成可读复盘；AI 不可用或失败时回退纯本地拼装。
   */
  async generateReviewReport(sessionId: string, peerDisplayName?: string): Promise<{
    success: boolean
    report?: ReviewReport
    aiUsed?: boolean
    error?: string
  }> {
    const id = String(sessionId || '').trim()
    if (!id) return { success: false, error: '缺少会话标识' }
    try {
      const conn = await chatService.connect()
      if (!conn.success) return { success: false, error: conn.error || '数据库连接失败' }
      const r = await chatService.getLatestMessages(id, RETRIEVAL_POOL_SIZE)
      const pool: Message[] = r.success && Array.isArray(r.messages) ? r.messages : []
      if (pool.length < 4) return { success: false, error: '聊天记录太少，暂时无法生成复盘' }

      const name = await this.resolveDisplayName(id, peerDisplayName)
      const card = memoryService.getCard(id)
      const relationship = computeRelationshipState(pool, (card.relationshipStage || '未知') as RelationshipStage)
      const effectiveness = analyzeEffectiveness(pool)
      const voiceResolver = (m: Message): string | undefined => {
        if (m.localType !== 34) return undefined
        try {
          return chatService.getCachedTranscript(id, String(m.localId), Number(m.createTime) || undefined)
        } catch {
          return undefined
        }
      }
      const recentTranscript = buildTranscript(pool.slice(-40), name, false, voiceResolver)

      const input = { peerDisplayName: name, relationship, effectiveness, card, recentTranscript }
      const fallback = buildLocalFallbackReport(input)

      const ai = this.getAiConfig()
      if (!ai.apiBaseUrl || !ai.apiKey) {
        // 没配 AI：直接给本地兜底复盘（仍然有价值）
        return { success: true, report: fallback, aiUsed: false }
      }

      try {
        const { content } = await callAi({
          ...ai,
          messages: [
            { role: 'system', content: REVIEW_SYSTEM_PROMPT },
            { role: 'user', content: buildReviewUserPrompt(input) }
          ],
          timeoutMs: 60_000,
          maxTokens: Math.min(ai.maxTokens, 900),
          temperature: 0.6
        })
        const report = parseReviewReport(content, fallback)
        return { success: true, report, aiUsed: true }
      } catch {
        return { success: true, report: fallback, aiUsed: false }
      }
    } catch (e) {
      return { success: false, error: String(e) }
    }
  }
}

export const replyService = new ReplyService()
