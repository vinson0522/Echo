/**
 * AI 输出解析器：集中处理 <analysis> 草稿剥离 + JSON 容错解析。
 */

import { MEMORY_SECTION_KEYS, type MemorySectionKey } from './memoryCard'

/** 剥离 <analysis>...</analysis> 草稿，返回其后的正文 */
export function stripAnalysis(raw: string): string {
  const text = String(raw || '')
  const closeIdx = text.lastIndexOf('</analysis>')
  if (closeIdx >= 0) return text.slice(closeIdx + '</analysis>'.length).trim()
  // 没有闭合标签但有开始标签 → 说明被截断，丢弃 analysis 段
  const openIdx = text.indexOf('<analysis>')
  if (openIdx >= 0) return text.slice(0, openIdx).trim()
  return text.trim()
}

/** 从文本中提取第一个完整 JSON 对象并解析（容错：去 ```json 包裹） */
export function extractJson(raw: string): any | null {
  const text = String(raw || '').replace(/```json/gi, '').replace(/```/g, '').trim()
  if (!text) return null
  const braceMatch = text.match(/\{[\s\S]*\}/)
  const toParse = braceMatch ? braceMatch[0] : text
  try {
    return JSON.parse(toParse)
  } catch {
    return null
  }
}

const cleanText = (s: unknown): string =>
  String(s || '')
    .trim()
    .replace(/^\s*\d+[.、)]\s*/, '')
    .replace(/^["'「『]+|["'」』]+$/g, '')
    .trim()

/** 解析候选回复（两段式 → 剥 analysis → JSON → candidates 数组） */
export function parseCandidates(raw: string): Array<{ style: string; reply: string; reasoning: string }> {
  const body = stripAnalysis(raw)
  const parsed = extractJson(body)
  if (parsed && Array.isArray(parsed.candidates)) {
    const out = parsed.candidates
      .map((c: any) => ({
        style: cleanText(c?.style) || '建议',
        reply: cleanText(c?.reply),
        reasoning: cleanText(c?.reasoning)
      }))
      .filter((c: { reply: string }) => c.reply.length > 0)
    if (out.length > 0) return out.slice(0, 5)
  }
  // 兜底：单条 { reply, reasoning }
  if (parsed && typeof parsed.reply === 'string' && cleanText(parsed.reply)) {
    return [{ style: '建议', reply: cleanText(parsed.reply), reasoning: cleanText(parsed.reasoning) }]
  }
  return []
}

/** 解析"对方潜台词解读"（peerRead 字段，可选） */
export function parsePeerRead(raw: string): string {
  const parsed = extractJson(stripAnalysis(raw))
  if (parsed && typeof parsed.peerRead === 'string') return cleanText(parsed.peerRead)
  return ''
}

/** 解析 critic 自评结果 */
export function parseCriticResult(raw: string): {
  scores: Array<{ natural: number; tone: number; like_me: number; effect: number }>
  best: number
  polished: string
} | null {
  const parsed = extractJson(stripAnalysis(raw))
  if (!parsed) return null
  const num = (v: unknown): number => {
    const n = Number(v)
    return Number.isFinite(n) ? n : 0
  }
  const scores = Array.isArray(parsed.scores)
    ? parsed.scores.map((s: any) => ({
        natural: num(s?.natural),
        tone: num(s?.tone),
        like_me: num(s?.like_me),
        effect: num(s?.effect)
      }))
    : []
  const best = Number.isFinite(Number(parsed.best)) ? Math.max(0, Math.floor(Number(parsed.best))) : 0
  const polished = typeof parsed.polished === 'string' ? parsed.polished.trim() : ''
  return { scores, best, polished }
}

/** 解析记忆卡章节抽取结果（含关系阶段） */
export function parseMemorySections(raw: string): { sections: Partial<Record<MemorySectionKey, string>>; relationshipStage?: string } | null {
  const parsed = extractJson(stripAnalysis(raw))
  if (!parsed) return null
  const src = parsed.sections && typeof parsed.sections === 'object' ? parsed.sections : parsed
  const out: Partial<Record<MemorySectionKey, string>> = {}
  let any = false
  for (const k of MEMORY_SECTION_KEYS) {
    const v = src[k]
    if (typeof v === 'string') {
      out[k] = v.trim()
      any = true
    }
  }
  const stage = typeof parsed.relationshipStage === 'string' ? parsed.relationshipStage.trim() : undefined
  if (!any && !stage) return null
  return { sections: out, relationshipStage: stage }
}
