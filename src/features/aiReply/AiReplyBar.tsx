import React, { useState, useCallback, useEffect } from 'react'
import { Sparkles, Loader2, Copy, Check, NotebookPen, Lightbulb, ChevronDown, MessageCircle, Snowflake, Clock, Brain } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { useChatStore } from '../../stores/chatStore'
import { useAiReply, type LatestMessageLike } from './useAiReply'
import { AiReplyNotesDrawer } from './AiReplyNotesDrawer'
import { AiReplyProfileDrawer } from './AiReplyProfileDrawer'
import { REPLY_MODE_META, type ReplyMode } from './types'
import './aiReply.scss'

export interface AiReplyBarProps {
  sessionId: string
  peerDisplayName: string
  active?: boolean
}

const MODE_ICON: Record<ReplyMode, React.ReactNode> = {
  reply: <MessageCircle size={12} />,
  icebreaker: <Snowflake size={12} />,
  followup: <Clock size={12} />
}

/**
 * 底部常驻 AI 建议栏。
 *
 * - 一键生成多条不同走向（稳妥/幽默/进攻）的候选回复，点选即复制
 * - 📓 知识库抽屉：管理联系人备注
 * - 🧠 记忆画像抽屉：查看/编辑/重建 AI 的长期记忆与「我的风格」
 * - 💡 每条候选可看推荐理由
 * - 对话状态自动跟随 store 最新消息；展示 DeepSeek 缓存命中率
 */
