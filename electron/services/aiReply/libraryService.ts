/**
 * 话术库服务（Library）—— Phase 8
 *
 * 两个本地知识库（纯 electron-store，无 AI、无外发）：
 * - 话术收藏夹（replySnippets）：把好用的回复一键收藏，全局复用。
 * - 销售异议库（salesObjections）：常见异议 → 应对话术，销售场景刚需。
 */
import { ConfigService } from '../config'

export interface ReplySnippet {
  id: string
  text: string
  tag?: string
  scenario?: string
  createdAt: number
}

export interface SalesObjection {
  id: string
  objection: string
  response: string
  createdAt: number
}

const MAX_SNIPPETS = 300
const MAX_OBJECTIONS = 300

function genId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

class LibraryService {
  private get config(): ConfigService {
    return ConfigService.getInstance()
  }

  // ── 话术收藏夹 ──────────────────────────────────────────
  listSnippets(): ReplySnippet[] {
    const raw = this.config.get('replySnippets') as ReplySnippet[] | undefined
    return Array.isArray(raw) ? raw : []
  }

  addSnippet(text: string, opts?: { tag?: string; scenario?: string }): { success: boolean; snippets: ReplySnippet[] } {
    const t = String(text || '').trim()
    if (!t) return { success: false, snippets: this.listSnippets() }
    const list = this.listSnippets()
    // 去重（同文本不重复收藏）
    if (list.some((s) => s.text === t)) return { success: true, snippets: list }
    const next: ReplySnippet[] = [
      { id: genId(), text: t, tag: opts?.tag?.trim() || undefined, scenario: opts?.scenario || undefined, createdAt: Date.now() },
      ...list
    ].slice(0, MAX_SNIPPETS)
    this.config.set('replySnippets', next)
    return { success: true, snippets: next }
  }

  deleteSnippet(id: string): { success: boolean; snippets: ReplySnippet[] } {
    const list = this.listSnippets().filter((s) => s.id !== id)
    this.config.set('replySnippets', list)
    return { success: true, snippets: list }
  }

  // ── 销售异议库 ──────────────────────────────────────────
  listObjections(): SalesObjection[] {
    const raw = this.config.get('salesObjections') as SalesObjection[] | undefined
    return Array.isArray(raw) ? raw : []
  }

  addObjection(objection: string, response: string): { success: boolean; objections: SalesObjection[] } {
    const o = String(objection || '').trim()
    const r = String(response || '').trim()
    if (!o || !r) return { success: false, objections: this.listObjections() }
    const list = this.listObjections()
    const next: SalesObjection[] = [
      { id: genId(), objection: o, response: r, createdAt: Date.now() },
      ...list
    ].slice(0, MAX_OBJECTIONS)
    this.config.set('salesObjections', next)
    return { success: true, objections: next }
  }

  deleteObjection(id: string): { success: boolean; objections: SalesObjection[] } {
    const list = this.listObjections().filter((o) => o.id !== id)
    this.config.set('salesObjections', list)
    return { success: true, objections: list }
  }

  /**
   * 在生成销售回复时，按对方最新一句话做关键词匹配，召回最相关的异议应对。
   * 纯本地子串/词重叠匹配，零成本；供 replyService 注入。
   */
  matchObjections(peerText: string, limit = 2): SalesObjection[] {
    const text = String(peerText || '').trim()
    if (!text) return []
    const list = this.listObjections()
    if (list.length === 0) return []
    const scored = list
      .map((o) => ({ o, score: this.overlapScore(text, o.objection) }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
    return scored.slice(0, limit).map((x) => x.o)
  }

  private overlapScore(a: string, b: string): number {
    const grams = (s: string): Set<string> => {
      const clean = s.toLowerCase().replace(/[\s,.，。!！?？]/g, '')
      const set = new Set<string>()
      for (let i = 0; i < clean.length - 1; i++) set.add(clean.slice(i, i + 2))
      return set
    }
    const ga = grams(a)
    const gb = grams(b)
    if (ga.size === 0 || gb.size === 0) return 0
    let hit = 0
    for (const g of gb) if (ga.has(g)) hit++
    return hit / Math.sqrt(gb.size)
  }
}

export const libraryService = new LibraryService()
