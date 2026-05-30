import React, { useState, useEffect, useCallback } from 'react'
import { X, Loader2, Sparkles, TrendingUp, ThumbsUp, ThumbsDown, AlertTriangle, ArrowRight, MessageSquareHeart } from 'lucide-react'

interface ReviewReport {
  headline: string
  statusLine: string
  topics: string[]
  whatWorks: string[]
  whatFails: string[]
  risks: string[]
  nextSteps: string[]
}

export interface AiReplyReviewModalProps {
  open: boolean
  onClose: () => void
  sessionId: string
  peerDisplayName: string
}

/**
 * 聊天复盘报告弹窗：一键生成一份「关系复盘」。
 * 结合关系状态/成效/记忆卡 + AI 润色，输出可读、可截图的复盘。
 */
export function AiReplyReviewModal({ open, onClose, sessionId, peerDisplayName }: AiReplyReviewModalProps) {
  const [loading, setLoading] = useState(false)
  const [report, setReport] = useState<ReviewReport | null>(null)
  const [aiUsed, setAiUsed] = useState(false)
  const [error, setError] = useState('')

  const generate = useCallback(async () => {
    if (!sessionId) return
    setLoading(true)
    setError('')
    setReport(null)
    try {
      const res = await window.electronAPI.insight.reviewReport({ sessionId, peerDisplayName })
      if (res.success && res.report) {
        setReport(res.report)
        setAiUsed(Boolean(res.aiUsed))
      } else {
        setError(res.error || '生成失败')
      }
    } catch (e) {
      setError(`生成失败：${(e as Error).message}`)
    } finally {
      setLoading(false)
    }
  }, [sessionId, peerDisplayName])

  useEffect(() => {
    if (open) {
      setReport(null)
      setError('')
      void generate()
    }
  }, [open, generate])

  if (!open) return null

  const Section = ({ icon, title, items, cls }: { icon: React.ReactNode; title: string; items: string[]; cls: string }) => {
    if (!items || items.length === 0) return null
    return (
      <div className={`review-section ${cls}`}>
        <div className="review-section-title">{icon}{title}</div>
        <ul className="review-list">
          {items.map((t, i) => <li key={i}>{t}</li>)}
        </ul>
      </div>
    )
  }

  return (
    <div className="review-overlay" onClick={onClose}>
      <div className="review-modal" onClick={(e) => e.stopPropagation()}>
        <div className="review-header">
          <div className="review-head-title">
            <MessageSquareHeart size={18} />
            <span>与 {peerDisplayName} 的关系复盘</span>
          </div>
          <button className="review-close" onClick={onClose}><X size={18} /></button>
        </div>

        <div className="review-body">
          {loading && (
            <div className="review-loading">
              <Loader2 size={22} className="spin" />
              <span>正在复盘你们的关系…</span>
            </div>
          )}
          {error && <div className="review-error">{error}</div>}

          {report && !loading && (
            <>
              <div className="review-headline">{report.headline}</div>
              <div className="review-status">{report.statusLine}</div>

              <Section icon={<Sparkles size={14} />} title="聊得来的点" items={report.topics} cls="topics" />
              <Section icon={<ThumbsUp size={14} />} title="对 TA 有效" items={report.whatWorks} cls="works" />
              <Section icon={<ThumbsDown size={14} />} title="对 TA 无效 / 踩雷" items={report.whatFails} cls="fails" />
              <Section icon={<AlertTriangle size={14} />} title="需要警惕" items={report.risks} cls="risks" />
              <Section icon={<ArrowRight size={14} />} title="下一步建议" items={report.nextSteps} cls="next" />

              <div className="review-foot">
                {aiUsed ? <><TrendingUp size={12} /> 基于真实历史数据 + AI 分析</> : '基于本地数据分析（未调用 AI）'}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}

export default AiReplyReviewModal
