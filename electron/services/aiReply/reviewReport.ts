/**
 * 聊天复盘报告（Review Report）—— Phase 8
 *
 * 选一个联系人，一键生成一份「关系复盘」：当前阶段、热度趋势、话题偏好、
 * 哪类话术 TA 接得住 / 哪类冷场、关键转折、下一步建议。
 *
 * 数据来源全部是 WeFlow 独有的本地完整历史：
 * - 关系状态机（relationshipState）：阶段/热度/趋势/风险/最佳时机（本地，零成本）
 * - 回溯成效分析（effectivenessAnalysis）：有效/无效话术（本地，零成本）
 * - 记忆卡（memoryCard）：画像/偏好/未尽事宜
 * 这些结构化信号 + 最近聊天片段一起，交给主力模型润色成一段「可读、可截图」的复盘。
 *
 * 一次 AI 调用（可关闭走纯本地拼装），不显著增加成本。
 */
import type { Message } from '../chatService'
import type { RelationshipState } from './relationshipState'
import type { EffectivenessReport } from './effectivenessAnalysis'
import type { MemoryCard } from './memoryCard'

export interface ReviewReportInput {
  peerDisplayName: string
  relationship: RelationshipState
  effectiveness: EffectivenessReport
  card: MemoryCard
  /** 最近聊天片段（已格式化文本，用于让模型抓话题与转折） */
  recentTranscript: string
}

/** 复盘报告的结构化结果（既能给 UI 分块展示，也能整体当文章读） */
export interface ReviewReport {
  /** 一句话总览（关系此刻的状态） */
  headline: string
  /** 当前阶段 + 热度 + 趋势的可读描述 */
  statusLine: string
  /** 话题偏好 / 聊得来的点 */
  topics: string[]
  /** 对 TA 有效的话术特征 */
  whatWorks: string[]
  /** 对 TA 无效 / 踩雷的点 */
  whatFails: string[]
  /** 风险与提醒 */
  risks: string[]
  /** 下一步建议（最关键，可执行） */
  nextSteps: string[]
}

/** 构造交给模型的复盘 system prompt */
export const REVIEW_SYSTEM_PROMPT = `你是「我」的私人关系军师。我会给你关于"我"和某个人的结构化分析数据（关系阶段、热度趋势、对TA有效/无效的话术、长期记忆画像）以及最近的聊天片段。
请基于这些**真实数据**，写一份简洁、犀利、可执行的关系复盘。不要空话套话，不要列举显而易见的废话，要像一个懂行的朋友帮我"看清局势 + 指条明路"。

严格只输出一个 JSON 对象（不要解释、不要 Markdown、不要代码块）：
{
  "headline": "一句话总览此刻的关系状态，点出关键",
  "statusLine": "用一句话说清当前阶段、热度高低、在升温还是降温",
  "topics": ["你俩聊得来的话题/共鸣点，2-4条，没有就空数组"],
  "whatWorks": ["对TA明显有效的沟通方式/话术特征，结合数据，2-4条"],
  "whatFails": ["对TA无效或容易踩雷的点，2-3条，没有就空数组"],
  "risks": ["当前需要警惕的风险，如冷却/不对等/有未回的坑，1-3条"],
  "nextSteps": ["接下来该怎么做，具体可执行，2-4条，这是最重要的部分"]
}`

