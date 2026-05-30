/**
 * 回溯成效分析（Effectiveness Analysis）—— Phase 3 护城河
 *
 * WeFlow 独有：因为能读完整聊天 DB，可以分析"我过去发的消息里，哪些得到了
 * 好结果"（对方快速回复 / 回复变长 / 对话延续），哪些导致冷场。
 *
 * 纯本地启发式（无 AI、无外发）：对每条"我发的"消息，看其后对方的响应：
 * - 响应延迟（越短越好）
 * - 对方回复长度（越长通常代表越投入）
 * - 是否引发对方多条回复 / 对话延续
 * - 是否被无视（长时间无回应）
 *
 * 产出"高效话术特征"与"低效话术特征"，注入生成 prompt，
 * 让建议不是通用恋爱技巧，而是"对她，这么说有用"。
 */
import type { Message } from '../chatService'
import { formatMessageContent, normalizeText, looksLikeXmlPayload, toMs } from './messageFormat'

interface ScoredOutgoing {
  text: string
  /** 成效分（越高越好） */
  score: number
  peerReplyDelayMin: number | null
  peerReplyLen: number
  ignored: boolean
}

export interface EffectivenessReport {
  /** 高效消息样本（我发的、对方反应好的原句） */
  effectiveSamples: string[]
  /** 低效 / 冷场样本 */
  ineffectiveSamples: string[]
  /** 统计：被无视率、平均对方回复延迟 */
  stats: {
    analyzed: number
    ignoredRate: number
    avgPeerDelayMin: number | null
  }
}

const HOUR = 3600_000
const DAY = 86_400_000
/** 超过这个延迟视为"基本被无视" */
const IGNORE_DELAY_MS = 12 * HOUR

/**
 * 分析历史，产出成效报告。
 * @param pool 时间正序消息
 */
export function analyzeEffectiveness(pool: Message[]): EffectivenessReport {
  const empty: EffectivenessReport = {
    effectiveSamples: [],
    ineffectiveSamples: [],
    stats: { analyzed: 0, ignoredRate: 0, avgPeerDelayMin: null }
  }
  if (!pool || pool.length < 6) return empty

  const scored: ScoredOutgoing[] = []
  const peerDelays: number[] = []
  let ignoredCount = 0

  for (let i = 0; i < pool.length; i++) {
    const m = pool[i]
    if (m.isSend !== 1) continue
    const text = formatMessageContent(m)
    const raw = normalizeText(String(m.parsedContent || m.rawContent || ''))
    // 过滤无意义样本
    if (!raw || looksLikeXmlPayload(raw)) continue
    if (raw.startsWith('[') && raw.endsWith(']')) continue
    if (raw.length < 3) continue

    const myMs = toMs(Number(m.createTime) || 0)

    // 找紧接着的对方回复（同一段对话内）
    let peerReply: Message | null = null
    for (let j = i + 1; j < pool.length; j++) {
      if (pool[j].isSend === 1) {
        // 我又连发；继续找对方第一条回应（但限制窗口）
        if (toMs(Number(pool[j].createTime) || 0) - myMs > 2 * DAY) break
        continue
      }
      peerReply = pool[j]
      break
    }

    let score = 0
    let delayMin: number | null = null
    let replyLen = 0
    let ignored = false

    if (!peerReply) {
      // 没有后续对方消息：若不是最后几条，视为被无视
      if (i < pool.length - 3) {
        ignored = true
        ignoredCount++
        score -= 3
      }
    } else {
      const peerMs = toMs(Number(peerReply.createTime) || 0)
      const delayMs = peerMs - myMs
      delayMin = delayMs / 60000
      replyLen = formatMessageContent(peerReply).length

      if (delayMs >= IGNORE_DELAY_MS) {
        ignored = true
        ignoredCount++
        score -= 2
      } else {
        peerDelays.push(delayMin)
        // 延迟越短越好
        if (delayMs <= 5 * 60_000) score += 3
        else if (delayMs <= 60 * 60_000) score += 1.5
        else if (delayMs <= 3 * HOUR) score += 0.5
        // 回复越长越投入
        if (replyLen >= 20) score += 2
        else if (replyLen >= 8) score += 1
        else if (replyLen <= 2) score -= 0.5
        // 含问句/表情，代表对方愿意延续
        const peerText = formatMessageContent(peerReply)
        if (/[?？]/.test(peerText)) score += 1
      }
    }

    scored.push({ text, score, peerReplyDelayMin: delayMin, peerReplyLen: replyLen, ignored })
  }

  if (scored.length === 0) return empty

  const dedupe = (arr: ScoredOutgoing[]): string[] => {
    const seen = new Set<string>()
    const out: string[] = []
    for (const s of arr) {
      const key = s.text.slice(0, 16)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(s.text.length > 50 ? s.text.slice(0, 50) + '…' : s.text)
    }
    return out
  }

  const effective = dedupe(scored.filter((s) => s.score >= 3).sort((a, b) => b.score - a.score)).slice(0, 8)
  const ineffective = dedupe(scored.filter((s) => s.score <= -2).sort((a, b) => a.score - b.score)).slice(0, 5)

  const avgPeerDelayMin = peerDelays.length
    ? peerDelays.reduce((a, b) => a + b, 0) / peerDelays.length
    : null

  return {
    effectiveSamples: effective,
    ineffectiveSamples: ineffective,
    stats: {
      analyzed: scored.length,
      ignoredRate: scored.length ? ignoredCount / scored.length : 0,
      avgPeerDelayMin
    }
  }
}

/** 渲染成效报告为注入 prompt 的文本 */
export function renderEffectivenessForPrompt(report: EffectivenessReport): string {
  if (report.effectiveSamples.length === 0 && report.ineffectiveSamples.length === 0) return ''
  const lines: string[] = ['基于历史回溯，针对"对方本人"的话术成效（这是真实数据，请据此调整策略）：']
  if (report.effectiveSamples.length > 0) {
    lines.push('对她明显有效（她回得快/回得长/愿意延续）的我方说法，可借鉴其风格与角度：')
    for (const s of report.effectiveSamples) lines.push(`✓ ${s}`)
  }
  if (report.ineffectiveSamples.length > 0) {
    lines.push('对她效果差（她不回/敷衍）的我方说法，避免这类：')
    for (const s of report.ineffectiveSamples) lines.push(`✗ ${s}`)
  }
  return lines.join('\n')
}
