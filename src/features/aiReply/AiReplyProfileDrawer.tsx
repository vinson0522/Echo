import React, { useState, useEffect, useCallback } from 'react'
import { X, Brain, RefreshCw, Save, Loader2, Check, Wand2 } from 'lucide-react'
import type { ContactMemoryCard } from './types'

export interface AiReplyProfileDrawerProps {
  open: boolean
  onClose: () => void
  peerDisplayName: string
  card: ContactMemoryCard | null
  rebuilding: boolean
  onRebuild: () => Promise<boolean>
  onConsolidate: () => Promise<boolean>
  onSave: (sections: Record<string, string>) => Promise<boolean>
  effectiveness: {
    effectiveSamples: string[]
    ineffectiveSamples: string[]
    stats: { analyzed: number; ignoredRate: number; avgPeerDelayMin: number | null }
  } | null
  feedbackStats: { adopt: number; edit: number; ignore: number; total: number } | null
  analyzing: boolean
  onLoadEffectiveness: () => void
}

type Tab = 'memory' | 'style' | 'effect'

/**
 * 记忆卡抽屉：约束宽度的浮层面板，内部分 3 个 Tab，避免一屏堆太多。
 * - 记忆：5 个章节（可编辑）
 * - 风格：我的说话风格例句
 * - 成效：对 TA 有效/无效话术 + 采纳统计
 */
