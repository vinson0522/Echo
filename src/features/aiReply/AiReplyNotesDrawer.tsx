import React, { useState, useCallback } from 'react'
import { X, Plus, Trash2, Loader2, NotebookPen } from 'lucide-react'
import type { ContactNote } from './types'

export interface AiReplyNotesDrawerProps {
  open: boolean
  onClose: () => void
  peerDisplayName: string
  notes: ContactNote[]
  notesLoaded: boolean
  adding: boolean
  onAddNote: (text: string) => Promise<boolean>
  onDeleteNote: (noteId: string) => void
}

/**
 * 抽屉式知识库面板。
 *
 * 从底部栏的 📓 入口滑出，管理某联系人的备注条目（逐条新增 / 删除）。
 * 这些备注作为该联系人的专属知识库，供 AI 推荐回复时参考。
 */
export function AiReplyNotesDrawer({
  open,
  onClose,
  peerDisplayName,
  notes,
  notesLoaded,
  adding,
  onAddNote,
  onDeleteNote
}: AiReplyNotesDrawerProps) {
  const [draft, setDraft] = useState('')

  const handleAdd = useCallback(async () => {
    const text = draft.trim()
    if (!text) return
    const ok = await onAddNote(text)
    if (ok) setDraft('')
  }, [draft, onAddNote])

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
      e.preventDefault()
      void handleAdd()
    }
  }, [handleAdd])

  return (
    <div className={`airb-drawer ${open ? 'open' : ''}`} aria-hidden={!open}>
      <div className="airb-drawer-head">
        <div className="airb-drawer-title">
          <NotebookPen size={15} />
          <span>知识库 · {peerDisplayName}</span>
        </div>
        <button className="airb-drawer-close" onClick={onClose} title="收起">
          <X size={16} />
        </button>
      </div>

      <div className="airb-drawer-add">
        <input
          className="airb-drawer-input"
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={handleKeyDown}
          placeholder="新增资料：如对方是大学同学 / 约了周六爬山 / 不喜欢被催…"
          disabled={!notesLoaded}
          maxLength={500}
        />
        <button
          className="airb-drawer-addbtn"
          onClick={handleAdd}
          disabled={adding || !draft.trim() || !notesLoaded}
          title="新增备注"
        >
          {adding ? <Loader2 size={15} className="spin" /> : <Plus size={15} />}
          新增
        </button>
      </div>

      <div className="airb-drawer-list">
        {!notesLoaded ? (
          <div className="airb-drawer-empty">加载中…</div>
        ) : notes.length === 0 ? (
          <div className="airb-drawer-empty">
            还没有备注。逐条添加关于该联系人的资料（基础信息、电话录音要点等），AI 会作为知识库参考。
          </div>
        ) : (
          notes.map((n) => (
            <div className="airb-drawer-item" key={n.id}>
              <span className="airb-drawer-item-text">{n.text}</span>
              <button
                className="airb-drawer-item-del"
                onClick={() => onDeleteNote(n.id)}
                title="删除这条备注"
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))
        )}
      </div>
    </div>
  )
}

export default AiReplyNotesDrawer