/** 把结构化输入拼成给模型的 user prompt */
export function buildReviewUserPrompt(input: ReviewReportInput): string {
  const { peerDisplayName, relationship, effectiveness, card, recentTranscript } = input
  const parts: string[] = []
  parts.push(`分析对象：${peerDisplayName}`)

  // 关系状态
  const relLines: string[] = ['【关系状态（本地推算）】']
  if (relationship.stage && relationship.stage !== '未知') relLines.push(`- 阶段：${relationship.stage}`)
  relLines.push(`- 热度：${relationship.temperature}/100（${relationship.momentum}）`)
  if (relationship.lastInitiator !== 'unknown') {
    relLines.push(`- 最近更主动：${relationship.lastInitiator === 'me' ? '我' : '对方'}`)
  }
  if (relationship.stats.avgPeerReplyDelayMin !== null) {
    relLines.push(`- 对方平均回复延迟：${Math.round(relationship.stats.avgPeerReplyDelayMin)} 分钟`)
  }
  if (relationship.bestTimeHint) relLines.push(`- 时机：${relationship.bestTimeHint}`)
  if (relationship.riskFlags.length > 0) relLines.push(`- 风险：${relationship.riskFlags.join('；')}`)
  parts.push(relLines.join('\n'))

  // 成效
  if (effectiveness.effectiveSamples.length > 0 || effectiveness.ineffectiveSamples.length > 0) {
    const effLines: string[] = ['【话术成效（真实回溯数据）】']
    if (effectiveness.effectiveSamples.length > 0) {
      effLines.push(`- 有效（TA回得快/长/愿延续）：${effectiveness.effectiveSamples.slice(0, 5).join(' | ')}`)
    }
    if (effectiveness.ineffectiveSamples.length > 0) {
      effLines.push(`- 无效（TA不回/敷衍）：${effectiveness.ineffectiveSamples.slice(0, 4).join(' | ')}`)
    }
    parts.push(effLines.join('\n'))
  }

  // 记忆卡（画像/偏好/未尽事宜）
  const memLines: string[] = []
  if (card.sections.persona) memLines.push(`- 画像：${card.sections.persona}`)
  if (card.sections.preference) memLines.push(`- 偏好与雷区：${card.sections.preference}`)
  if (card.sections.relationship) memLines.push(`- 关系动态：${card.sections.relationship}`)
  if (card.sections.openLoops) memLines.push(`- 未尽事宜：${card.sections.openLoops}`)
  if (memLines.length > 0) parts.push(`【长期记忆】\n${memLines.join('\n')}`)

  if (recentTranscript) {
    const tail = recentTranscript.length > 2000 ? recentTranscript.slice(-2000) : recentTranscript
    parts.push(`【最近聊天片段】\n${tail}`)
  }

  parts.push('请基于以上数据，按指定 JSON 输出复盘。')
  return parts.join('\n\n')
}

/** 纯本地兜底报告（AI 不可用或解析失败时，用结构化数据拼一份） */
export function buildLocalFallbackReport(input: ReviewReportInput): ReviewReport {
  const { relationship: r, effectiveness: e, card } = input
  const stage = r.stage && r.stage !== '未知' ? r.stage : '关系阶段未知'
  const headline = `${stage} · 热度 ${r.temperature}/100（${r.momentum}）`
  const statusLine = `当前处于「${stage}」，热度 ${r.temperature}/100，整体${r.momentum}${
    r.lastInitiator !== 'unknown' ? `，最近${r.lastInitiator === 'me' ? '你' : 'TA'}更主动` : ''
  }。`
  const topics = card.sections.relationship ? [card.sections.relationship] : []
  const whatWorks = e.effectiveSamples.slice(0, 4)
  const whatFails = e.ineffectiveSamples.slice(0, 3)
  const risks = [...r.riskFlags]
  const nextSteps: string[] = []
  if (card.sections.openLoops) nextSteps.push(`先处理未尽事宜：${card.sections.openLoops}`)
  if (r.bestTimeHint) nextSteps.push(r.bestTimeHint)
  if (r.momentum === '降温') nextSteps.push('热度在降，用轻松的新由头重新搭话，别施压。')
  if (nextSteps.length === 0) nextSteps.push('保持当前节奏，找共同话题延续对话。')
  return { headline, statusLine, topics, whatWorks, whatFails, risks, nextSteps }
}

/** 解析模型返回的复盘 JSON（容错） */
export function parseReviewReport(raw: string, fallback: ReviewReport): ReviewReport {
  const text = String(raw || '').replace(/```json/gi, '').replace(/```/g, '').trim()
  const braceMatch = text.match(/\{[\s\S]*\}/)
  if (!braceMatch) return fallback
  let parsed: any
  try {
    parsed = JSON.parse(braceMatch[0])
  } catch {
    return fallback
  }
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6) : []
  const str = (v: unknown, fb: string): string => {
    const s = String(v || '').trim()
    return s || fb
  }
  return {
    headline: str(parsed.headline, fallback.headline),
    statusLine: str(parsed.statusLine, fallback.statusLine),
    topics: arr(parsed.topics).length ? arr(parsed.topics) : fallback.topics,
    whatWorks: arr(parsed.whatWorks).length ? arr(parsed.whatWorks) : fallback.whatWorks,
    whatFails: arr(parsed.whatFails),
    risks: arr(parsed.risks).length ? arr(parsed.risks) : fallback.risks,
    nextSteps: arr(parsed.nextSteps).length ? arr(parsed.nextSteps) : fallback.nextSteps
  }
}
