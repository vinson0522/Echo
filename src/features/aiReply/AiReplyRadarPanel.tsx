import React, { useState, useEffect, useCallback } from 'react'
import { X, RefreshCw, Loader2, MessageCircleWarning, Snowflake, Clock3, AlarmClock, Scale, CheckCircle2 } from 'lucide-react'

type RadarAlertKind = 'awaiting_me' | 'cooling' | 'ghosted' | 'open_loop' | 'imbalance' | 'healthy'

interface RadarContact {
  sessionId: string
  displayName: string
  health: number
  stage: string
  temperature: number
  momentum: string
  sinceLastMs: number
  lastMessageIsMine: boolean
  alert: RadarAlertKind
  hint: string
  priority: number
}

export interface AiReplyRadarPanelProps {
  open: boolean
  onClose: () => void
  /** 点击某联系人 → 跳转到该会话 */
  onJump: (sessionId: string) => void
}

const ALERT_META: Record<RadarAlertKind, { label: string; icon: React.ReactNode; cls: string }> = {
  awaiting_me: { label: '等你回复', icon: <MessageCircleWarning size={14} />, cls: 'awaiting' },
  ghosted: { label: '需要破冰', icon: <Snowflake size={14} />, cls: 'ghosted' },
  open_loop: { label: '待跟进', icon: <AlarmClock size={14} />, cls: 'openloop' },
  cooling: { label: '热度下降', icon: <Clock3 size={14} />, cls: 'cooling' },
  imbalance: { label: '互动不对等', icon: <Scale size={14} />, cls: 'imbalance' },
  healthy: { label: '状态良好', icon: <CheckCircle2 size={14} />, cls: 'healthy' }
}

function healthColor(h: number): string {
  if (h >= 70) return '#16a34a'
  if (h >= 45) return '#d9a406'
  return '#dc2626'
}

/**
 * 关系健康度雷达面板（军师面板）。
 * 批量扫描私聊联系人，按"最该处理"排序：谁在等你回 / 谁该破冰 / 谁有没了结的事。
 * 一眼看到全局，点一下直接跳进会话。
 */
export function AiReplyRadarPanel({ open, onClose, onJump }: AiReplyRadarPanelProps) {
  const [loading, setLoading] = useState(false)
  const [contacts, setContacts] = useState<RadarContact[]>([])
  const [scannedAt, setScannedAt] = useState(0)
  const [error, setError] = useState('')

  const scan = useCallback(async (force: boolean) => {
    setLoading(true)
    setError('')
    try {
      const res = await window.electronAPI.insight.radarScan({ force })
      if (res.success) {
        setContacts(res.contacts || [])
        setScannedAt(res.scannedAt || Date.now())
      } else {
        setError(res.error || '扫描失败')
      }
    } catch (e) {
      setError(`扫描失败：${(e as Error).message}`)
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open && contacts.length === 0 && !loading) void scan(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open])

  if (!open) return null

  // 把"需要处理的"和"状态良好"分组
  const actionable = contacts.filter((c) => c.alert !== 'healthy')
  const healthy = contacts.filter((c) => c.alert === 'healthy')

  const renderRow = (c: RadarContact) => {
    const meta = ALERT_META[c.alert]
    return (
      <button key={c.sessionId} className="radar-row" onClick={() => onJump(c.sessionId)} title="点击进入会话">
        <span className="radar-health" style={{ color: healthColor(c.health) }}>
          <span className="radar-health-num">{c.health}</span>
          <span className="radar-health-bar">
            <span className="radar-health-fill" style={{ width: `${c.health}%`, background: healthColor(c.health) }} />
          </span>
        </span>
        <span className="radar-info">
          <span className="radar-name">{c.displayName}</span>
          <span className="radar-hint">{c.hint}</span>
        </span>
        <span className={`radar-alert ${meta.cls}`}>
          {meta.icon}
          {meta.label}
        </span>
      </button>
    )
  }

  return (
    <div className="radar-overlay" onClick={onClose}>
      <div className="radar-panel" onClick={(e) => e.stopPropagation()}>
        <div className="radar-header">
          <div className="radar-title">
            <span className="radar-title-main">关系雷达</span>
            <span className="radar-title-sub">谁最该被你处理，一眼看到</span>
          </div>
          <button className="radar-refresh" onClick={() => scan(true)} disabled={loading} title="重新扫描">
            {loading ? <Loader2 size={16} className="spin" /> : <RefreshCw size={16} />}
          </button>
          <button className="radar-close" onClick={onClose} title="关闭">
            <X size={18} />
          </button>
        </div>

        <div className="radar-body">
          {loading && contacts.length === 0 && (
            <div className="radar-empty">
              <Loader2 size={20} className="spin" />
              <span>正在扫描你的联系人…</span>
            </div>
          )}
          {error && <div className="radar-error">{error}</div>}
          {!loading && !error && contacts.length === 0 && (
            <div className="radar-empty">暂无可分析的私聊联系人</div>
          )}

          {actionable.length > 0 && (
            <div className="radar-group">
              <div className="radar-group-title">需要处理（{actionable.length}）</div>
              {actionable.map(renderRow)}
            </div>
          )}

          {healthy.length > 0 && (
            <div className="radar-group">
              <div className="radar-group-title muted">状态良好（{healthy.length}）</div>
              {healthy.map(renderRow)}
            </div>
          )}
        </div>

        {scannedAt > 0 && (
          <div className="radar-footer">
            本地分析 · 扫描了 {contacts.length} 位联系人 · 数据不出本机
          </div>
        )}
      </div>
    </div>
  )
}

export default AiReplyRadarPanel