export function AiReplyBar({ sessionId, peerDisplayName, active = true }: AiReplyBarProps) {
  const lastMessage = useChatStore(
    useShallow((s): LatestMessageLike | null => {
      const list = s.messages
      if (!list || list.length === 0) return null
      const last = list[list.length - 1]
      return {
        isSend: last.isSend,
        createTime: last.createTime,
        parsedContent: last.parsedContent,
        rawContent: last.rawContent
      }
    })
  )

  const {
    notes, notesLoaded, adding, addNote, deleteNote,
    card, rebuildingProfile, rebuildProfile, saveProfile, consolidateProfile,
    effectiveness, feedbackStats, analyzing, loadEffectiveness,
    status, generating, error, result, generate, recordFeedback
  } = useAiReply(sessionId, peerDisplayName, active, lastMessage)

  const [activeDrawer, setActiveDrawer] = useState<'none' | 'notes' | 'profile'>('none')
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [reasoningOpen, setReasoningOpen] = useState(false)
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null)
  const [adoptedIdx, setAdoptedIdx] = useState<number | null>(null)

  // 切换会话时收起抽屉、重置选择
  useEffect(() => {
    setActiveDrawer('none')
    setReasoningOpen(false)
    setCopiedIdx(null)
    setAdoptedIdx(null)
    setSelectedIdx(0)
  }, [sessionId])

  // 新结果到达时默认选第一条
  useEffect(() => {
    if (result) {
      setSelectedIdx(0)
      setReasoningOpen(false)
      setAdoptedIdx(null)
    }
  }, [result])

  const handleCopy = useCallback(async (text: string, idx: number, style?: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedIdx(idx)
      setAdoptedIdx(idx)
      // 复制即视为采纳，记正反馈（沉淀风格锚点）
      recordFeedback('adopt', { style, original: text })
      setTimeout(() => setCopiedIdx((cur) => (cur === idx ? null : cur)), 1500)
    } catch {
      /* 忽略 */
    }
  }, [recordFeedback])

  // 重新生成：若已有结果且未采纳任何一条，记为 ignore（负反馈）
  const handleRegenerate = useCallback(() => {
    if (result && adoptedIdx === null) recordFeedback('ignore')
    void generate()
  }, [result, adoptedIdx, recordFeedback, generate])

  const toggleDrawer = useCallback((d: 'notes' | 'profile') => {
    setActiveDrawer((cur) => (cur === d ? 'none' : d))
  }, [])

  if (!active) return null

  const statusText = status && status.hasMessage
    ? `${status.lastMessageIsMine ? '你' : peerDisplayName}最后发言 · ${status.sinceLastText}前`
    : status
      ? '暂无聊天记录'
      : ''

  const mode = result?.mode || null
  const modeMeta = mode ? REPLY_MODE_META[mode] : null
  const candidates = result?.candidates || []
  const current = candidates[selectedIdx] || candidates[0]

  const generateLabel = generating
    ? 'AI 思考中…'
    : result
      ? '换一批'
      : status?.hasMessage && status.lastMessageIsMine
        ? '生成破冰 / 跟进'
        : '生成推荐回复'

  return (
    <div className="airb">
      <AiReplyNotesDrawer
        open={activeDrawer === 'notes'}
        onClose={() => setActiveDrawer('none')}
        peerDisplayName={peerDisplayName}
        notes={notes}
        notesLoaded={notesLoaded}
        adding={adding}
        onAddNote={addNote}
        onDeleteNote={deleteNote}
      />
      <AiReplyProfileDrawer
        open={activeDrawer === 'profile'}
        onClose={() => setActiveDrawer('none')}
        peerDisplayName={peerDisplayName}
        card={card}
        rebuilding={rebuildingProfile}
        onRebuild={rebuildProfile}
        onConsolidate={consolidateProfile}
        onSave={saveProfile}
        effectiveness={effectiveness}
        feedbackStats={feedbackStats}
        analyzing={analyzing}
        onLoadEffectiveness={loadEffectiveness}
      />

      {/* 生成结果区 */}
      {result && candidates.length > 0 && (
        <div className="airb-result">
          {/* 关系状态条 */}
          {result.relationship && result.relationship.stage !== '未知' && (
            <div className="airb-relation">
              <span className="airb-relation-stage">{result.relationship.stage}</span>
              <span className="airb-relation-temp" title="关系热度">
                <span className="airb-relation-bar">
                  <span
                    className="airb-relation-fill"
                    style={{ width: `${result.relationship.temperature}%` }}
                  />
                </span>
                {result.relationship.temperature}° · {result.relationship.momentum}
              </span>
              {result.relationship.riskFlags.length > 0 && (
                <span className="airb-relation-risk" title={result.relationship.riskFlags.join('；')}>
                  ⚠ {result.relationship.riskFlags.length}
                </span>
              )}
            </div>
          )}

          {/* 候选风格切换 */}
          {candidates.length > 1 && (
            <div className="airb-tabs">
              {modeMeta && (
                <span className={`airb-mode mode-${mode}`} title={modeMeta.desc}>
                  {mode && MODE_ICON[mode]}
                  {modeMeta.label}
                </span>
              )}
              <div className="airb-tab-list">
                {candidates.map((c, i) => (
                  <button
                    key={i}
                    className={`airb-tab ${i === selectedIdx ? 'active' : ''}`}
                    onClick={() => { setSelectedIdx(i); setReasoningOpen(false) }}
                  >
                    {c.style}
                  </button>
                ))}
              </div>
            </div>
          )}

          {current && (
            <>
              <div className="airb-result-main">
                <button className="airb-suggestion" onClick={() => handleCopy(current.reply, selectedIdx, current.style)} title="点击复制，粘贴到微信发送">
                  <span className="airb-suggestion-text">{current.reply}</span>
                  <span className="airb-copy-ind">
                    {copiedIdx === selectedIdx ? <Check size={14} /> : <Copy size={14} />}
                  </span>
                </button>
              </div>

              {current.reasoning && (
                <div className="airb-reasoning">
                  <button className="airb-reasoning-toggle" onClick={() => setReasoningOpen((v) => !v)}>
                    <Lightbulb size={13} />
                    为什么这么说
                    <ChevronDown size={13} className={`airb-chevron ${reasoningOpen ? 'open' : ''}`} />
                  </button>
                  {reasoningOpen && <div className="airb-reasoning-text">{current.reasoning}</div>}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {error && <div className="airb-error">{error}</div>}

      {/* 操作栏 */}
      <div className="airb-actions">
        <button
          className={`airb-icon-btn ${activeDrawer === 'notes' ? 'active' : ''}`}
          onClick={() => toggleDrawer('notes')}
          title="知识库 / 联系人备注"
        >
          <NotebookPen size={16} />
          {notes.length > 0 && <span className="airb-note-badge">{notes.length}</span>}
        </button>
        <button
          className={`airb-icon-btn ${activeDrawer === 'profile' ? 'active' : ''}`}
          onClick={() => toggleDrawer('profile')}
          title="记忆画像（长期记忆 + 我的风格）"
        >
          <Brain size={16} />
          {card && !card.isEmpty && <span className="airb-dot-badge" />}
        </button>

        <div className="airb-status" title="当前对话状态（自动更新）">
          <span className={`airb-status-dot ${status?.hasMessage ? (status.lastMessageIsMine ? 'mine' : 'peer') : ''}`} />
          <span className="airb-status-text">{statusText}</span>
        </div>

        <button className="airb-generate" onClick={handleRegenerate} disabled={generating}>
          {generating ? <Loader2 size={15} className="spin" /> : <Sparkles size={15} />}
          {generateLabel}
        </button>
      </div>

      <div className="airb-footnote">
        {result
          ? `${result.memoryUsed ? '已结合记忆卡与你的风格' : '已结合最近对话'}${result.relevantCount > 0 ? ` · 检索到 ${result.relevantCount} 条相关历史` : ''} · 缓存命中 ${result.cacheHitRate}%`
          : 'AI 会结合记忆卡、你的说话风格、相关历史与最近对话给出建议'}
      </div>
    </div>
  )
}

export default AiReplyBar
