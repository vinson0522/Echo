import React, { useState, useEffect, useCallback } from 'react'
import { X, Copy, Check, Trash2, Plus, Loader2 } from 'lucide-react'

interface ReplySnippet {
  id: string
  text: string
  tag?: string
  scenario?: string
  createdAt: number
}

interface SalesObjection {
  id: string
  objection: string
  response: string
  createdAt: number
}

export interface AiReplyLibraryPanelProps {
  open: boolean
  onClose: () => void
  /** 是否销售场景（决定默认 Tab + 是否展示异议库） */
  isSales?: boolean
}

/**
 * 话术库面板：收藏夹（全局好用话术）+ 销售异议库。
 * 纯本地存储，复制即用。
 */
export function AiReplyLibraryPanel({ open, onClose, isSales = false }: AiReplyLibraryPanelProps) {
  const [tab, setTab] = useState<'snippets' | 'objections'>('snippets')
  const [snippets, setSnippets] = useState<ReplySnippet[]>([])
  const [objections, setObjections] = useState<SalesObjection[]>([])
  const [loading, setLoading] = useState(false)
  const [copiedId, setCopiedId] = useState<string | null>(null)

  // 新增表单
  const [newSnippet, setNewSnippet] = useState('')
  const [newObjQ, setNewObjQ] = useState('')
  const [newObjA, setNewObjA] = useState('')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const [s, o] = await Promise.all([
        window.electronAPI.insight.listSnippets(),
        window.electronAPI.insight.listObjections()
      ])
      if (s.success) setSnippets(s.snippets || [])
      if (o.success) setObjections(o.objections || [])
    } catch {
      /* ignore */
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    if (open) {
      setTab(isSales ? 'objections' : 'snippets')
      void load()
    }
  }, [open, isSales, load])

  const copy = useCallback(async (text: string, id: string) => {
    try {
      await navigator.clipboard.writeText(text)
      setCopiedId(id)
      setTimeout(() => setCopiedId((c) => (c === id ? null : c)), 1500)
    } catch {
      /* ignore */
    }
  }, [])

  const addSnippet = useCallback(async () => {
    const t = newSnippet.trim()
    if (!t) return
    const res = await window.electronAPI.insight.addSnippet({ text: t })
    if (res.success) {
      setSnippets(res.snippets || [])
      setNewSnippet('')
    }
  }, [newSnippet])

  const delSnippet = useCallback(async (id: string) => {
    const res = await window.electronAPI.insight.deleteSnippet(id)
    if (res.success) setSnippets(res.snippets || [])
  }, [])

  const addObjection = useCallback(async () => {
    const q = newObjQ.trim()
    const a = newObjA.trim()
    if (!q || !a) return
    const res = await window.electronAPI.insight.addObjection({ objection: q, response: a })
    if (res.success) {
      setObjections(res.objections || [])
      setNewObjQ('')
      setNewObjA('')
    }
  }, [newObjQ, newObjA])

  const delObjection = useCallback(async (id: string) => {
    const res = await window.electronAPI.insight.deleteObjection(id)
    if (res.success) setObjections(res.objections || [])
  }, [])

  if (!open) return null

  return (
    <div className="lib-overlay" onClick={onClose}>
      <div className="lib-panel" onClick={(e) => e.stopPropagation()}>
        <div className="lib-header">
          <div className="lib-tabs">
            <button className={`lib-tab ${tab === 'snippets' ? 'active' : ''}`} onClick={() => setTab('snippets')}>
              话术收藏夹
            </button>
            <button className={`lib-tab ${tab === 'objections' ? 'active' : ''}`} onClick={() => setTab('objections')}>
              销售异议库
            </button>
          </div>
          <button className="lib-close" onClick={onClose}><X size={18} /></button>
        </div>

        <div className="lib-body">
          {loading && <div className="lib-empty"><Loader2 size={18} className="spin" /> 加载中…</div>}

          {!loading && tab === 'snippets' && (
            <>
              <div className="lib-add">
                <textarea
                  className="lib-add-input"
                  placeholder="粘贴或输入一句好用的话术，收藏起来随时复用…"
                  value={newSnippet}
                  onChange={(e) => setNewSnippet(e.target.value)}
                  rows={2}
                />
                <button className="lib-add-btn" onClick={addSnippet} disabled={!newSnippet.trim()}>
                  <Plus size={15} /> 收藏
                </button>
              </div>
              {snippets.length === 0 ? (
                <div className="lib-empty">还没有收藏的话术。生成回复时点⭐即可收藏。</div>
              ) : (
                <div className="lib-list">
                  {snippets.map((s) => (
                    <div key={s.id} className="lib-item">
                      <span className="lib-item-text">{s.text}</span>
                      <span className="lib-item-actions">
                        <button onClick={() => copy(s.text, s.id)} title="复制">
                          {copiedId === s.id ? <Check size={14} /> : <Copy size={14} />}
                        </button>
                        <button onClick={() => delSnippet(s.id)} title="删除"><Trash2 size={14} /></button>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}

          {!loading && tab === 'objections' && (
            <>
              <div className="lib-add objection">
                <input
                  className="lib-add-input"
                  placeholder="客户常说的异议，如：太贵了 / 我再考虑下"
                  value={newObjQ}
                  onChange={(e) => setNewObjQ(e.target.value)}
                />
                <textarea
                  className="lib-add-input"
                  placeholder="你的应对话术…"
                  value={newObjA}
                  onChange={(e) => setNewObjA(e.target.value)}
                  rows={2}
                />
                <button className="lib-add-btn" onClick={addObjection} disabled={!newObjQ.trim() || !newObjA.trim()}>
                  <Plus size={15} /> 添加
                </button>
              </div>
              {objections.length === 0 ? (
                <div className="lib-empty">还没有异议应对。销售场景下生成回复时会自动调用这里的话术。</div>
              ) : (
                <div className="lib-list">
                  {objections.map((o) => (
                    <div key={o.id} className="lib-item objection">
                      <div className="lib-obj">
                        <div className="lib-obj-q">客户：{o.objection}</div>
                        <div className="lib-obj-a">应对：{o.response}</div>
                      </div>
                      <span className="lib-item-actions">
                        <button onClick={() => copy(o.response, o.id)} title="复制应对">
                          {copiedId === o.id ? <Check size={14} /> : <Copy size={14} />}
                        </button>
                        <button onClick={() => delObjection(o.id)} title="删除"><Trash2 size={14} /></button>
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        <div className="lib-footer">本地存储 · 数据不出本机</div>
      </div>
    </div>
  )
}

export default AiReplyLibraryPanel
