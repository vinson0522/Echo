import { useCallback, useEffect, useMemo, useState } from 'react'
import type { AiReplyResult, ContactNote, ContactMemoryCard, ConversationStatus, ReplyMode } from './types'

/** 计算两个时间点的人类可读间隔（中文） */
function formatElapsed(fromMs: number): string {
  if (!Number.isFinite(fromMs) || fromMs <= 0) return '刚刚'
  const ms = Math.max(0, Date.now() - fromMs)
  const minutes = Math.floor(ms / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours} 小时`
  const days = Math.floor(hours / 24)
  if (days < 30) return `${days} 天`
  const months = Math.floor(days / 30)
  if (months < 12) return `${months} 个月`
  return `${Math.floor(days / 365)} 年`
}

/** 供本地计算状态条用的最小消息形状 */
export interface LatestMessageLike {
  isSend: number | null
  createTime: number
  parsedContent?: string
  rawContent?: string
}

/**
 * useAiReply
 *
 * 封装「AI 推荐回复」功能的全部状态与主进程交互：
 * - 联系人备注（知识库）的加载 / 新增 / 删除
 * - 会话状态（最后发言方 / 距今多久）——纯前端基于 store 已有的最新消息计算，
 *   不再额外调用后端，避免与主聊天列表争抢数据库连接。
 * - 调用 AI 生成最佳回复（含模式与理由）
 *
 * UI 组件（底部栏、抽屉）只消费此 hook 暴露的状态与方法，
 * 便于后续扩展（如多候选、语气切换）时只改动这一层。
 */
export function useAiReply(
  sessionId: string,
  peerDisplayName: string,
  active: boolean,
  lastMessage: LatestMessageLike | null
) {
  // 备注（知识库）
  const [notes, setNotes] = useState<ContactNote[]>([])
  const [notesLoaded, setNotesLoaded] = useState(false)
  const [adding, setAdding] = useState(false)

  // 记忆卡（结构化章节 + 风格锚点）
  const [card, setCard] = useState<ContactMemoryCard | null>(null)
  const [rebuildingProfile, setRebuildingProfile] = useState(false)

  // 成效看板
  const [effectiveness, setEffectiveness] = useState<{
    effectiveSamples: string[]
    ineffectiveSamples: string[]
    stats: { analyzed: number; ignoredRate: number; avgPeerDelayMin: number | null }
  } | null>(null)
  const [feedbackStats, setFeedbackStats] = useState<{ adopt: number; edit: number; ignore: number; total: number } | null>(null)
  const [analyzing, setAnalyzing] = useState(false)

  // 生成
  const [generating, setGenerating] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<AiReplyResult | null>(null)

  // 会话状态：直接从 store 传入的最新消息本地推导（零后端调用）
  const status = useMemo<ConversationStatus | null>(() => {
    if (!lastMessage) return { hasMessage: false }
    const toMs = (t: number): number => (t > 1_000_000_000_000 ? t : t * 1000)
    const ms = toMs(Number(lastMessage.createTime) || 0)
    let lastText = String(lastMessage.parsedContent || lastMessage.rawContent || '').trim()
    if (lastText.length > 40) lastText = lastText.slice(0, 40) + '…'
    return {
      hasMessage: true,
      lastMessageIsMine: lastMessage.isSend === 1,
      sinceLastText: formatElapsed(ms),
      lastText
    }
  }, [lastMessage])

  const loadNotes = useCallback(async () => {
    if (!sessionId) return
    setNotesLoaded(false)
    try {
      const res = await window.electronAPI.insight.getContactNotes(sessionId)
      setNotes(Array.isArray(res?.notes) ? res.notes : [])
    } catch {
      setNotes([])
    } finally {
      setNotesLoaded(true)
    }
  }, [sessionId])

  const loadProfile = useCallback(async () => {
    if (!sessionId) return
    try {
      const res = await window.electronAPI.insight.getProfile(sessionId)
      setCard(res?.card || null)
    } catch {
      setCard(null)
    }
  }, [sessionId])

  const rebuildProfile = useCallback(async (): Promise<boolean> => {
    if (!sessionId) return false
    setRebuildingProfile(true)
    try {
      const res = await window.electronAPI.insight.rebuildProfile({ sessionId, peerDisplayName })
      if (res.success) {
        await loadProfile()
        return true
      }
      return false
    } catch {
      return false
    } finally {
      setRebuildingProfile(false)
    }
  }, [sessionId, peerDisplayName, loadProfile])

  const saveProfile = useCallback(async (sections: Record<string, string>): Promise<boolean> => {
    if (!sessionId) return false
    try {
      const res = await window.electronAPI.insight.saveProfile({ sessionId, sections })
      if (res.success) {
        await loadProfile()
        return true
      }
      return false
    } catch {
      return false
    }
  }, [sessionId, loadProfile])

  const consolidateProfile = useCallback(async (): Promise<boolean> => {
    if (!sessionId) return false
    setRebuildingProfile(true)
    try {
      const res = await window.electronAPI.insight.consolidateProfile(sessionId)
      if (res.success) {
        await loadProfile()
        return true
      }
      return false
    } catch {
      return false
    } finally {
      setRebuildingProfile(false)
    }
  }, [sessionId, loadProfile])

  const addNote = useCallback(async (text: string): Promise<boolean> => {
    const trimmed = text.trim()
    if (!trimmed || !sessionId) return false
    setAdding(true)
    try {
      const res = await window.electronAPI.insight.addContactNote({ sessionId, text: trimmed })
      if (res.success && res.notes) {
        setNotes(res.notes)
        return true
      }
      return false
    } catch {
      return false
    } finally {
      setAdding(false)
    }
  }, [sessionId])

  const deleteNote = useCallback(async (noteId: string) => {
    if (!sessionId) return
    try {
      const res = await window.electronAPI.insight.deleteContactNote({ sessionId, noteId })
      if (res.success) setNotes(res.notes || [])
    } catch {
      /* 忽略 */
    }
  }, [sessionId])

  const generate = useCallback(async () => {
    if (!sessionId) return
    setGenerating(true)
    setError('')
    setResult(null)
    try {
      const res = await window.electronAPI.insight.generateReply({ sessionId, peerDisplayName })
      if (res.success && Array.isArray(res.candidates) && res.candidates.length > 0) {
        setResult({
          candidates: res.candidates,
          peerRead: res.peerRead || '',
          mode: (res.mode as ReplyMode) || null,
          contextCount: res.contextCount || 0,
          relevantCount: res.relevantCount || 0,
          memoryUsed: Boolean(res.memoryUsed),
          cacheHitRate: Number(res.cacheHitRate) || 0,
          promptTokens: Number(res.promptTokens) || 0,
          bestTimeHint: res.bestTimeHint || '',
          relationship: res.relationship || null
        })
        // 生成可能触发了记忆卡增量更新，刷新一下展示
        void loadProfile()
      } else {
        setError(res.message || '生成失败')
      }
    } catch (e) {
      setError(`生成失败：${(e as Error).message}`)
    } finally {
      setGenerating(false)
    }
  }, [sessionId, peerDisplayName, loadProfile])

  const reset = useCallback(() => {
    setResult(null)
    setError('')
  }, [])

  /**
   * 一键风格微调：对指定候选做定向改写，成功后就地替换该候选的正文。
   * 返回改写后的文本（失败返回 null）。
   */
  const refine = useCallback(async (candidateIdx: number, instruction: string): Promise<string | null> => {
    if (!sessionId) return null
    const target = result?.candidates?.[candidateIdx]
    if (!target) return null
    try {
      const res = await window.electronAPI.insight.refineReply({
        sessionId,
        baseText: target.reply,
        instruction
      })
      if (res.success && res.reply) {
        setResult((prev) => {
          if (!prev) return prev
          const next = prev.candidates.map((c, i) =>
            i === candidateIdx ? { ...c, reply: res.reply as string } : c
          )
          return { ...prev, candidates: next }
        })
        return res.reply
      }
      setError(res.message || '微调失败')
      return null
    } catch (e) {
      setError(`微调失败：${(e as Error).message}`)
      return null
    }
  }, [sessionId, result])

  /** 收藏一条话术到收藏夹（全局复用） */
  const saveSnippet = useCallback(async (text: string): Promise<boolean> => {
    const t = String(text || '').trim()
    if (!t) return false
    try {
      const res = await window.electronAPI.insight.addSnippet({ text: t })
      return Boolean(res?.success)
    } catch {
      return false
    }
  }, [])

  /** 反馈采集：采纳 / 编辑 / 忽略 */
  const recordFeedback = useCallback(
    (action: 'adopt' | 'edit' | 'ignore', payload?: { style?: string; original?: string; edited?: string }) => {
      if (!sessionId) return
      void window.electronAPI.insight.recordFeedback({ sessionId, action, ...(payload || {}) })
    },
    [sessionId]
  )

  /** 加载成效看板（成效分析 + 反馈统计） */
  const loadEffectiveness = useCallback(async () => {
    if (!sessionId) return
    setAnalyzing(true)
    try {
      const [eff, fb] = await Promise.all([
        window.electronAPI.insight.analyzeEffectiveness(sessionId),
        window.electronAPI.insight.getFeedbackStats(sessionId)
      ])
      if (eff.success) {
        setEffectiveness({
          effectiveSamples: eff.effectiveSamples || [],
          ineffectiveSamples: eff.ineffectiveSamples || [],
          stats: eff.stats || { analyzed: 0, ignoredRate: 0, avgPeerDelayMin: null }
        })
      }
      if (fb.success) setFeedbackStats(fb.stats)
    } catch {
      /* ignore */
    } finally {
      setAnalyzing(false)
    }
  }, [sessionId])

  // 切换会话 / 激活时加载备注、画像，并清空上一次的生成结果
  useEffect(() => {
    if (!active || !sessionId) return
    reset()
    void loadNotes()
    void loadProfile()
  }, [active, sessionId, loadNotes, loadProfile, reset])

  // 投机预生成：进会话 / 对方来新消息时后台静默预生成，点击秒出。
  // 仅在"对方最后发言"（轮到我回）时预热，避免无谓消耗。
  const lastSig = lastMessage ? `${lastMessage.createTime}:${lastMessage.isSend}` : ''
  useEffect(() => {
    if (!active || !sessionId || !lastMessage) return
    if (lastMessage.isSend === 1) return // 我最后发言，通常不急着再发，不预热
    const timer = setTimeout(() => {
      void window.electronAPI.insight.prewarmReply({ sessionId, peerDisplayName })
    }, 800) // 轻微延迟，避开切会话瞬间的抖动
    return () => clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, sessionId, lastSig])

  return {
    notes,
    notesLoaded,
    adding,
    addNote,
    deleteNote,
    card,
    rebuildingProfile,
    loadProfile,
    rebuildProfile,
    saveProfile,
    consolidateProfile,
    effectiveness,
    feedbackStats,
    analyzing,
    loadEffectiveness,
    status,
    generating,
    error,
    result,
    generate,
    refine,
    saveSnippet,
    recordFeedback,
    reset
  }
}
