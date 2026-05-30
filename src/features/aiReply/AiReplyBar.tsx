import React, { useState, useCallback, useEffect } from 'react'
import { useNavigate, useLocation } from 'react-router-dom'
import { Sparkles, Loader2, Copy, Check, NotebookPen, Lightbulb, ChevronDown, MessageCircle, Snowflake, Clock, Brain, Eye, Wand2, AlarmClock, Settings, Radar, Star, BookMarked, FileText } from 'lucide-react'
import { useShallow } from 'zustand/react/shallow'
import { useChatStore } from '../../stores/chatStore'
import { useAiReply, type LatestMessageLike } from './useAiReply'
import { AiReplyNotesDrawer } from './AiReplyNotesDrawer'
import { AiReplyProfileDrawer } from './AiReplyProfileDrawer'
import { AiReplyRadarPanel } from './AiReplyRadarPanel'
import { AiReplyLibraryPanel } from './AiReplyLibraryPanel'
import { AiReplyReviewModal } from './AiReplyReviewModal'
import { REPLY_MODE_META, REFINE_PRESETS, type ReplyMode } from './types'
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
  const navigate = useNavigate()
  const location = useLocation()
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
    status, generating, error, result, generate, refine, saveSnippet, recordFeedback
  } = useAiReply(sessionId, peerDisplayName, active, lastMessage)

  const [activeDrawer, setActiveDrawer] = useState<'none' | 'notes' | 'profile'>('none')
  const [selectedIdx, setSelectedIdx] = useState(0)
  const [reasoningOpen, setReasoningOpen] = useState(false)
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null)
  const [adoptedIdx, setAdoptedIdx] = useState<number | null>(null)
  const [peerReadOpen, setPeerReadOpen] = useState(false)
  const [refining, setRefining] = useState(false)
  const [radarOpen, setRadarOpen] = useState(false)
  const [libraryOpen, setLibraryOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [savedIdx, setSavedIdx] = useState<number | null>(null)
  const [scenario, setScenario] = useState<string>('dating')

  const setCurrentSession = useChatStore((s) => s.setCurrentSession)

  // 读取当前场景（决定话术库默认 tab、是否展示异议库）
  useEffect(() => {
    let alive = true
    window.electronAPI.insight.getScenario().then((r) => {
      if (alive && r?.success) setScenario(r.scenario || 'dating')
    }).catch(() => {})
    return () => { alive = false }
  }, [])

  // 切换会话时收起抽屉、重置选择
  useEffect(() => {
    setActiveDrawer('none')
    setReasoningOpen(false)
    setCopiedIdx(null)
    setAdoptedIdx(null)
    setSelectedIdx(0)
    setPeerReadOpen(false)
  }, [sessionId])

  // 新结果到达时默认选第一条
  useEffect(() => {
    if (result) {
      setSelectedIdx(0)
      setReasoningOpen(false)
      setAdoptedIdx(null)
      setPeerReadOpen(false)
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

  // 一键风格微调：改写当前选中的候选，成功后就地替换
  const handleRefine = useCallback(async (instruction: string) => {
    if (refining) return
    setRefining(true)
    try {
      await refine(selectedIdx, instruction)
      setCopiedIdx(null)
    } finally {
      setRefining(false)
    }
  }, [refining, refine, selectedIdx])

  // 收藏当前选中候选到话术收藏夹
  const handleSaveSnippet = useCallback(async (text: string, idx: number) => {
    const ok = await saveSnippet(text)
    if (ok) {
      setSavedIdx(idx)
      setTimeout(() => setSavedIdx((cur) => (cur === idx ? null : cur)), 1500)
    }
  }, [saveSnippet])

  // 雷达面板点击联系人 → 切换到该会话
  const handleRadarJump = useCallback((targetSessionId: string) => {
    setRadarOpen(false)
    if (targetSessionId && targetSessionId !== sessionId) {
      setCurrentSession(targetSessionId)
    }
  }, [sessionId, setCurrentSession])

  const toggleDrawer = useCallback((d: 'notes' | 'profile') => {
    setActiveDrawer((cur) => (cur === d ? 'none' : d))
  }, [])

  // 是否为"未配置 AI"导致的错误 → 给"去设置"引导
  const needsAiConfig = /未在设置|API 地址|API.*Key|填写.*AI|AI 模型配置/.test(error || '')
  const openAiSettings = useCallback(() => {
    navigate('/settings', { state: { backgroundLocation: location, initialTab: 'aiCommon' } })
  }, [navigate, location])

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

  // 跟进提醒：你最后发言且对方较久未回 → 主动提示破冰/跟进（仅在还没生成结果时显示，避免打架）
  const openLoopSection = card?.sections?.find((s) => s.key === 'openLoops' && s.body.trim())
  const showFollowupReminder =
    !result &&
    !generating &&
    !!status?.hasMessage &&
    status.lastMessageIsMine === true &&
    /天|个月|年/.test(String(status.sinceLastText || ''))
  const reminderText = showFollowupReminder
    ? `${peerDisplayName} 已经 ${status?.sinceLastText} 没回你了，要不要换个轻松的由头重新搭上话？`
    : ''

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
      <AiReplyRadarPanel
        open={radarOpen}
        onClose={() => setRadarOpen(false)}
        onJump={handleRadarJump}
      />
      <AiReplyLibraryPanel
        open={libraryOpen}
        onClose={() => setLibraryOpen(false)}
        isSales={scenario === 'sales'}
      />
      <AiReplyReviewModal
        open={reviewOpen}
        onClose={() => setReviewOpen(false)}
        sessionId={sessionId}
        peerDisplayName={peerDisplayName}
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

          {/* 对方潜台词解读（读心） */}
          {result.peerRead && (
            <div className="airb-peerread">
              <button className="airb-peerread-toggle" onClick={() => setPeerReadOpen((v) => !v)}>
                <Eye size={13} />
                看穿 TA
                <ChevronDown size={13} className={`airb-chevron ${peerReadOpen ? 'open' : ''}`} />
              </button>
              {peerReadOpen && <div className="airb-peerread-text">{result.peerRead}</div>}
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
                <button
                  className={`airb-star ${savedIdx === selectedIdx ? 'saved' : ''}`}
                  onClick={() => handleSaveSnippet(current.reply, selectedIdx)}
                  title="收藏到话术库"
                >
                  <Star size={15} />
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

              {/* 一键风格微调 */}
              <div className="airb-refine">
                <span className="airb-refine-label">
                  {refining ? <Loader2 size={12} className="spin" /> : <Wand2 size={12} />}
                  微调
                </span>
                <div className="airb-refine-chips">
                  {REFINE_PRESETS.map((p) => (
                    <button
                      key={p.key}
                      className="airb-refine-chip"
                      disabled={refining}
                      onClick={() => handleRefine(p.instruction)}
                      title={p.label}
                    >
                      {p.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 最佳发送时机 */}
              {result.bestTimeHint && (
                <div className="airb-besttime" title="基于历史互动的本地推算">
                  <Clock size={12} />
                  {result.bestTimeHint}
                </div>
              )}
            </>
          )}
        </div>
      )}

      {error && (
        <div className="airb-error">
          <span>{error}</span>
          {needsAiConfig && (
            <button className="airb-error-cta" onClick={openAiSettings}>
              <Settings size={13} />
              去设置
            </button>
          )}
        </div>
      )}

      {/* 跟进提醒（主动军师） */}
      {reminderText && (
        <button className="airb-reminder" onClick={handleRegenerate} title="点我生成破冰/跟进话术">
          <AlarmClock size={14} />
          <span className="airb-reminder-text">{reminderText}</span>
          <span className="airb-reminder-cta">破冰 →</span>
        </button>
      )}
      {!reminderText && openLoopSection && !result && !generating && (
        <div className="airb-reminder soft" title="来自记忆卡的未尽事宜">
          <AlarmClock size={14} />
          <span className="airb-reminder-text">还有没了结的事：{openLoopSection.body.split(/\n|；|;/)[0].slice(0, 40)}</span>
        </div>
      )}

      {/* 操作栏 */}
      <div className="airb-actions">
        <button
          className="airb-icon-btn"
          onClick={() => setRadarOpen(true)}
          title="关系雷达：谁最该被你处理"
        >
          <Radar size={16} />
        </button>
        <button
          className="airb-icon-btn"
          onClick={() => setLibraryOpen(true)}
          title="话术库 / 销售异议库"
        >
          <BookMarked size={16} />
        </button>
        <button
          className="airb-icon-btn"
          onClick={() => setReviewOpen(true)}
          title="生成关系复盘报告"
        >
          <FileText size={16} />
        </button>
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