export function AiReplyProfileDrawer({
  open,
  onClose,
  peerDisplayName,
  card,
  rebuilding,
  onRebuild,
  onConsolidate,
  onSave,
  effectiveness,
  feedbackStats,
  analyzing,
  onLoadEffectiveness
}: AiReplyProfileDrawerProps) {
  const [tab, setTab] = useState<Tab>('memory')
  const [draft, setDraft] = useState<Record<string, string>>({})
  const [saving, setSaving] = useState(false)
  const [saved, setSaved] = useState(false)

  useEffect(() => {
    const next: Record<string, string> = {}
    for (const s of card?.sections || []) next[s.key] = s.body
    setDraft(next)
  }, [card, open])

  // 切到成效页时按需加载
  useEffect(() => {
    if (open && tab === 'effect') onLoadEffectiveness()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, tab])

  // 关闭时重置回记忆页
  useEffect(() => {
    if (!open) setTab('memory')
  }, [open])

  const handleSave = useCallback(async () => {
    setSaving(true)
    setSaved(false)
    try {
      const ok = await onSave(draft)
      if (ok) {
        setSaved(true)
        setTimeout(() => setSaved(false), 1500)
      }
    } finally {
      setSaving(false)
    }
  }, [draft, onSave])

  const updatedText = card?.updatedAt
    ? new Date(card.updatedAt).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : ''

  // 内容是否为空（用于空态提示）
  const memoryEmpty = !card || card.isEmpty

  return (
    <div className={`airb-drawer ${open ? 'open' : ''}`} aria-hidden={!open}>
      <div className="airb-drawer-head">
        <div className="airb-drawer-title">
          <Brain size={15} />
          <span>记忆卡 · {peerDisplayName}</span>
        </div>
        <button className="airb-drawer-close" onClick={onClose} title="收起">
          <X size={16} />
        </button>
      </div>

      {/* Tab 切换 */}
      <div className="airb-drawer-tabs">
        <button className={tab === 'memory' ? 'active' : ''} onClick={() => setTab('memory')}>记忆</button>
        <button className={tab === 'style' ? 'active' : ''} onClick={() => setTab('style')}>我的风格</button>
        <button className={tab === 'effect' ? 'active' : ''} onClick={() => setTab('effect')}>成效</button>
      </div>

      <div className="airb-drawer-scroll">
        {/* ── 记忆页 ── */}
        {tab === 'memory' && (
          <>
            {memoryEmpty ? (
              <div className="airb-gen-empty">
                <Brain size={28} />
                <div className="airb-gen-empty-title">还没有 {peerDisplayName} 的记忆卡</div>
                <div className="airb-gen-empty-desc">让 AI 通读你俩的聊天记录，自动总结对方画像、偏好雷区、关系动态等。</div>
                <button className="airb-gen-empty-btn" onClick={onRebuild} disabled={rebuilding}>
                  {rebuilding ? <Loader2 size={15} className="spin" /> : <Wand2 size={15} />}
                  {rebuilding ? 'AI 生成中…' : 'AI 生成记忆卡'}
                </button>
              </div>
            ) : (
              (card?.sections || []).map((s) => (
                <div className="airb-profile-field" key={s.key}>
                  <span className="airb-profile-label">{s.title}</span>
                  <textarea
                    className="airb-profile-textarea"
                    value={draft[s.key] ?? ''}
                    onChange={(e) => setDraft((d) => ({ ...d, [s.key]: e.target.value }))}
                    placeholder={`AI 自动总结「${s.title}」，也可手动修正`}
                    rows={2}
                  />
                </div>
              ))
            )}
          </>
        )}

        {/* ── 风格页 ── */}
        {tab === 'style' && (
          <div className="airb-profile-field">
            <span className="airb-profile-label">我的说话风格例句（自动从历史提取，仅供 AI 模仿口吻）</span>
            {card && card.styleAnchors.length > 0 ? (
              <div className="airb-anchor-list">
                {card.styleAnchors.map((a, i) => (
                  <div className="airb-anchor-item" key={i}>{a}</div>
                ))}
              </div>
            ) : (
              <div className="airb-eff-empty">还没提取到风格例句，多聊一些后这里会显示你常用的说法。</div>
            )}
          </div>
        )}

        {/* ── 成效页 ── */}
        {tab === 'effect' && (
          <div className="airb-profile-field">
            {analyzing && <div className="airb-eff-empty">分析中…</div>}
            {!analyzing && feedbackStats && feedbackStats.total > 0 && (
              <div className="airb-eff-stats">本人采纳 {feedbackStats.adopt} · 编辑 {feedbackStats.edit} · 忽略 {feedbackStats.ignore}</div>
            )}
            {!analyzing && effectiveness && effectiveness.effectiveSamples.length > 0 && (
              <>
                <div className="airb-eff-head good">✓ 对 TA 有效的说法</div>
                <div className="airb-anchor-list">
                  {effectiveness.effectiveSamples.map((s, i) => (
                    <div className="airb-anchor-item good" key={`e${i}`}>{s}</div>
                  ))}
                </div>
              </>
            )}
            {!analyzing && effectiveness && effectiveness.ineffectiveSamples.length > 0 && (
              <>
                <div className="airb-eff-head bad">✗ 效果差 / 易冷场</div>
                <div className="airb-anchor-list">
                  {effectiveness.ineffectiveSamples.map((s, i) => (
                    <div className="airb-anchor-item bad" key={`i${i}`}>{s}</div>
                  ))}
                </div>
              </>
            )}
            {!analyzing && effectiveness && effectiveness.effectiveSamples.length === 0 && effectiveness.ineffectiveSamples.length === 0 && (
              <div className="airb-eff-empty">样本不足，多聊一些后这里会显示对 TA 有效的话术规律。</div>
            )}
          </div>
        )}
      </div>

      {/* 底部操作栏 */}
      <div className="airb-drawer-foot">
        <span className="airb-profile-meta">
          {card && !card.isEmpty
            ? `已学习 ${card.coveredMessageCount} 条${updatedText ? ` · ${updatedText}` : ''}`
            : '尚未生成记忆'}
        </span>
        <div className="airb-drawer-foot-actions">
          {tab === 'memory' && !memoryEmpty && (
            <>
              <button className="airb-foot-btn" onClick={onConsolidate} disabled={rebuilding} title="精简/合并/去重（省钱）">
                <Wand2 size={13} /> 整理
              </button>
              <button className="airb-foot-btn" onClick={onRebuild} disabled={rebuilding} title="让 AI 重新通读历史重建">
                {rebuilding ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} 重建
              </button>
              <button className="airb-foot-btn primary" onClick={handleSave} disabled={saving}>
                {saved ? <Check size={13} /> : saving ? <Loader2 size={13} className="spin" /> : <Save size={13} />}
                {saved ? '已保存' : '保存'}
              </button>
            </>
          )}
          {tab !== 'memory' && (
            <button className="airb-foot-btn" onClick={onRebuild} disabled={rebuilding} title="让 AI 重新通读历史重建">
              {rebuilding ? <Loader2 size={13} className="spin" /> : <RefreshCw size={13} />} 重建
            </button>
          )}
        </div>
      </div>
    </div>
  )
}

export default AiReplyProfileDrawer
